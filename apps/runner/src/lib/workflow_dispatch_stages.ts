import {
  pickExperts,
  runExperts,
} from "./experts.ts";
import {
  dispatchPackets,
  packetLensName,
  type PacketDispatchResult,
} from "./packet_reader.ts";
import {
  SKILLS,
  configureDispatchCeiling,
  dispatchCeiling,
  isSecurityLens,
} from "./experts/registry.ts";
import {
  COMPLEXITY_CEILINGS,
  decideComplexityTier,
  isBotBump,
} from "./decisions/new.ts";
import { isDecisionEnabled } from "./decisions/policy.ts";
import { readDiffFingerprint } from "./classify.ts";
import {
  capDepth,
  depthExpertBudget,
  isRiskyPath,
  selectReviewDepth,
} from "./review_depth.ts";

import { scopeDepsFrom, scopeForRun } from "./diff_scope.ts";
import {
  chunkOptionsFromEnv,
  chunkTimeBudgetMs,
  planChunks,
  type ChunkableFile,
  type ChunkPlan,
  type ReviewChunk,
} from "./chunking.ts";
import { mergeChunkOutcomes, type ChunkOutcome } from "./chunk_merge.ts";
import { recordUnits, unitsFromPlan } from "./reading_coverage.ts";
import { lensContributed } from "./lens_telemetry.ts";
import {
  EmptyPanelError,
  PARTIAL_GATE_EXPERT_NAME,
  PartialGateError,
  type EmptyPanelCause,
} from "./empty_panel.ts";
import {
  FLAG_CHUNKING,
  FLAG_REVIEW_DEPTH,
  isEnabled,
} from "./flags.ts";
import type {
  Ctx,
  Deps,
  Finding,
  LensTelemetry,
  Overrides,
  Plan,
  State,
  ExpertShared,
} from "../types.ts";

/**
 * diffHasSecurityRelevantFiles reports whether the diff touches a
 * path the risk list names — authentication, credentials,
 * migrations, CI, or similar. These paths are never fully mechanical
 * even when the classifier says the change is a version bump or a
 * lockfile update.
 *
 * It reads the scope's full changed-file list, not the classifier's
 * fingerprint: the fingerprint caps its list at 200 names, and on a
 * large mechanical diff the risky path is exactly the sort of file
 * that lands past the cap.
 */
function diffHasSecurityRelevantFiles(files: readonly string[]): boolean {
  return files.some((f) => isRiskyPath(f));
}

type DispatchDecision =
  | { action: "continue" }
  | { action: "skip" }
  | {
      action: "narrowed";
      names: string[];
      partialFailure: { name: string; err: unknown };
    };

function applyTenantSkillSet(ctx: Ctx, deps: Deps, names: string[]): string[] {
  // BOOP-30: the tenant's default skill set, when the admin
  // configured one, IS the panel — it replaces the classifier's
  // pick. Unknown names are dropped with a log line (a renamed
  // catalog entry must not fail the run). Tenant-authored lenses
  // ({name, prompt} docs parsed at boot into ctx.customLenses)
  // join the panel after the defaults.
  // Empty/absent doc → the classifier pick, unchanged.
  const skillSetRaw = ctx.defaultSkillSetJson;
  const customNames = Object.keys(ctx.customLenses || {});
  if (typeof skillSetRaw !== "string" || skillSetRaw.trim() === "") {
    // No tenant default set, but custom lenses exist: append
    // them to the classifier's panel.
    return customNames.length > 0
      ? [...names, ...customNames.filter((n) => !names.includes(n))]
      : names;
  }
  let requested: unknown;
  try {
    requested = JSON.parse(skillSetRaw);
  } catch {
    requested = null;
  }
  if (!Array.isArray(requested)) {
    deps.errlog("dispatch", "tenant default skill set unreadable", {
      source: "BOOP_DEFAULT_SKILL_SET_JSON",
      reason: "not a JSON array",
    });
    return names;
  }
  const known = (n: string) => Boolean(SKILLS[n]) || customNames.includes(n);
  const requestedNames = (requested as unknown[])
    .filter((n): n is string => typeof n === "string" && n.trim() !== "")
    .map((n) => n.trim());
  const tenantSet = requestedNames.filter((n) => {
    if (known(n)) return true;
    deps.errlog("dispatch", "unknown skill in tenant default set", { skill: n });
    return false;
  });
  const deduped = [...new Set(tenantSet)];
  if (deduped.length > 0) {
    const panel = [...deduped, ...customNames.filter((n) => !deduped.includes(n))];
    deps.log("dispatch", "tenant default skill set applied", {
      names: panel,
      dropped: requestedNames.length - tenantSet.length,
    });
    return panel;
  }
  if (requestedNames.length > 0) {
    deps.errlog(
      "dispatch",
      "tenant default skill set resolved to zero known skills; classifier panel applies",
      {
        source: "BOOP_DEFAULT_SKILL_SET_JSON",
        requested: requestedNames,
      },
    );
  }
  return names;
}

