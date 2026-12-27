import {
  EXPERT_POOL,
  defaultMetaReview,
  gather,
  mergeByExpert,
  runExperts,
} from "./experts.ts";
import {
  applyVerdicts,
  defaultValidateFindings,
} from "./validate.ts";
import {
  buildPriorAdjudications,
  classifyPriorFindings,
  fetchAddressedSignal,
  fetchPriorFindings,
  readPriorFindingsFromMetaDir,
  renderPriorAdjudicationsBlock,
  renderPriorFindingsBlock,
  applyIgnoredSignal,
  type PriorFindingInput,
} from "./prior_findings.ts";
import { detectTestGapClusters, killFilter } from "./kill_filter.ts";
import { runAnswerOrchestrator } from "./answer_orchestrator.ts";
import { gatePreExistingFindings, reportIdlessFindings } from "./preexisting.ts";
import { attributeStackOwnership } from "./stack_ownership.ts";
import { readRepoFileText } from "./line_anchor.ts";
import { assertSafeRef, assertSafeSha } from "./security.ts";
import {
  scopeDepsFrom,
  scopeForRun,
} from "./diff_scope.ts";
import { repoDirFor } from "./workflow_context_stages.ts";
import {
  findBorderlineDrops,
  reviewBorderlineDrops,
} from "./decisions/backstops.ts";
import { escalateFindingsWithDecision } from "./rule_escalate.ts";
import { startsWithPlaceholderSentinel } from "./walkthrough.ts";
import {
  adversaryEnabled,
  adversaryThreshold,
  applyAdversary,
  defaultAdversaryPass,
} from "./adversary.ts";
import {
  runTrapsPass,
  TRAPS_TIMEOUT_MS,
  type AdversaryTrapResult,
} from "./adversary_traps.ts";
import { ctxWithAdjudications } from "./workflow_dispatch_stages.ts";
import { withStreamSink } from "./streams.ts";
import { remainingBudgetMs } from "./budget.ts";
import type {
  Ctx,
  Deps,
  Finding,
  FindingVerdict,
  LensTelemetry,
  OrchestratorResult,
  Overrides,
  Plan,
  State,
} from "../types.ts";

const TAG_PRIOR_ADJUDICATIONS = "prior-adjudications";
const TAG_META_REVIEW = "meta-review";
const TAG_ADVERSARY_TRAPS = "adversary-traps";

export async function gatherSubStage(_ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  if (typeof overrides.gather === "function") {
    state.findings = overrides.gather(state.findings || []);
  } else {
    state.findings = gather(state.findings || []);
  }
  deps.log("gather", "de-duplicated findings", {
    count: (state.findings || []).length,
  });
}

/**
 * orchestratorSubStage adjudicates the packets' answers (BOOP-1375).
 *
 * The packets answer; this stage reads the answers. One call takes the
 * plan and every packet's answer and returns the review's decisions:
 * the deduped findings, the inline set, the summary set, the dropped
 * set (each drop with a reason), the bounded follow-up packets, and the
 * contracts no packet answered.
 *
 * The orchestrator FEEDS the mechanical kill filter; it does not replace
 * it. The findings it kept become the pipeline's findings, and the
 * kill-filter sub-stage gates them exactly as it gates the expert
 * panel's findings: the orchestrator never drops a finding for having
 * no path:line or a short body.
 *
 * BOOP-1376: the orchestrator also carries the packets' completeness
 * score. The score rides beside the adjudication call, as its own
 * Decisions API request, and its only power is to add a follow-up
 * packet: no finding is removed for scoring badly.
 */
export async function orchestratorSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  plan: Plan,
): Promise<OrchestratorResult> {
  const run = overrides.runAnswerOrchestrator || runAnswerOrchestrator;
  const result = await run(ctx, deps, plan, state.packetResults || []);
  state.orchestrator = result;
  state.findings = result.findings;
  deps.log("orchestrator", "the packets' answers were adjudicated", {
    findings: result.findings.length,
    inline: result.inline.length,
    summary: result.summary.length,
    dropped: result.dropped.length,
    follow_ups: result.followUps.length,
    uncovered_contracts: result.uncoveredContracts.length,
    // BOOP-1376: the completeness score is reported, never acted on
    // here: a packet that scored badly earned a follow-up, and no
    // finding was removed for it.
    completeness_incomplete: (result.completeness ?? []).filter(
      (c) => c.verdict === "incomplete",
    ).length,
    degraded: result.degraded,
  });
  return result;
}

/**
 * reviewOrchestratorSubStage is the review's orchestrator stage
 * (BOOP-1377).
 *
 * With a plan, it adjudicates the packets' answers. Without one, the
 * fail-open path ran: the skill dispatch's findings are already the
 * review's, and the mechanical kill filter and the challenge pass are
 * what judge them. There is nothing for the orchestrator to
 * adjudicate, and it says so rather than pretending to.
 */
export async function reviewOrchestratorSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const plan = state.plan;
  if (!plan) {
    deps.log("orchestrator", "the fallback dispatch ran; there are no packet answers to adjudicate", {
      reason: state.planFallback?.reason ?? null,
    });
    return;
  }
  await orchestratorSubStage(ctx, deps, overrides, state, plan);
}