async function applyDispatchDecisions(
  ctx: Ctx,
  deps: Deps,
  state: State,
  names: string[],
): Promise<DispatchDecision> {
  // BOOP-94 decisions 1 and 2. Both read the diff fingerprint, so
  // the read is behind the switches — a run with the decisions off
  // pays nothing.
  const env = deps.env ?? {};
  const bbEnabled = isDecisionEnabled("bot_bump", env);
  const cpEnabled = isDecisionEnabled("complexity", env);
  if (!bbEnabled && !cpEnabled) {
    return { action: "continue" };
  }
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  const fingerprint = scope ? await readDiffFingerprint(ctx, deps, scope) : null;
  if (!fingerprint) return { action: "continue" };
  // Decision 1: complexity → ceiling. A tenant quota still wins;
  // `dispatchCeiling` enforces that ordering, so this only sets
  // the ceiling when nothing else has.
  const tier = await decideComplexityTier(fingerprint, ctx, deps);
  if (tier !== null) {
    configureDispatchCeiling(COMPLEXITY_CEILINGS[tier]);
    deps.log("dispatch", "complexity ceiling applied", {
      tier,
      ceiling: dispatchCeiling(),
    });
  }
  // Decision 2: a purely mechanical change (lockfile, generated
  // code, version bump) does not need the expert panel at all.
  // The largest cost lever in the pipeline and the largest
  // quality risk, so the answer must clear a high threshold.
  const bbResult = await isBotBump(fingerprint, ctx, deps);
  if (bbResult !== true) return { action: "continue" };
  // BOOP-1671: a change the classifier called mechanical still needs
  // the security-capable lenses when the diff touches a security-relevant
  // path. The mechanical gate suppresses cost on lockfile/version-bump
  // changes but cannot suppress coverage on paths that risk ledger
  // violations. Return the narrowed panel and its separate partial-gate
  // reason; `state.dispatchedExperts` stays an output of this stage only.
  if (scope && diffHasSecurityRelevantFiles(scope.changedFiles)) {
    const securityNames = names.filter(isSecurityLens);
    if (securityNames.length > 0) {
      deps.log("dispatch", "mechanical change still runs security lens", {
        names: securityNames,
        skipped: names.length - securityNames.length,
      });
      return {
        action: "narrowed",
        names: securityNames,
        partialFailure: {
          name: PARTIAL_GATE_EXPERT_NAME,
          err: new PartialGateError("mechanical change; security lens only"),
        },
      };
    }
  }
  // No security-relevant files in the diff (or no security-capable lens
  // on the panel): skip the full panel.
  state.dispatchedExperts = [];
  state.findings = [];
  state.lensTelemetry = [];
  // #1136: the panel is still skipped on purpose, but a zero-expert
  // run is not an approval. The reason is recorded as a failure, so the
  // narrate placeholder takes the partial-failure, low-confidence shape
  // and the merge signal derives from a hole in the audit instead of
  // reading the skipped panel as a clean pass. The log line states the
  // decision; the failure text carries the reason to the author.
  const reason = "mechanical change; walkthrough-only review";
  deps.log("dispatch", reason, { names: [] });
  recordEmptyPanel(deps, state, reason, { cause: "mechanical-gate" });
  return { action: "skip" };
}

function capPanelAtQuota(deps: Deps, names: string[]): string[] {
  // BOOP-341: authored lenses count against the tenant's tier
  // quota. Before this, every lens the tenant had ever written
  // was appended after pickExperts — which is where the ceiling
  // is applied — so a Solo tenant (quota 3) who authored 10
  // lenses paid for 13 sequential expert calls per review, and
  // the only bound on the document was the 64 KB request body.
  // The whole panel is capped here, catalog and authored
  // together, so one review costs one predictable number of
  // expert calls.
  const quota = dispatchCeiling();
  if (names.length <= quota) return names;
  const dropped = names.slice(quota);
  const capped = names.slice(0, quota);
  deps.log("dispatch", "panel capped at the tier quota", {
    ceiling: quota,
    dispatched: capped,
    dropped,
  });
  return capped;
}

/**
 * selectReviewDepthForRun picks the depth tier the run is reviewed
 * at (BOOP-329).
 *
 * The depth is a budget on the panel, so it is chosen where the panel
 * is budgeted: the fallback's skill dispatch. The planned path does
 * not read it — a plan's packets are bounded by the tier's packet
 * ceiling — so a run that produced a plan carries no depth tier.
 *
 * The signals are the size of the change set and whether it
 * touches a risky path. The tier the tenant's plan buys caps the
 * choice: a plan that buys Base never runs an Apex review.
 *
 * Fail-soft: with the flag off, or with nothing to measure, the
 * run carries no tier and the dispatch panel is unchanged.
 */
function selectReviewDepthForRun(ctx: Ctx, deps: Deps, state: State): void {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_REVIEW_DEPTH)) return;
  const draft = state.runStatsDraft ?? {};
  // The risk floor reads every changed file, not only the ones the
  // selector kept: a migration or a key file is often excluded
  // from the review, and it is exactly the file that must raise
  // the floor.
  const changedPaths = (state.selection?.decisions ?? []).map((d) => d.path);
  // The raw figures, not a coalesced zero: a measurement that was
  // never taken must not read as a small change set.
  const files = draft.diffFiles;
  const insertions = draft.diffInsertions;
  const deletions = draft.diffDeletions;
  // A tier is a decision about a change set somebody measured. A
  // half-measured change set has no size to act on, and an
  // unmeasured diff is not a small diff: it would be pinned at the
  // shallowest tier and its panel cut to two lenses.
  if (files === undefined || insertions === undefined || deletions === undefined) {
    deps.log("classify", "review depth not selected: the change set was not measured", {
      files: files ?? null,
      changed_lines:
        insertions === undefined || deletions === undefined
          ? null
          : insertions + deletions,
      paths: changedPaths.length,
    });
    return;
  }
  const changedLines = insertions + deletions;
  if (files === 0 && changedLines === 0) {
    deps.log("classify", "review depth not selected: the diff is empty", {
      files,
      changed_lines: changedLines,
      paths: changedPaths.length,
    });
    return;
  }
  // The changed paths are a separate matter. When the selector
  // soft-failed, the size is still measured — the diff shape came
  // from the fetch stage — so the tier is chosen from the size.
  // The risk floor cannot be evaluated without the paths, and a
  // floor that might have raised the tier must not quietly narrow
  // the panel: the tier is recorded, but the panel budget is not
  // applied. The reason says so.
  const pathsKnown = changedPaths.length > 0;
  const riskyPath = pathsKnown ? changedPaths.find((p) => isRiskyPath(p)) : undefined;
  const choice = selectReviewDepth({ files, changedLines, risky: Boolean(riskyPath) });
  const depth = capDepth(choice.depth, ctx.reviewMaxDepth);
  const sizeReason = pathsKnown
    ? choice.reason
    : `${choice.reason}; the changed paths are unknown, so the risk floor did not apply`;
  const reason =
    depth === choice.depth
      ? sizeReason
      : `${sizeReason}; capped at ${depth} by the tenant's plan`;
  state.reviewDepth = { depth, reason, panelNarrowed: pathsKnown };
  state.runStatsDraft = { ...(state.runStatsDraft ?? {}), reviewDepth: depth };
  deps.log("classify", "review depth selected", {
    depth,
    files,
    changed_lines: changedLines,
    risky_path: riskyPath ?? null,
    paths_known: pathsKnown,
    reason,
  });
}

function capPanelAtReviewDepth(deps: Deps, state: State, names: string[]): string[] {
  // BOOP-329: the depth tier's own budget. The tier quota says
  // how many lenses a tenant may pay for; the depth says how many
  // this change set earns. The effective panel is the smaller of
  // the two — the quota cap above already ran, so a depth budget
  // below it narrows further and never widens.
  if (!state.reviewDepth || state.reviewDepth.panelNarrowed === false) return names;
  const budget = depthExpertBudget(state.reviewDepth.depth);
  if (names.length <= budget) return names;
  const dropped = names.slice(budget);
  const capped = names.slice(0, budget);
  deps.log("dispatch", "panel capped at the review depth budget", {
    depth: state.reviewDepth.depth,
    budget,
    dispatched: capped,
    dropped,
  });
  return capped;
}