export async function killFilterSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const result = killFilter(state.findings || []);
  // BOOP-93: `killFilter` keeps its synchronous, purely-mechanical
  // contract. The borderline pass is separate and runs after, so a
  // drop the rules made unambiguously is never second-guessed — only
  // the ones that missed by a word or two.
  const borderline = await reviewBorderlineDrops(
    findBorderlineDrops(result.rejected),
    ctx,
    deps,
  );
  state.findings = [...result.findings, ...borderline.reinstated];
  const keptIds = new Set(borderline.reinstated.map((f) => f.id));
  state.rejectedFindings = [
    ...result.rejected.filter((f) => !keptIds.has(f.id)),
    ...borderline.rejected,
  ];
  // Re-evaluate surviving findings against project rules
  // (SKILL.md payload rules today; future rules live in the
  // same module). The kill filter is the mechanical gate
  // for noise; the escalator is the mechanical gate for
  // project-rule violations the LLM downgraded to
  // Optional / Follow-up. Both run before the narrator sees
  // the findings, so the summary's triage table reflects
  // the rule-aware severity.
  // A placeholder walkthrough says nothing about the change, so it
  // must not reach the decision as if it did. The narrate stage sets
  // ctx.walkthroughIsPlaceholder, but that runs after this stage; the
  // sentinel predicate is the signal available here.
  const walkthroughSummary = startsWithPlaceholderSentinel(state.walkthrough)
    ? undefined
    : state.walkthrough;
  const escalated = await escalateFindingsWithDecision(
    state.findings,
    // The walkthrough is the one input ctx does not carry; the changed
    // paths come from ctx.scope / ctx.changedPaths inside the decision.
    walkthroughSummary,
    ctx,
    deps,
  );
  state.findings = escalated.findings;
  deps.log("kill-filter", "applied mechanical gate", {
    emitted: (state.findings || []).length + result.rejectedCount,
    kept: result.keptCount,
    // BOOP-360: verified non-issues, counted apart from the kept
    // findings so the ratio panel's kept number stays honest.
    non_issues: result.nonIssueCount,
    rejected: result.rejectedCount,
    rule_escalations: escalated.report,
  });
  // BOOP-73: sibling test-gap consolidation signal. Purely
  // presentational — the cluster is logged so the narrator is
  // told to render one row whose Summary lists every surface;
  // nothing is rejected and severities are untouched.
  const clusters = detectTestGapClusters(state.findings);
  if (clusters.length > 0) {
    state.testGapClusters = clusters;
    for (const c of clusters) {
      deps.log("kill-filter", `test-gap cluster: ${c.ids.length} findings, 1 theme`, {
        severity: c.severity,
        paths: c.paths,
        ids: c.ids,
      });
    }
  }
}


// BOOP-471: the pre-existing gate. A finding whose flagged code is
// present, unchanged, at the base commit targets pre-existing code —
// the 20261102-150555 retro's §4.7: the run's matched security FPs
// were all pre-existing-shape. The gate is the mechanical "is the
// flagged code unchanged at base?" check (retro plan P2-9): content
// match, no LLM call, the ADR-RETRO-C-02 sub-stage shape.
//
// The demotion is presentational and never silent (the maintainer's
// 2026-11-03 decision): the finding STAYS a kept finding, stamped
// `preExisting` with the base evidence; the summary stage moves its
// row into the labeled pre-existing section and the inlines stage does
// not post it. The narrator still sees the finding, so the benchmark's
// serialization-as-usual still carries it — the bench path is
// untouched (PR #832: the golden set counts pre-existing findings as
// TPs, so the bench-serialization half of the demotion is the A/B's
// decision, not this PR's). The docs state the approximation and the
// label's no-causal-claim rule. Fail-soft: any read failure leaves the
// finding untouched, and the stage never throws.
const TAG_PRE_EXISTING = "pre-existing-gate";

// The git read bounds, one pair for both readers: the base blob read
// uses the same ceiling the prior-findings classifier's `git show`
// uses (a 1 MB blob cap — findings target source files, not bundles)
// and the scope's 30 s timeout.
const PREEXISTING_GIT_TIMEOUT_MS = 30_000;
const PREEXISTING_MAX_BUFFER = 1 << 20;

// resolveGateBaseCommit resolves the base commit the gate compares
// against: the merge base of the review range's two sides — the commit
// the three-dot diff is computed against, which is what "present at
// base" means for this review (a narrowed re-review's base is the
// previous head, the checkpoint gate having verified the ancestry).
// Null on any failure — an unresolvable base skips the gate (fail-soft
// keep), it never invents one. The sides of a scope-resolved range were
// already vetted when the range was built; the re-asserts here are the
// same defense-in-depth ensureMergeBase applies.
async function resolveGateBaseCommit(
  deps: Deps,
  repoDir: string,
  range: string,
): Promise<string | null> {
  const sep = range.indexOf("...");
  if (sep <= 0) return null;
  const baseSide = range.slice(0, sep);
  const headSide = range.slice(sep + 3);
  if (!baseSide || !headSide) return null;
  let baseRef: string;
  let headRef: string;
  try {
    baseRef = assertSafeRef("review range base", baseSide);
    headRef = assertSafeSha("review range head", headSide);
  } catch {
    return null;
  }
  try {
    const out = await deps.execFile(
      "git",
      ["merge-base", baseRef, headRef],
      { cwd: repoDir, timeout: PREEXISTING_GIT_TIMEOUT_MS, maxBuffer: PREEXISTING_MAX_BUFFER },
    );
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return null;
    const sha = String(out?.stdout ?? "").trim();
    return assertSafeSha("merge base", sha);
  } catch {
    return null;
  }
}

// makeBaseContentReader memoizes one `git show <base>:<path>` per path
// for this stage run — findings on the same file share the read. Every
// failure mode resolves null; the stage logs the per-finding reasons
// and the aggregate count. A fake that resolves with an exit code must
// not read as content (the same guard gitChangedFiles applies).
function makeBaseContentReader(
  deps: Deps,
  repoDir: string,
  baseSha: string,
): (path: string) => Promise<string | null> {
  const cache = new Map<string, string | null>();
  return async (path: string): Promise<string | null> => {
    if (cache.has(path)) return cache.get(path) ?? null;
    let text: string | null = null;
    try {
      const out = await deps.execFile(
        "git",
        ["show", `${baseSha}:${path}`],
        { cwd: repoDir, timeout: PREEXISTING_GIT_TIMEOUT_MS, maxBuffer: PREEXISTING_MAX_BUFFER },
      );
      if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
        deps.log(TAG_PRE_EXISTING, "base content unavailable; finding kept", {
          path,
          err: (out.stderr || `git show exited ${out.exitCode}`).trim().slice(0, 200),
        });
      } else {
        text = String(out?.stdout ?? "");
      }
    } catch (err) {
      deps.log(TAG_PRE_EXISTING, "base content unavailable; finding kept", {
        path,
        err: String(err instanceof Error ? err.message : err).slice(0, 200),
      });
    }
    cache.set(path, text);
    return text;
  };
}