// BOOP-167: an empty panel is not a clean pass. The narrate placeholder
// reads zero findings plus zero failed experts as a real approval, so a
// dispatch path that ran nobody must leave a failure (and the reason it
// was empty) behind. The check is central on purpose: a new dispatch
// path cannot quietly bypass it by forgetting its own guard.
//
// There is no deliberate exception. The BOOP-94 mechanical gate still
// skips the panel, but it records its reason here like any other empty
// dispatch (#1136): a skipped audit never presents itself as an
// approval.
export function recordEmptyPanel(
  deps: Deps,
  state: State,
  reason: string,
  opts: {
    logMsg?: string;
    logStage?: string;
    cause?: EmptyPanelCause;
  } = {},
): Array<{ name: string; err: unknown }> {
  const {
    logMsg = "the expert panel was empty; this is not a clean pass",
    logStage = "dispatch",
    cause = "empty-panel",
  } = opts;
  if ((state.dispatchedExperts || []).length > 0) return state.failedExperts || [];
  if ((state.failedExperts || []).length > 0) return state.failedExperts || [];
  if ((state.lensTelemetry || []).some(lensContributed)) {
    return state.failedExperts || [];
  }
  deps.errlog(logStage, logMsg, { reason });
  state.failedExperts = [
    { name: "(no expert dispatched)", err: new EmptyPanelError(reason, cause) },
  ];
  return state.failedExperts;
}

function failEmptyDispatch(deps: Deps, state: State): void {
  // BOOP-342: an empty dispatch is not a clean pass. Before the
  // narrate placeholder can read it as "0 findings → approval",
  // synthesize a failed entry so the partial-failure narrative
  // fires (explicit, confidence low). The deliberate zero-expert
  // path (BOOP-94 mechanical/bot-bump) returns above; reaching
  // here with no names means the resolved menu was empty or every
  // candidate was filtered out.
  // BOOP-167 keeps this the one place a path states why its panel
  // came out empty: `recordEmptyPanel` logs the reason and records it.
  state.dispatchedExperts = [];
  state.findings = [];
  state.lensTelemetry = [];
  // The panel is known empty, so any earlier failure list is stale
  // (the original guard overwrote it too); clearing it lets the helper
  // record this path's own reason.
  state.failedExperts = undefined;
  recordEmptyPanel(
    deps,
    state,
    "dispatch resolved to zero skills; the resolved menu was empty or all candidates were filtered",
    { logMsg: "dispatch resolved to zero skills; partial-failure review" },
  );
}

function recordSkippedChunkCoverage(
  state: State,
  chunkOptions: { maxFilesPerChunk: number; maxChangedLinesPerChunk: number },
): void {
  // The selector did not run, so there was nothing to pack and
  // the change set was not chunked. The summary says so: a
  // review that did not chunk must not read like one that did.
  //
  // A measured change set that fits one pass needs no statement:
  // the run did not need chunks, and there is nothing to say.
  // The dispatch carries on either way — the experts still run.
  const budget = chunkBudgetState(state.runStatsDraft, chunkOptions);
  if (!budget.needed) return;
  state.chunkCoverage = {
    skipped: {
      reason: budget.measured
        ? "the change set was too large for one review pass, and the file selection did not run"
        : "the file selection did not run, and the change set's size was never measured",
      filesInScope: budget.measured ? budget.files : null,
    },
  };
}

/**
 * skillDispatchSubStage is today's skill dispatch: the expert panel,
 * chunked when the change set needs chunks.
 *
 * BOOP-1377: this is the FAIL-OPEN path. The plan replaced it on the
 * review's path, and a plan that cannot be produced, an assignment
 * that cannot be made, and a plan that leaves a changed range
 * unassigned all land here. It is not a second pipeline: it is the
 * path the review took before the plan existed, reached through one
 * branch, and the summary states that the fallback ran.
 */
export async function skillDispatchSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const pick = overrides.pickExperts || pickExperts;
  const run = overrides.runExperts || runExperts;
  let names = pick(state.classification || { type: "unknown", confidence: "low" });
  names = applyTenantSkillSet(ctx, deps, names);
  const decision = await applyDispatchDecisions(ctx, deps, state, names);
  if (decision.action === "skip") return;
  // BOOP-1671: a mechanical gate on security-relevant paths narrows the
  // picked panel to security-capable lenses and carries its own partial
  // coverage reason. The decision never reads `state.dispatchedExperts`
  // back as an input — that field is this stage's output.
  const partialFailure: Array<{ name: string; err: unknown }> =
    decision.action === "narrowed" ? [decision.partialFailure] : [];
  if (decision.action === "narrowed") names = decision.names;
  // BOOP-341: the cap is applied after the BOOP-94 block above on
  // purpose: that block sets the ceiling, so capping first would let
  // a complexity decision narrow the ceiling with no second pass to
  // apply it.
  names = capPanelAtQuota(deps, names);
  // BOOP-329: the depth tier is this panel's own budget, so it is
  // picked here, where the budget is spent.
  selectReviewDepthForRun(ctx, deps, state);
  names = capPanelAtReviewDepth(deps, state, names);
  if (names.length === 0) {
    failEmptyDispatch(deps, state);
    return;
  }
  deps.log("dispatch", "picked experts", { names });
  // Pin the panel on state before dispatch. The run-index row
  // (scripts/review.ts) derives expertsCompleted/expertsFailed
  // from this list — the pre-2026-09-16-fix rows all recorded
  // 0/0 because the row builder read a State field that never
  // existed.
  //
  state.dispatchedExperts = names;
  const shared = {
    classification: state.classification,
    ranked: state.classification?.ranked,
    walkthrough: state.walkthrough,
    findings: [],
  };
  // BOOP-300: an oversized change set is reviewed in chunks. The
  // plan needs the per-file diff sizes, which the selection stage
  // measured; a run without a selection has no file sizes to pack
  // and takes the single-pass path.
  const chunking = isEnabled(ctx.featureFlags ?? {}, FLAG_CHUNKING);
  const chunkOptions = chunkOptionsFromEnv(deps.env ?? {});
  const chunkPlan = chunking
    ? planChunks(chunkableFromSelection(state.selection), chunkOptions)
    : null;
  if (chunkPlan && chunkPlan.chunks.length > 1) {
    await dispatchChunked(
      names,
      ctxWithAdjudications(ctx, state),
      deps,
      run,
      shared,
      chunkPlan,
      state,
      partialFailure,
    );
    return;
  }
  if (chunking && state.selectionDegradedReason) {
    recordSkippedChunkCoverage(state, chunkOptions);
  }
  // runExperts is a partial-failure-tolerant dispatch: a single
  // expert throwing (missing lens file, LLM 5xx, parse failure)
  // does NOT abort the run. Successful experts contribute their
  // findings; failed ones are surfaced via the `failed` field and
  // the workflow continues with a (smaller) expert pool. The
  // narrator sees zero findings when every expert failed, which
  // its placeholder path handles cleanly.
  const result = await run(names, ctxWithAdjudications(ctx, state), deps, shared);
  const { findings, lensTelemetry, failed: expertFailed } = normalizeDispatchResult(result);
  state.findings = findings;
  state.lensTelemetry = lensTelemetry;
  state.failedExperts = [...partialFailure, ...expertFailed];
  deps.log("dispatch", "experts returned", {
    count: findings.length,
    names,
    lensRows: lensTelemetry.length,
    failed_experts: expertFailed.length,
  });
}

/**
 * reviewDispatchSubStage is the review's dispatch stage (BOOP-1377).
 *
 * Two paths, one stage. A plan means the packets run: each packet
 * reads its own ranges and answers its own concern's question. No
 * plan means the fail-open path runs: today's chunk partition and
 * skill dispatch, and the summary says the fallback ran.
 *
 * The run is never blocked by the plan. That is the whole reason the
 * fallback exists, and it is why there is no feature flag.
 */
export async function reviewDispatchSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const plan = state.plan;
  if (!plan) {
    deps.log("dispatch", "no plan; the fallback skill dispatch runs", {
      reason: state.planFallback?.reason ?? null,
    });
    // The routing was guessed: the tier default panel over the whole
    // change set, not a plan over the change's contracts. The flag
    // says so, and the narrate stage turns it into a coverage gap
    // and a capped confidence, so a fallback review never reads as a
    // planned one.
    state.classifierDegraded = true;
    await skillDispatchSubStage(ctx, deps, overrides, state);
    return;
  }
  await packetDispatchSubStage(ctx, deps, overrides, state, plan);
}