export async function preExistingGateSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const findings = state.findings || [];
  // The writer invariant's runtime watch (PR #835 review round 6,
  // F1): every writer of state.findings mints an id — the expert
  // parser (`${name}-${i}`), static-analysis (`static-*`),
  // obligations (`OBL-N`), the trap pass (`TRAP-N`) — so an id-less
  // finding here means a writer broke the invariant. The gate is the
  // one stage every kept finding passes through, so the watch lives
  // here, before any early return: fail-open (an unstamped finding
  // flows exactly as before), logged, never silent.
  reportIdlessFindings({
    errlog: deps.errlog,
    stage: TAG_PRE_EXISTING,
    scope: "any-idless",
    consequence: "the pre-existing gate did not evaluate it (fail open)",
    findings,
  });
  const candidates = findings.filter(
    (f) => f && f.id && f.path && Number.isInteger(f.line) && f.kind !== "non-issue",
  );
  const record = (
    ran: boolean,
    checked: number,
    demoted: number,
    reason?: string,
  ): void => {
    state.preExistingSummary = {
      ran,
      checked,
      demoted,
      ...(reason ? { reason } : {}),
    };
  };
  if (candidates.length === 0) {
    record(false, 0, 0);
    deps.log(TAG_PRE_EXISTING, "nothing to check", { findings: findings.length });
    return;
  }
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    record(false, 0, 0, "no repo directory was available");
    deps.log(TAG_PRE_EXISTING, "skipped (fail-soft)", { reason: "no repo directory" });
    return;
  }
  try {
    // The scope is memoized on ctx; a pod that resumes past the scope
    // sub-stage resolves it here through the same resolver the other
    // consumers use, so the gate never walks a different range.
    const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
    if (!scope) {
      record(false, 0, 0, "the review scope could not be resolved");
      deps.log(TAG_PRE_EXISTING, "skipped (fail-soft)", { reason: "no scope" });
      return;
    }
    // #1366: under a verified StackScope, compare against the stack base
    // commit (`scope.stack.baseCommit`) so ancestor-introduced code no
    // longer reads as pre-existing. Non-stacked PRs keep the PR merge-base.
    const usingStackBase = Boolean(scope.stack?.baseCommit);
    const baseCommit = usingStackBase
      ? scope.stack!.baseCommit
      : await resolveGateBaseCommit(deps, repoDir, scope.range);
    if (!baseCommit) {
      record(false, 0, 0, "the base commit could not be resolved");
      deps.log(TAG_PRE_EXISTING, "skipped (fail-soft)", { reason: "no base commit" });
      return;
    }
    const baseLabel = baseCommit.slice(0, 7);
    const readBase = makeBaseContentReader(deps, repoDir, baseCommit);
    // The head side reads the checkout through the same guarded reader
    // the anchor resolver uses; memoized per path like the base side.
    const headCache = new Map<string, Promise<string | null>>();
    const readHead = (path: string): Promise<string | null> => {
      if (!headCache.has(path)) {
        headCache.set(path, readRepoFileText(deps.fs, repoDir, path));
      }
      return headCache.get(path)!;
    };
    const result = await gatePreExistingFindings(findings, {
      readHead,
      readBase,
      baseLabel,
      isStackBase: usingStackBase,
    });
    // The stamped findings stay in the kept list, in order — the demotion
    // is presentational (the summary stage + the inlines stage own it),
    // and the narrator still sees them so the benchmark's serialization
    // carries them. Re-runs are naturally idempotent: stamping the same
    // finding twice stamps the same copy.
    let updatedFindings = result.findings;
    // #1366: attribute stack ownership for findings outside this PR's
    // anchoring diff under a verified StackScope (no new workflow stage).
    if (scope.stack && ctx.prHeadSha) {
      const owned = await attributeStackOwnership(updatedFindings, {
        scope,
        headSha: ctx.prHeadSha,
        repoDir,
        execFile: deps.execFile,
        log: deps.log,
        errlog: deps.errlog,
      });
      updatedFindings = owned.findings;
      deps.log("stack-ownership", "applied stack ownership attribution", {
        ran: true,
        attributedToAncestor: owned.attributedToAncestor,
        unknownOwner: owned.unknownOwner,
        selfCheckMismatches: owned.selfCheckMismatches.length,
      });
    } else {
      deps.log("stack-ownership", "skipped stack ownership attribution", {
        ran: false,
        reason: scope.stack
          ? "missing PR head SHA"
          : (scope.stackUnverifiedReason ?? "no verified stack scope"),
      });
    }
    state.findings = updatedFindings;
    record(true, result.checked, result.demoted.length);
    deps.log(TAG_PRE_EXISTING, "applied pre-existing gate", {
      checked: result.checked,
      demoted: result.demoted.length,
      kept: state.findings.length,
      base: baseLabel,
      ...(usingStackBase ? { stackBase: true } : {}),
      read_failures: result.readFailures,
      unevaluable: result.unevaluable,
    });
    for (const f of result.demoted) {
      deps.log(TAG_PRE_EXISTING, "demoted: flagged code present at base", {
        id: f.id,
        path: f.path,
        line: f.line,
        reason: f.preExistingReason,
      });
    }
  } catch (err) {
    deps.errlog(TAG_PRE_EXISTING, "gate failed; findings unchanged (fail-soft)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    record(false, 0, 0, "gate failed (fail-soft)");
  }
}



// priorAdjudicationsSubStage is the classification half of the old
// prior-findings stage, moved ahead of dispatch (BOOP-68): the expert
// panel reads the prior adjudications so a re-review cites settled
// ground instead of re-deriving it, and the narrate stage's triage
// reads the same state fields — so the classification runs exactly
// once per run, here. Fail-open: a failed lookup leaves the state
// fields unset, which every consumer reads as "no prior context".
//
// The expert-facing block (state.priorAdjudicationsBlock) carries the
// prior run's ORIGINAL verdict text plus the ledger's verified
// non-issue rows (kind: "non-issue") as "already verified"; the
// defect rows keep the narrator's triage and classification POST
// unchanged.
export async function priorAdjudicationsSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (ctx.reviewNumber <= 1) {
    // Local-review seeding (2026-09-16 retro, action item 1).
    // Local runs always carry reviewNumber=1 and no dashboard,
    // so this branch used to skip unconditionally — every local
    // re-review of the same PR re-derived the prior run's
    // findings from scratch. When the BOOP_HOME convention has
    // a per-PR index, seed from the previous run's findings
    // ledger instead. Production K8s runs have no prMetaDir and
    // are unaffected.
    if (ctx.prMetaDir) {
      const seeded = await readPriorFindingsFromMetaDir(
        ctx.prMetaDir,
        ctx.reviewId,
        ctx.prHeadSha,
        deps.fs,
        deps.log,
      );
      if (seeded.findings.length > 0 || seeded.nonIssues.length > 0) {
        await storePriorAdjudications(seeded.findings, seeded.nonIssues, ctx, deps, state);
        deps.log(TAG_PRIOR_ADJUDICATIONS, "seeded from local run index", {
          source: "runs.jsonl",
          total: state.priorFindingsSummary?.total ?? 0,
          fixed: state.priorFindingsSummary?.fixed ?? 0,
          stillOpen: state.priorFindingsSummary?.stillOpen ?? 0,
          notVerifiable: state.priorFindingsSummary?.notVerifiable ?? 0,
          verifiedNonIssues: seeded.nonIssues.length,
        });
        return;
      }
      deps.log(TAG_PRIOR_ADJUDICATIONS, "skipped (first review; no local prior runs found)");
      return;
    }
    state.priorFindings = [];
    state.priorFindingsSummary = {
      total: 0,
      fixed: 0,
      stillOpen: 0,
      notVerifiable: 0,
      block: "",
    };
    deps.log(TAG_PRIOR_ADJUDICATIONS, "skipped (first review)");
    return;
  }
  const prior = await fetchPriorFindings(ctx, deps);
  if (prior.findings.length === 0 && prior.nonIssues.length === 0) {
    state.priorFindings = [];
    state.priorFindingsSummary = {
      total: 0,
      fixed: 0,
      stillOpen: 0,
      notVerifiable: 0,
      block: "",
    };
    deps.log(TAG_PRIOR_ADJUDICATIONS, "no prior findings to classify");
    return;
  }
  await storePriorAdjudications(prior.findings, prior.nonIssues, ctx, deps, state);
  deps.log(TAG_PRIOR_ADJUDICATIONS, "classified prior findings", {
    total: state.priorFindingsSummary?.total ?? 0,
    fixed: state.priorFindingsSummary?.fixed ?? 0,
    stillOpen: state.priorFindingsSummary?.stillOpen ?? 0,
    notVerifiable: state.priorFindingsSummary?.notVerifiable ?? 0,
  });
}

// storePriorAdjudications classifies the defect rows and builds the
// expert-facing block in one place, so the seeded local path and the
// receiver-fed re-review path cannot drift on what lands in state.
// The joined rows are an intermediate: only the rendered block is
// read downstream (ctxWithAdjudications), so nothing else lands on
// state.
async function storePriorAdjudications(
  defects: PriorFindingInput[],
  nonIssues: PriorFindingInput[],
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<void> {
  const classified = await classifyPriorFindings(defects, ctx, deps);
  state.priorFindings = classified.findings;
  state.priorFindingsSummary = {
    ...classified.summary,
    block: renderPriorFindingsBlock(classified.summary),
  };
  state.priorAdjudicationsBlock = renderPriorAdjudicationsBlock(
    buildPriorAdjudications(defects, classified.findings, nonIssues),
  );
}

export async function priorFindingsSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  // BOOP-318: deprioritize finding types this tenant has repeatedly
  // left unaddressed. The signal is per tenant and fail-soft; a hard
  // category stays at full severity regardless. Runs on every review,
  // including the first, because the habit spans PRs.
  //
  // The classification half of this stage moved to the
  // prior-adjudications sub-stage (BOOP-68), which runs before
  // dispatch so the experts read the prior adjudications. This stage
  // stays after the kill filter because the signal caps the kept
  // findings.
  const addressedSignal = await fetchAddressedSignal(ctx, deps);
  if (addressedSignal.length > 0) {
    state.addressedSignal = addressedSignal;
    const changed = applyIgnoredSignal(state.findings ?? [], addressedSignal);
    deps.log("prior-findings", "applied addressed-detection signal", {
      suppressedLenses: addressedSignal.map((s) => s.lens),
      deprioritized: changed,
    });
  }
}


// verdictSignature fingerprints one challenge pass as the
// ordered set of (finding id, verdict, applied severity) —
// the state the pass leaves behind, not the raw verdict
// array. BOOP-70: a pass whose signature equals the previous
// pass's changed nothing (the seeded canon#5 shape — the same
// finding revised to the same severity every pass), so the
// loop stops instead of funding another identical pass.
//   confirmed → the finding's (post-pass) severity,
//   revised   → the validator's new severity,
//   rejected  → no severity (the finding left the posted list).
function verdictSignature(findings: Finding[], verdicts: FindingVerdict[]): string {
  const byId = new Map<string, FindingVerdict>();
  for (const v of verdicts || []) {
    if (v?.id) byId.set(v.id, v);
  }
  return (findings || [])
    .map((f) => {
      if (!f?.id) return "(no id)";
      const v = byId.get(f.id);
      if (!v) return `${f.id}:none`;
      if (v.verdict === "rejected") return `${f.id}:rejected`;
      if (v.verdict === "revised") return `${f.id}:revised:${v.severity ?? ""}`;
      return `${f.id}:confirmed:${f.severity ?? ""}`;
    })
    .join("|");
}