/**
 * packetDispatchSubStage runs a plan's packets.
 *
 * BOOP-1377: this is on the review's path. The plan is read from
 * the state (the plan sub-stage wrote it), and the packets answer
 * the concern their bundle carries.
 *
 * The stage writes the pipeline's own fields — the findings, the
 * telemetry, the failed packets — so the rest of the pipeline reads
 * a packet run the way it reads an expert run. The packets' answers
 * (the verdict, the ranges read, the unverified concerns, the
 * non-issues) ride on `state.packetResults` for the orchestrator
 * (#1375).
 */
export async function packetDispatchSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  plan: Plan,
): Promise<PacketDispatchResult> {
  const run = overrides.runPackets || dispatchPackets;
  const cards = state.contractCards ?? [];
  const result = await run(ctx, deps, plan, cards);
  state.findings = result.findings;
  state.lensTelemetry = result.telemetry;
  state.failedExperts = result.failed.map((f) => ({ name: f.name, err: f.err }));
  state.dispatchedExperts = plan.packets.map((p) => packetLensName(p.index));
  state.packetResults = result.packets;
  // BOOP-167: a plan that carries no packet dispatches nobody. The
  // packet dispatch returns an empty result for it, which the narrate
  // placeholder would read as a clean pass; record the reason instead.
  if (plan.packets.length === 0) {
    recordEmptyPanel(
      deps,
      state,
      "the review plan carries no packet",
      { logMsg: "the review plan carries no packet; partial-failure review" },
    );
  }
  // BOOP-1379: record the run's units on the coverage tracker.
  recordUnits(state.readCoverage, unitsFromPlan(plan, result.packets));
  deps.log("dispatch", "the packets answered", {
    packets: result.packets.length,
    findings: result.findings.length,
    failed_experts: state.failedExperts?.length ?? 0,
  });
  return { ...result, failed: state.failedExperts ?? result.failed };
}

// ctxWithAdjudications returns the ctx copy the expert prompt builder
// reads the prior adjudications from (BOOP-68). Ctx is shared across
// stages, so this is a copy, not a mutation — the same contract the
// narrate stage's ctx copy states. An empty block returns the shared
// ctx untouched: a run with no seeded prior findings renders the
// expert prompt byte-identical to the pre-BOOP-68 shape.
//
// Exported for the contract tests that pin each dispatch surface
// (single-pass, chunked, and both meta-review re-dispatch sites)
// handing the block through.
export function ctxWithAdjudications(ctx: Ctx, state: State): Ctx {
  const block = state.priorAdjudicationsBlock || "";
  if (!block) return ctx;
  return { ...ctx, priorAdjudicationsBlock: block };
}

/**
 * normalizeDispatchResult reads the dispatch result into one shape.
 *
 * `runExperts` returns the rich result; an override may return the
 * bare findings array. Both paths — the single-pass dispatch and the
 * chunked one — read the result through here, so the two cannot
 * drift on what a result means.
 */
function normalizeDispatchResult(result: unknown): {
  findings: Finding[];
  lensTelemetry: LensTelemetry[];
  failed: Array<{ name: string; err: unknown }>;
} {
  if (Array.isArray(result)) {
    return { findings: result, lensTelemetry: [], failed: [] };
  }
  const rich = (result || {}) as {
    findings?: Finding[];
    lensTelemetry?: LensTelemetry[];
    failed?: Array<{ name: string; err: unknown }>;
  };
  return {
    findings: rich.findings || [],
    lensTelemetry: rich.lensTelemetry || [],
    failed: rich.failed || [],
  };
}

/**
 * chunkBudgetState reads the diff against one chunk's budget.
 *
 * An unmeasured size is NOT a small one: the diff shape is
 * measured in the fetch stage, but a run whose range was unknown
 * has no shape either, and the runner cannot claim the change set
 * was small when it does not know how big it was. So an
 * unmeasured size counts as "the chunking was needed, or cannot
 * be ruled out", and the summary says the change set's size was
 * never measured rather than that it did not need to be.
 */
function chunkBudgetState(
  draft: State["runStatsDraft"],
  options: { maxFilesPerChunk: number; maxChangedLinesPerChunk: number },
): { files: number; measured: boolean; needed: boolean } {
  const files = draft?.diffFiles;
  const insertions = draft?.diffInsertions;
  const deletions = draft?.diffDeletions;
  if (files === undefined || insertions === undefined || deletions === undefined) {
    return { files: 0, measured: false, needed: true };
  }
  const changedLines = insertions + deletions;
  return {
    files,
    measured: true,
    needed:
      files > options.maxFilesPerChunk || changedLines > options.maxChangedLinesPerChunk,
  };
}