// mergeRePassResult folds a refine re-pass's runExperts result
// back into state. Returns true when fresh work merged, false
// when the re-pass produced nothing new (every affected expert
// was snapshot-skipped) — the caller ends the loop instead of
// funding another validator pass (BOOP-70).
//
// BOOP-69: the re-pass result from the real runExperts carries
// the WHOLE dispatch snapshot (findings + telemetry for every
// expert that ever completed), not just the re-dispatched
// experts' work. Merging that wholesale re-admits findings the
// kill filter already rejected (a pathless id re-entered
// findings.json's `posted` in the canon#5 run) and re-appends
// telemetry rows for experts the re-pass never ran (5 rows for
// 3 experts). So the merge:
//   1. takes only the FRESH runs' slice (freshRuns /
//      freshFindings / freshTelemetry from runExperts; legacy
//      override shapes without the field keep the old
//      "everything the re-pass returned" behaviour),
//   2. re-gates every finding entering via the merge through
//      the kill filter — a finding the gate rejected stays
//      rejected, and an id already in rejectedFindings may
//      never move back into findings,
//   3. dedupes lensTelemetry by lens, first occurrence wins
//      (defense in depth on top of the slice).
type RePassResult =
  | {
      findings?: State["findings"];
      lensTelemetry?: State["lensTelemetry"];
      failed?: Array<{ name: string; err: unknown }>;
      freshRuns?: string[];
      freshFindings?: State["findings"];
      freshTelemetry?: State["lensTelemetry"];
    }
  | State["findings"]
  | undefined;

function rePassFindings(reRun: RePassResult): Finding[] {
  if (Array.isArray(reRun)) return reRun;
  const obj = reRun || undefined;
  if (Array.isArray(obj?.freshRuns)) return obj?.freshFindings || [];
  return obj?.findings || [];
}

function rePassTelemetryRows(reRun: RePassResult): LensTelemetry[] {
  if (Array.isArray(reRun)) return [];
  const obj = reRun || undefined;
  if (Array.isArray(obj?.freshRuns)) return obj?.freshTelemetry || [];
  return obj?.lensTelemetry || [];
}

function mergeRePassResult(
  deps: Deps,
  state: State,
  affected: string[],
  reRun: RePassResult,
  logEvent: string,
): boolean {
  const affectedSet = new Set(affected);
  const legacy = Array.isArray(reRun);
  const obj = legacy ? undefined : (reRun || undefined);
  // Fresh-run accounting. Overrides that predate the
  // freshRuns field get the legacy treatment: everything the
  // override returned is treated as the re-pass's work.
  const hasFreshInfo = Array.isArray(obj?.freshRuns);
  const freshRuns = hasFreshInfo
    ? (obj?.freshRuns || []).filter((n) => affectedSet.has(n))
    : [...affected];
  // BOOP-167: the re-pass's failures are state, not just a field on the
  // result. A re-pass that dispatched experts and lost every one of
  // them used to leave state.failedExperts untouched, so the narrate
  // placeholder could still post the clean approval. Recorded before the
  // no-fresh-work return below: an all-failed re-pass has no fresh runs
  // and is exactly the case this must catch. Deduped by name so a
  // failure the first dispatch already recorded is not doubled; the
  // latest error wins. A legacy bare-array result carries no failures.
  const rePassFailed = legacy ? [] : obj?.failed || [];
  if (rePassFailed.length > 0) {
    const byName = new Map(
      (state.failedExperts || []).map((f) => [f.name, f] as const),
    );
    for (const f of rePassFailed) {
      if (!f || !f.name) continue;
      byName.set(f.name, { name: f.name, err: f.err });
    }
    state.failedExperts = [...byName.values()];
    deps.log(TAG_META_REVIEW, "re-pass failures recorded", {
      names: rePassFailed.map((f) => f.name),
      failedExperts: state.failedExperts.length,
    });
  }
  if (hasFreshInfo && freshRuns.length === 0) {
    deps.log(TAG_META_REVIEW, "re-pass skipped (no fresh work)", {
      affected,
    });
    return false;
  }
  const freshSet = new Set(freshRuns);
  const newFindings = rePassFindings(reRun);
  const newLensRows = rePassTelemetryRows(reRun);
  // BOOP-69 re-gate: same mechanical gate the kill filter
  // sub-stage applies. Rejected fresh findings join the ledger
  // (id-deduped) instead of the posted list, and an id the
  // ledger already holds may never come back.
  const rejectedIds = new Set(
    (state.rejectedFindings || []).map((f) => f?.id).filter(Boolean),
  );
  const candidates = newFindings.filter((f) => f && f.id && !rejectedIds.has(f.id));
  const gate = killFilter(candidates);
  if (gate.rejected.length > 0) {
    const fresh = gate.rejected.filter((f) => !rejectedIds.has(f?.id));
    if (fresh.length > 0) {
      // BOOP-96: a re-gated finding is the SAME kill filter, not a new
      // one, so the stage keeps the kill_filter tag — but `rejected_reason`
      // records that this death happened at the meta-review re-pass, which
      // is what BOOP-69 fixed (the merge was re-admitting a rejected
      // finding). The store's prefix map maps "meta-review re-gate" to
      // repag.re_gate.
      state.rejectedFindings = [
        ...(state.rejectedFindings || []),
        ...fresh.map((f) => ({
          ...f,
          rejected_reason: `meta-review re-gate: ${f.rejected_reason || "rejected"}`,
          reject_stage: "repag.re_gate" as const,
        })),
      ];
    }
    deps.log(TAG_META_REVIEW, "re-pass merge re-gated findings", {
      rejected: gate.rejected.length,
      ids: gate.rejected.map((f) => f.id),
    });
  }
  state.findings = mergeByExpert(
    state.findings || [],
    gate.findings,
    freshSet,
  );
  // Telemetry: only the fresh experts' rows are replaced — a
  // snapshot-skipped expert's row stays exactly as the first
  // dispatch recorded it. Then dedupe by lens (first wins) so
  // any future duplicate degrades to one row, never N.
  const keptLens = (state.lensTelemetry || []).filter(
    (l) => !freshSet.has(l.lens),
  );
  const seenLenses = new Set<string>();
  state.lensTelemetry = [...keptLens, ...newLensRows].filter((l) => {
    if (!l || !l.lens) return true;
    if (seenLenses.has(l.lens)) return false;
    seenLenses.add(l.lens);
    return true;
  });
  deps.log(TAG_META_REVIEW, logEvent, {
    affected: freshRuns,
    total: state.findings.length,
    lensRows: state.lensTelemetry.length,
  });
  return true;
}

type ChallengePass = {
  rejected: number;
  revised: number;
  approved: boolean;
  signature: string;
  affected: string[];
};

function affectedExperts(result: ReturnType<typeof applyVerdicts>): string[] {
  // Refine: one bounded re-pass of the experts whose findings the
  // validator rejected or revised, then the next challenge pass
  // judges the merged set.
  const names = [
    ...result.rejected.map((f) => f.expert),
    ...(result.revised > 0
      ? (result.kept || [])
          .filter((f) => (f.body || "").includes("severity revised by challenge pass"))
          .map((f) => f.expert)
      : []),
  ].filter(Boolean);
  return [...new Set(names)].filter((name) =>
    Object.prototype.hasOwnProperty.call(EXPERT_POOL, name),
  );
}

function recordChallengeRejections(state: State, rejected: Finding[]): void {
  if (rejected.length === 0) return;
  // De-dupe by id: a refine re-pass can re-produce a finding id the
  // earlier pass already rejected; the audit trail keeps one rejected
  // entry per id.
  const priorIds = new Set(
    (state.rejectedFindings || []).map((f) => f?.id).filter(Boolean),
  );
  const fresh = rejected.filter((f) => !priorIds.has(f?.id));
  if (fresh.length > 0) {
    state.rejectedFindings = [...(state.rejectedFindings || []), ...fresh];
  }
}

async function applyChallengePass(
  pass: number,
  ctx: Ctx,
  state: State,
  deps: Deps,
  validateFn: NonNullable<Overrides["validateFindings"]>,
  findings: Finding[],
): Promise<ChallengePass> {
  // BOOP-360 (ADR-RETRO-C-04): verified non-issues are not defect
  // claims, so the challenge pass — which judges whether a
  // finding's claim holds — has nothing to judge on them. The
  // validator never sees them: they bypass the verdict loop and
  // rejoin the kept set in front, so a validator rejection or
  // revision can never erase a verification receipt. The tiered
  // findings' relative order is untouched, which is the only order
  // the reconciler's positional id contract reads.
  const nonIssues = findings.filter((f) => f?.kind === "non-issue");
  const challengable = findings.filter((f) => f?.kind !== "non-issue");
  // BOOP-65: the validator's SDK call streams to
  // streams/<runId>/validator/.
  const verdicts = await validateFn(challengable, ctx, withStreamSink(deps, "validator"));
  const result = applyVerdicts(challengable, verdicts);
  state.findings = [...nonIssues, ...result.kept];
  recordChallengeRejections(state, result.rejected);
  deps.log(TAG_META_REVIEW, "challenge pass applied", {
    pass,
    confirmed: result.kept.length,
    rejected: result.rejected.length,
    revised: result.revised,
    // Rode through unjudged (BOOP-360): not defect claims, so the
    // challenge pass has nothing to say about them.
    non_issues: nonIssues.length,
  });
  if (result.rejected.length === 0 && result.revised === 0) {
    // Nothing changed — the findings stood up to the
    // challenge. Approve and exit.
    deps.log(TAG_META_REVIEW, "findings approved by challenge pass", { pass });
    return {
      rejected: 0,
      revised: 0,
      approved: true,
      signature: "",
      affected: [],
    };
  }
  // BOOP-70 verdict signature: fingerprint the pass as the
  // ordered (finding id, verdict, applied severity) set.
  // A signature identical to the previous pass's means the
  // validator is repeating itself (the seeded canon#5 case:
  // the same finding revised the same way every pass) — the
  // annotations are replaced, not appended, so nothing in
  // state moved and another pass would only burn a call.
  return {
    rejected: result.rejected.length,
    revised: result.revised,
    approved: false,
    signature: verdictSignature(challengable, verdicts),
    affected: affectedExperts(result),
  };
}

async function runRefinePass(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  affected: string[],
  reDispatchedAll: Set<string>,
): Promise<boolean> {
  const reRun = (await (overrides.runExperts || runExperts)(
    affected,
    ctxWithAdjudications(ctx, state),
    deps,
    {
      classification: state.classification,
      ranked: state.classification?.ranked,
    },
  )) as RePassResult;
  for (const name of affected) reDispatchedAll.add(name);
  return mergeRePassResult(deps, state, affected, reRun, "refine re-pass merged");
}

async function runLegacyMetaReview(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  metaReviewFn: NonNullable<Overrides["metaReview"]>,
  reDispatchedAll: Set<string>,
): Promise<void> {
  // Validator disabled (BOOP_VALIDATE_ENABLED=0): the
  // pre-loop behaviour — one optional meta-review
  // re-pass, no challenge. Bounded to the pass budget
  // for symmetry; in practice it fires once.
  const findings = state.findings || [];
  const review = await metaReviewFn(
    findings,
    state.classification || { type: "unknown", confidence: "low" },
    ctx,
    deps,
  );
  const reDispatch = Array.isArray(review.reDispatch) ? review.reDispatch : [];
  if (reDispatch.length === 0) {
    deps.log(TAG_META_REVIEW, "no re-pass requested", {
      findings: findings.length,
    });
    return;
  }
  deps.log(TAG_META_REVIEW, "re-dispatching experts", { reDispatch });
  const run = overrides.runExperts || runExperts;
  const reRun = (await run(reDispatch, ctxWithAdjudications(ctx, state), deps, {
    classification: state.classification,
    ranked: state.classification?.ranked,
  })) as RePassResult;
  for (const name of reDispatch) reDispatchedAll.add(name);
  mergeRePassResult(deps, state, reDispatch, reRun, "re-pass merged");
}