/**
 * chunkableFromSelection reads the per-file diff sizes the chunk
 * planner packs by. The selection stage measured them; a run
 * without a selection has none, and the planner is not used.
 *
 * A degraded selection (the collector failed) therefore skips the
 * chunking entirely: without the per-file sizes there is nothing
 * to pack, and without the paths there is nothing to scope a
 * chunk to. The run says so — the summary carries the selection's
 * degraded note — and the diff shape is still measured, so the
 * model routing (BOOP-309) and the review depth (BOOP-329) still
 * have a size to work from.
 */
function chunkableFromSelection(
  selection: State["selection"],
): ChunkableFile[] {
  if (!selection) return [];
  return selection.decisions
    .filter((d) => d.willReview)
    .map((d) => ({ path: d.path, changedLines: d.changedLines }));
}

/**
 * chunkDispatchDeps gives each chunk its own dispatch snapshot.
 *
 * The snapshot records which experts already finished so a retried
 * run resumes instead of re-running them. With one snapshot for
 * the whole dispatch, the second chunk would find every expert
 * "already completed" and skip the review entirely — so the
 * snapshot is per chunk.
 */
function chunkDispatchDeps(deps: Deps, index: number): Deps {
  if (!deps.dispatchSnapshotPath) return deps;
  return { ...deps, dispatchSnapshotPath: `${deps.dispatchSnapshotPath}.chunk-${index}` };
}

/**
 * dispatchChunked reviews the change set one chunk at a time and
 * merges the results.
 *
 * A chunk that fails is reported, never dropped: its files are
 * uncovered, its failed experts are surfaced, and the summary
 * states the gap. The merge is the conservative reducer in
 * `chunk_merge.ts` — the review is never less alarming than its
 * worst chunk.
 */
function projectedChunkMs(observed: number[]): number {
  // The projection is the *observed* cost of the chunks that ran,
  // not the per-expert timeout. The timeout is a worst case (15
  // minutes per expert), and a budget measured against it would
  // skip every chunk before the first one started.
  if (observed.length === 0) return 0;
  return observed.reduce((a, b) => a + b, 0) / observed.length;
}

type ChunkRun = {
  outcome: ChunkOutcome;
  durationMs: number;
  observeDuration: boolean;
};

async function runChunk(
  chunk: ReviewChunk,
  names: string[],
  ctx: Ctx,
  deps: Deps,
  run: NonNullable<Overrides["runExperts"]>,
  shared: ExpertShared,
  plan: ChunkPlan,
): Promise<ChunkRun> {
  const chunkStartedAt = Date.now();
  let chunkResult: {
    findings: Finding[];
    lensTelemetry: LensTelemetry[];
    failed: Array<{ name: string; err: unknown }>;
  };
  try {
    chunkResult = normalizeDispatchResult(
      await run(names, ctx, chunkDispatchDeps(deps, chunk.index), {
        ...shared,
        chunkPaths: chunk.paths,
        chunkIndex: chunk.index,
        chunkCount: plan.chunks.length,
      }),
    );
  } catch (err) {
    const durationMs = Date.now() - chunkStartedAt;
    deps.errlog("dispatch", "chunk review failed", {
      chunk: chunk.index + 1,
      files: chunk.paths.length,
      err: String(err instanceof Error ? err.message : err),
    });
    // B2: a chunk that threw produced no review. Its experts
    // are recorded as failed so the narrator takes the
    // partial-failure path instead of the clean "no findings
    // means approval" one.
    return {
      // The chunk took the time it took, failed or not: the
      // projection for the next chunk must not run on a stale
      // estimate.
      observeDuration: true,
      durationMs,
      outcome: {
        ok: false,
        chunk,
        error: err instanceof Error ? err.message : String(err),
        failedExperts: [...names],
      },
    };
  }
  const durationMs = Date.now() - chunkStartedAt;
  const failedNames = chunkResult.failed.map((f) => f.name);
  if (chunkResult.failed.length > 0 && chunkResult.failed.length >= names.length) {
    // Every expert in the chunk failed: the chunk produced no
    // review at all, and its files are uncovered.
    return {
      observeDuration: false,
      durationMs,
      outcome: {
        ok: false,
        chunk,
        error: describeFailedExperts(chunkResult.failed),
        failedExperts: failedNames,
      },
    };
  }
  return {
    observeDuration: true,
    durationMs,
    outcome: {
      ok: true,
      chunk,
      findings: chunkResult.findings,
      confidence: chunkResult.failed.length > 0 ? "low" : "high",
      telemetry: chunkResult.lensTelemetry,
      failedExperts: failedNames,
      durationMs,
    },
  };
}