// BOOP-70 verdict signature: fingerprint the pass as the
// ordered (finding id, verdict, applied severity) set.
// A signature identical to the previous pass's means the
// validator is repeating itself (the seeded canon#5 case:
// the same finding revised the same way every pass) — the
// annotations are replaced, not appended, so nothing in
// state moved and another pass would only burn a call.
function isRepeatSignature(
  deps: Deps,
  pass: number,
  prev: string | null,
  signature: string,
): boolean {
  if (prev === null || signature !== prev) return false;
  deps.log(TAG_META_REVIEW, "challenge pass repeated (no progress); stopping loop", {
    pass,
  });
  return true;
}

export async function metaReviewSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const metaReviewFn = overrides.metaReview || defaultMetaReview;
  const validateFn = overrides.validateFindings || defaultValidateFindings;
  const passes = Math.max(1, ctx.metaReviewPasses ?? 2);
  const validateOn = ctx.validateEnabled !== false && !overrides.metaReview;
  const reDispatchedAll = new Set<string>();
  let totalRejected = 0;
  let totalRevised = 0;

  // Challenge → refine loop. Each pass:
  //   1. challenge: the validator issues per-finding verdicts
  //      (confirmed / rejected / revised). Fail-forward: any
  //      validator failure confirms everything and the loop
  //      exits on the next "nothing changed" check.
  //   2. apply: rejected findings move to state.rejectedFindings
  //      (never reach the narrator); revised severities fold in.
  //   3. refine: when pass 1 of N rejected or revised findings,
  //      the affected experts get one bounded re-pass (the
  //      pre-loop meta-review contract) and their findings
  //      merge in before the next challenge.
  // BOOP-70: a pass that produces no state change ends the
  // loop — a verdict signature identical to the previous
  // pass's (repeat revision), or a refine re-pass whose every
  // affected expert was snapshot-skipped (zero fresh work)
  // must not fund another validator pass.
  // After the pass budget is spent the loop exits with
  // whatever survived — the run always posts a review.
  let prevSignature: string | null = null;
  for (let pass = 1; pass <= passes; pass++) {
    const findings = state.findings || [];
    // Validator on + no findings → nothing to challenge. The
    // validator-off path keeps the pre-loop contract (the
    // meta-review override runs even on an empty list) so the
    // QUB-96 override hooks stay honoured.
    if (validateOn && findings.length === 0) break;
    if (!validateOn) {
      await runLegacyMetaReview(ctx, deps, overrides, state, metaReviewFn, reDispatchedAll);
      break;
    }
    const challenge = await applyChallengePass(pass, ctx, state, deps, validateFn, findings);
    totalRejected += challenge.rejected;
    totalRevised += challenge.revised;
    if (challenge.approved || isRepeatSignature(deps, pass, prevSignature, challenge.signature)) break;
    prevSignature = challenge.signature;
    if (pass === passes || challenge.affected.length === 0) break;
    if (!(await runRefinePass(ctx, deps, overrides, state, challenge.affected, reDispatchedAll))) {
      break;
    }
  }
  state.metaReviewSummary = {
    passes,
    reDispatched: [...reDispatchedAll],
    rejected: totalRejected,
    revised: totalRevised,
  };
  deps.log(TAG_META_REVIEW, "loop finished", {
    passes,
    reDispatched: reDispatchedAll.size,
    rejected: totalRejected,
    revised: totalRevised,
    total: (state.findings || []).length,
  });
}


// BOOP-317: the second opinion. Fail-open by contract — the pass
// itself returns "keep everything" on any failure, and this stage
// never throws. Its drops join the same rejected ledger the validator
// writes, with their own stage so a retrospective can tell the two
// opinions apart.
export async function adversarySubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const findings = state.findings || [];
  const env = deps.env ?? {};
  if (findings.length === 0) {
    state.adversarySummary = {
      ran: false,
      aiGenerated: false,
      dropThreshold: adversaryThreshold(env),
      dropped: 0,
      downgraded: 0,
    };
    return;
  }
  // A test override replaces the pass wholesale, mirroring the
  // validateFindings seam.
  const runAdversary = overrides.adversaryPass || defaultAdversaryPass;
  if (!overrides.adversaryPass && !adversaryEnabled(env)) {
    deps.log("adversary", "disabled; findings unchanged", { findings: findings.length });
    state.adversarySummary = {
      ran: false,
      aiGenerated: false,
      dropThreshold: adversaryThreshold(env),
      dropped: 0,
      downgraded: 0,
    };
    return;
  }
  // BOOP-360 (ADR-RETRO-C-04): verified non-issues are not defect
  // claims, so the second opinion — which drops or downgrades findings
  // it judges weak — never judges one. The pass runs on the tiered
  // findings only; the non-issues rejoin the kept set below.
  const nonIssues = findings.filter((f) => f?.kind === "non-issue");
  const challengable = findings.filter((f) => f?.kind !== "non-issue");
  const result = await runAdversary(challengable, ctx, deps);
  const applied = applyAdversary(challengable, result);
  // BOOP-360 (ADR-RETRO-C-04): verified non-issues bypass the pass —
  // a second opinion on defect claims has nothing to challenge in a
  // verification receipt, so a drop or downgrade can never erase one.
  // They rejoin the kept set in front; the tiered findings' relative
  // order is untouched.
  state.findings = [...nonIssues, ...applied.kept];
  let added = 0;
  if (applied.rejected.length > 0) {
    const priorIds = new Set(
      (state.rejectedFindings || []).map((f) => f?.id).filter(Boolean),
    );
    const fresh = applied.rejected.filter((f) => !priorIds.has(f?.id));
    added = fresh.length;
    if (fresh.length > 0) {
      state.rejectedFindings = [...(state.rejectedFindings || []), ...fresh];
    }
  }
  state.adversarySummary = {
    ran: result.ran,
    aiGenerated: result.aiGenerated,
    dropThreshold: result.dropThreshold,
    // The count describes the ledger this stage actually changed. A
    // drop whose id was already rejected adds no row, and reporting it
    // as a fresh drop would make the summary disagree with the ledger.
    dropped: added,
    downgraded: applied.downgraded,
  };
  deps.log("adversary", result.ran ? "pass applied" : "pass unavailable; findings unchanged", {
    // Same counts the summary records, and a label that says the total
    // is post-fold. Two different `dropped` numbers in one stage made a
    // log unable to reconcile with adversarySummary.
    dropped: added,
    downgraded: applied.downgraded,
    aiGenerated: result.aiGenerated,
    remaining: state.findings.length,
  });
}