async function dispatchChunked(
  names: string[],
  ctx: Ctx,
  deps: Deps,
  run: NonNullable<Overrides["runExperts"]>,
  shared: ExpertShared,
  plan: ChunkPlan,
  state: State,
  partialFailure: Array<{ name: string; err: unknown }> = [],
): Promise<void> {
  deps.log("dispatch", "change set split into chunks", {
    chunks: plan.chunks.length,
    files: plan.totalFiles,
    uncovered: plan.uncovered.length,
  });
  const outcomes: ChunkOutcome[] = [];
  // F5: the chunks run in series, and each one runs the whole
  // panel. A change set that needs six chunks can outlast the
  // Job's deadline, and a killed Job posts no review at all —
  // worse than a partial one. The budget bounds the dispatch: a
  // chunk that does not fit in what is left is not started, and
  // its files are reported as unreached.
  const budgetMs = chunkTimeBudgetMs(deps.env ?? {});
  const dispatchStartedAt = Date.now();
  const observedChunkMs: number[] = [];
  let unreached: ReviewChunk[] = [];
  for (const chunk of plan.chunks) {
    const elapsed = Date.now() - dispatchStartedAt;
    const projected = projectedChunkMs(observedChunkMs);
    if (observedChunkMs.length > 0 && elapsed + projected > budgetMs) {
      unreached = plan.chunks.slice(plan.chunks.indexOf(chunk));
      deps.log("dispatch", "chunk time budget spent; the remaining chunks are not reviewed", {
        budget_ms: budgetMs,
        elapsed_ms: elapsed,
        projected_chunk_ms: Math.round(projected),
        unreached: unreached.length,
      });
      break;
    }
    const result = await runChunk(chunk, names, ctx, deps, run, shared, plan);
    outcomes.push(result.outcome);
    if (result.observeDuration) observedChunkMs.push(result.durationMs);
  }
  const merged = mergeChunkOutcomes(outcomes);
  state.findings = merged.findings;
  state.lensTelemetry = merged.telemetry;
  state.failedExperts = [
    ...partialFailure,
    ...merged.failedExperts.map((f) => ({
      name: f.name,
      err: new Error(f.error),
    })),
  ];
  state.chunkCoverage = {
    chunkCount: plan.chunks.length,
    chunksRun: merged.chunksRun,
    chunksFailed: merged.chunksFailed,
    filesInScope: plan.totalFiles,
    filesCovered: merged.coveredPaths.length,
    // F1: the two kinds of gap stay apart. A file whose chunk
    // failed and a file the chunk budget never reached are
    // different facts, and the summary states them under their
    // own reason.
    failedChunkPaths: merged.failedChunkPaths,
    uncoveredPaths: plan.uncovered,
    unreachedChunks: unreached.map((c) => ({ index: c.index, paths: c.paths })),
    failedChunks: merged.failedChunks.map((f) => ({
      index: f.index,
      paths: f.paths,
      error: f.error,
    })),
  };
  deps.log("dispatch", "chunks merged", {
    findings: merged.findings.length,
    chunks_run: merged.chunksRun,
    chunks_failed: merged.chunksFailed,
    covered_files: merged.coveredPaths.length,
    lens_rows: merged.telemetry.length,
    duration_ms: merged.durationMs,
  });
}

function errorDetail(detail: unknown): string {
  if (detail instanceof Error) return detail.message;
  return detail ? String(detail) : "";
}

/** describeFailedExperts renders a chunk's expert failures in one line. */
function describeFailedExperts(failed: Array<{ name: string; err: unknown }>): string {
  const names = failed.map((f) => f.name).filter(Boolean);
  const reason = errorDetail(failed[0]?.err);
  const who = names.length > 0 ? names.join(", ") : "every expert";
  return reason ? `${who} failed: ${reason}` : `${who} failed`;
}