// BOOP-380: the adversary pass's additive half. The challenge pass above
// can only keep, drop, or downgrade; this stage may ADD a finding — a
// hidden trap the first pass missed. Fail-open by contract: the pass
// returns nothing on any failure and this stage never throws. The
// candidates re-enter the pipeline here, so the mechanical kill filter
// re-gates them (the BOOP-69 re-gate shape) and their deaths join the
// same rejected ledger with the same kill_filter stage tags; the reason
// records where the death happened (BOOP-96).
export async function adversaryTrapsSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const findings = state.findings || [];
  const env = deps.env ?? {};
  const record = (
    ran: boolean,
    generated: number,
    suppressed: number,
    rejected: number,
    reason?: string,
  ) => {
    state.adversaryTrapSummary = {
      ran,
      generated,
      suppressed,
      rejected,
      ...(reason ? { reason } : {}),
    };
  };
  // A test override replaces the pass wholesale, mirroring the
  // adversaryPass seam. Without one, the pass shares the adversary
  // pass's switches. This check sits before the budget gate so the
  // switch — not a spent budget — is the reason nothing ran when
  // both could apply. The switch-off skip logs "disabled" but
  // records no summary reason: only the budget skip does, because
  // a switch is standing config, not a budget-pressure skip.
  if (!overrides.adversaryTrapPass && !adversaryEnabled(env)) {
    deps.log(TAG_ADVERSARY_TRAPS, "disabled; nothing generated", { findings: findings.length });
    record(false, 0, 0, 0);
    return;
  }
  // BOOP-455: the budget gate. The trap pass is one bounded LLM
  // call whose result is additive polish on the finding list; a
  // re-review that spent its wall clock adjudicating prior findings
  // must spend what is left on narrate + the summary POST, not on
  // the last polish stage. The gate compares the remaining budget
  // against the pass's own worst case — runTrapsPass hard-sets a
  // 120s call timeout, so a stage that starts with, say, 45s left
  // would spend the whole remaining budget on one call and burn
  // into the reserve that narrate + the summary POST still need.
  // Skipping is deliberate and recorded (the reason lands on the
  // summary) — it is the same contract as the flag-off skip above,
  // not a failure.
  if (state.runBudget && remainingBudgetMs(state.runBudget) < TRAPS_TIMEOUT_MS) {
    deps.log(TAG_ADVERSARY_TRAPS, "skipped: review time budget low", {
      findings: findings.length,
    });
    record(false, 0, 0, 0, "skipped: review time budget low (BOOP-455)");
    return;
  }
  let result: AdversaryTrapResult;
  try {
    result = overrides.adversaryTrapPass
      ? await overrides.adversaryTrapPass(findings, ctx, deps)
      : await runTrapsPass(findings, ctx, deps);
  } catch (err) {
    // Fail-open: the pass is an enhancement, never a gate.
    deps.errlog(TAG_ADVERSARY_TRAPS, "trap pass failed; nothing generated (fail-open)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    record(false, 0, 0, 0);
    return;
  }
  // PR #738 review O1: the TRAP-N ids are minted per parse, so a
  // restored-state rerun of this stage can re-mint an id the ledger
  // already holds. The filter below is what keeps a re-gated death
  // dead, but the drop was silent — a fresh trap vanished with no log
  // and no count. The collision is logged so the counts stay honest.
  const rejectedIds = new Set(
    (state.rejectedFindings || []).map((f) => f?.id).filter(Boolean),
  );
  const collided = (result.traps || []).filter(
    (f) => f && f.id && rejectedIds.has(f.id),
  );
  if (collided.length > 0) {
    deps.log(
      TAG_ADVERSARY_TRAPS,
      "trap ids already in the rejected ledger; dropped without re-entering",
      { ids: collided.map((f) => f.id) },
    );
  }
  const candidates = (result.traps || []).filter(
    (f) => f && f.id && !rejectedIds.has(f.id),
  );
  const gate = killFilter(candidates);
  const fresh = gate.rejected.filter((f) => !rejectedIds.has(f?.id));
  if (fresh.length > 0) {
    state.rejectedFindings = [
      ...(state.rejectedFindings || []),
      ...fresh.map((f) => ({
        ...f,
        rejected_reason: `adversary-trap re-gate: ${f.rejected_reason || "rejected"}`,
      })),
    ];
  }
  if (gate.findings.length > 0) {
    state.findings = [...findings, ...gate.findings];
  }
  record(result.ran, gate.findings.length, result.suppressed ?? 0, fresh.length);
  deps.log(
    TAG_ADVERSARY_TRAPS,
    result.ran ? "trap pass applied" : "trap pass unavailable; nothing generated",
    {
      // Same counts the summary records, mirroring the adversary stage's
      // log/summary contract: `rejected` is the ledger rows this stage
      // actually added, not every candidate the gate killed.
      generated: gate.findings.length,
      suppressed: result.suppressed ?? 0,
      rejected: fresh.length,
      remaining: (state.findings || []).length,
    },
  );
}
