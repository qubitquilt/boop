import path from "node:path";
import { checkpointEnabled, evaluateCheckpoint } from "./checkpoint.ts";
import { gatherPrContext } from "./context_gathering.ts";
import { reviewDelta } from "./git.ts";
import { runObligationsPass } from "./obligations.ts";
import {
  resolveDiffScope,
  scopeDepsFrom,
  scopeForRun,
} from "./diff_scope.ts";
import { collectDiffShape } from "./run-stats.ts";
import { recordFreeze } from "./freeze.ts";
import { bindAttemptInput, refuseUnboundAttempt } from "./attempt.ts";
import { runSelection } from "./selection_collect.ts";
import { renderSelectionBlock } from "./selection.ts";
import { createReadCoverage } from "./reading_coverage.ts";
import {
  ciArtifactUntrustedText,
  loadCiArtifact,
  renderCiArtifactBlock,
  resolveCiArtifactPath,
} from "./ci_artifact.ts";
import {
  loadRepoContext,
  repoContextUntrustedText,
  renderRepoContextBlock,
} from "./repo_context.ts";
import {
  RULES_DIR,
  loadRuleCatalog,
  resolveRules,
} from "./rules/rules.ts";
import {
  generateNarrative,
  narrativeUntrustedText,
  readNarrative,
  renderNarrativeBlock,
  usableClassification,
  writeNarrative,
} from "./pr_narrative.ts";
import { fetchPriorSummary } from "./dashboard.ts";
import {
  generateWalkthrough as defaultGenerateWalkthrough,
  startsWithPlaceholderSentinel,
} from "./walkthrough.ts";
import { AFFECTED_FILES_CAP, tokenadeAffectedTests } from "./tokenade_affected_tests.ts";
import { buildTokenadeBriefing } from "./tokenade_briefing.ts";
import { collectCoChange, renderCoChangeBlock } from "./cochange.ts";
import {
  LEARNINGS_MAX_LINES,
  buildLearningsBlock,
  fetchRepoLearnings,
  seedLearningsFile,
  truncateAtLineBoundary,
} from "./learnings.ts";
import { untrustedDelimiters } from "./prompt_parts.ts";
import { withStreamSink } from "./streams.ts";
import { changedDiffRegions } from "./git.ts";
import {
  runContractSurvey as defaultRunContractSurvey,
} from "./contract_survey.ts";
import {
  alwaysOnAssignment,
  runBundleAssignment as defaultRunBundleAssignment,
  type AssignmentResult,
} from "./bundle_assignment.ts";
import { eligibleBundleCount } from "./experts/registry.ts";
import {
  hasResolvedStackPlan,
  renderStackPlanBlock,
  stackPlanUntrustedText,
} from "./stack_plan.ts";
import {
  hasActiveStackSeams,
  renderStackSeamsBlock,
  resolveStackSeams,
  stackSeamsUntrustedText,
} from "./stack_seams.ts";
import {
  FLAG_CODE_GRAPH,
  FLAG_LANGUAGE_RULES,
  FLAG_LEARNINGS,
  FLAG_OBLIGATIONS,
  isEnabled,
} from "./flags.ts";
import type {
  Ctx,
  Deps,
  GateResult,
  Overrides,
  PlanResult,
  State,
} from "../types.ts";
import { partitionRanges, resolveCeiling } from "./range_partition.ts";
import type { ChangedLineRange } from "./git.ts";

const TAG_CI_ARTIFACT = "ci-artifact";
const TAG_PR_NARRATIVE = "pr-narrative";
const TAG_CODE_GRAPH = "code-graph";

// --- sub-stage gate + function -----------------------------------------

// BOOP-297: selectGate is unconditional. Selection is an optimization,
// not a correctness gate — "nothing selected" and "collector failed"
// are both normal outcomes that must leave the run intact. Routing
// either through a gate failure would mark the whole run parseFailed.

// BOOP-301: set the one field every range consumer reads. This stage
// never throws: a gate failure widens the review, it does not fail the
// run. A caller-pinned diffRange wins outright — the gate decides
// between previousHead and base, not against an explicit pin.
export async function checkpointSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  _state: State,
): Promise<void> {
  if (!checkpointEnabled(deps.env ?? {})) {
    ctx.checkpointAllowsNarrowing = false;
    deps.log("checkpoint", "disabled by BOOP_CHECKPOINT_ENABLED; full range");
    return;
  }
  if (ctx.reviewNumber <= 1 || !ctx.previousHeadSha) {
    deps.log("checkpoint", "first review or no previous head; full range", {
      reviewNumber: ctx.reviewNumber,
    });
    return;
  }
  if (typeof ctx.diffRange === "string" && ctx.diffRange) {
    deps.log("checkpoint", "caller-pinned diff range wins; gate skipped", {
      diffRange: ctx.diffRange,
    });
    return;
  }
  const decision = await evaluateCheckpoint(ctx, deps);
  ctx.checkpointAllowsNarrowing = decision.narrow;
  deps.log("checkpoint", decision.narrow ? "narrowing to the delta" : "reviewing full", {
    reason: decision.reason,
    previousHead: ctx.previousHeadSha,
    head: ctx.prHeadSha,
  });
  // BOOP-302: when the gate permits narrowing, the authoritative delta
  // is the range-diff over synthetic squash commits, not a raw
  // `previous...head`. Base-branch commits that landed between the
  // reviews are not part of either synthetic patch, so they cannot leak
  // into the review. A failure here degrades to the raw range (the
  // checkpoint already decided that range is safe); it never widens or
  // fails the run.
  if (decision.narrow) {
    const delta = await reviewDelta(ctx, deps.execFile, deps.log);
    ctx.reviewDeltaStatus = delta.status;
    ctx.reviewDeltaText = delta.text;
    deps.log("checkpoint", `range-diff ${delta.status}`, {
      chars: delta.text.length,
      ...(delta.reason ? { reason: delta.reason } : {}),
    });
  }
}

export async function contextGatheringSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const gathered = await gatherPrContext(ctx, deps, state);
  state.prContext = gathered;
  deps.log("context-gathering", "PR context gathered", {
    comments: gathered.comments.length,
    linked_issue_status: gathered.linkedIssueStatus,
    ...(gathered.linkedIssue
      ? {
          linked_issue: `${gathered.linkedIssue.owner}/${gathered.linkedIssue.repo}#${gathered.linkedIssue.number}`,
          linked_issue_digest: gathered.linkedIssueDigest,
          linked_issue_bytes: gathered.linkedIssueBytes,
        }
      : {}),
  });
}

// BOOP-358: scopeGate is unconditional. The scope is not an optional
// stage: it is the run's premise. A scope that cannot be established
// refuses the run (a non-retryable throw), so there is no "off"
// position for the gate to express.

/**
 * scopeSubStage resolves the run's review scope: the diff range and
 * the authoritative changed-file set.
 *
 * It runs after the checkpoint gate, because the gate decides whether
 * a re-review narrows to the delta, and the scope must honour that
 * decision. It runs before the select stage, because the selection is
 * made ABOUT the scope.
 *
 * A scope that cannot be established throws. The throw carries
 * `nonRetryable`, so the orchestrator stops the run at the first
 * attempt: an unscopable base is a wrong clone, not a flaky git call,
 * and retrying it would ship a review of the wrong file set.
 */
export async function scopeSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const scopeDeps = scopeDepsFrom(deps, ctx);
  // The handshake stage's client is the one that knows this tenant.
  // The slot is the fallback for a caller that set the client without
  // going through the handshake.
  scopeDeps.octokit = state.octokit ?? scopeDeps.octokit;
  const scope = await resolveDiffScope(ctx, scopeDeps);
  ctx.scope = scope;
  deps.log("scope", "the review scope is resolved", {
    range: scope.range,
    files: scope.changedFiles.length,
    crossChecked: scope.crossChecked,
    ...(scope.stack
      ? {
          stackVerified: true,
          stackMembers: scope.stack.members.map((m) => m.prNumber),
          stackBaseCommit: scope.stack.baseCommit.slice(0, 12),
        }
      : scope.stackUnverifiedReason
        ? {
            stackVerified: false,
            stackUnverifiedReason: scope.stackUnverifiedReason,
          }
        : {}),
  });
  // BOOP-358: the diff shape the fetch stage measured describes the
  // PR's full range, which is not the range the review read when the
  // checkpoint gate narrowed a re-review to the delta. The shape is
  // measured again over the scope's range so the chunk budget and the
  // run-stats artifact describe the diff the review actually covered.
  //
  // The model routing already ran on the full PR's size, and that is
  // deliberate (BOOP-309): the routing has to land before the
  // checkpoint gate, whose config fingerprint includes the model.
  const draft = state.runStatsDraft ?? {};
  if (draft.measuredRange !== scope.range) {
    const shape = await collectDiffShape(
      deps.execFile,
      scopeDeps.repoDir,
      scope.range,
      { log: deps.log, errlog: deps.errlog },
    );
    // One merge for both outcomes. `collectDiffShape` owns the rule:
    // a successful read reports its numbers — zeros included for an
    // empty delta — and a failed read leaves all of them (and
    // measuredRange) unset. Spreading an empty shape therefore keeps
    // the previous numbers and the range they describe. This stage
    // adds no policy of its own.
    state.runStatsDraft = { ...draft, ...shape };
  }

  // #1363: compute stacked-PR seams in fork-point coordinates as a
  // separate output of the existing `scope` sub-stage (no new stage,
  // per workflow-contract C1). Leaves scope.range, scope.changedFiles,
  // and scope.crossChecked untouched. Fail-open: never throws.
  if (hasActiveStackSeams(ctx)) {
    const seams = await resolveStackSeams(ctx, scopeDeps);
    state.stackSeams = seams;
    ctx.stackSeams = seams;
    deps.log("scope", "stack seams computed", {
      status: seams.status,
      ...(seams.status === "ok"
        ? {
            regions: seams.regions.length,
            total: seams.total,
            truncated: seams.truncated,
          }
        : seams.status === "skew"
          ? {
              skewedAncestors: seams.skewedAncestors.map((a) => a.prNumber),
              regions: seams.regions.length,
              total: seams.total,
              truncated: seams.truncated,
            }
          : { reason: seams.reason }),
    });
  }

  // #1003: the freeze boundary. The scope is now resolved, so every
  // frozen input and the resolved configuration can be captured,
  // content-addressed, and read back before `select` and the first model
  // call. Recording never throws; a failure is an explicit `missing`
  // status on the run's freeze record.
  const freeze = await recordFreeze(ctx, deps, state);
  // #1005: bind the input digest to the immutable attempt. This is the
  // last digest that can only be known after the scope resolves. A
  // mismatch is terminal and the walk stops after this stage. The digest
  // is kept on state before artifact recording, so a missing or failed
  // freeze record does not leave an acquired attempt unbound.
  const inputDigest = state.freezeAttempt?.input ?? freeze?.attempt?.input;
  if (inputDigest) {
    const ok = await bindAttemptInput(ctx, deps, state, inputDigest);
    if (!ok) return;
  } else if (state.reviewAttempt) {
    refuseUnboundAttempt(
      state,
      deps,
      "review attempt input digest could not be established; refusing to continue",
    );
  }
}


/**
 * repoDirFor is the one repoDir lookup for the sub-stages.
 *
 * Precedence, documented once because four stages used to carry four
 * hand-rolled copies of this chain that could (and did) drift:
 *
 *   1. `deps.paths.repoDir` — the wiring the orchestrator built for
 *      the stage; production derives it from `ctx.repoDir`
 *      (apps/runner/src/index.ts, BOOP-396).
 *   2. `ctx.paths.repoDir` — the pre-BOOP-396 context shape. Dead in
 *      production (loadConfig no longer builds `ctx.paths`); kept so
 *      run state or a hand-built context from before the change
 *      still resolves.
 *   3. `ctx.repoDir` — what production `loadConfig` sets, the last
 *      resort for hand-built contexts.
 *
 * What a stage does when this returns undefined is the stage's own
 * policy: some degrade with a reason, some skip visibly, one used to
 * skip silently (fixed 2026-10-23 — the code-graph stage now logs
 * its skip like the no-index one does).
 */
export function repoDirFor(ctx: Ctx, deps: Deps): string | undefined {
  return deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
}

export async function selectSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    state.selectionDegradedReason = "no repo directory was available to diff";
    return;
  }
  // BOOP-358: the scope sub-stage resolved the range and the changed
  // file set. A pod that resumes past it resolves the scope here
  // instead, through the same memoized resolver, so the selection is
  // never made about a different scope than the rest of the run. The
  // scope sub-stage stays the only place that REFUSES: this one
  // degrades, because a selection that cannot be made is not a reason
  // to fail a run.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    state.selectionDegradedReason = "the review scope could not be resolved";
    return;
  }
  try {
    const result = await runSelection({
      execFile: deps.execFile,
      fs: deps.fs,
      repoDir,
      scope,
      env: deps.env,
      errlog: deps.errlog,
    });
    // An empty diff is a healthy outcome: the PR changes nothing, so
    // there is nothing to select.
    if (result.decisions.length === 0) {
      deps.log("select", "no changed files in range; selection skipped", {
        range: result.range,
      });
      return;
    }
    state.selection = result;
    // BOOP-308: start the per-run read tracker with the selected
    // set. The tools mark what they read; narrate reads the gaps.
    // A run with no selection is not nudged (there is no scope to
    // measure against), so the tracker is created only here.
    state.readCoverage = createReadCoverage();
    deps.readCoverage = state.readCoverage;
    ctx.reviewScopeBlock = renderSelectionBlock(result);
    const byReason: Record<string, number> = {};
    for (const d of result.excludedDecisions) {
      byReason[d.reason] = (byReason[d.reason] || 0) + 1;
    }
    deps.log("select", "deterministic file selection complete", {
      range: result.range,
      total: result.decisions.length,
      reviewed: result.reviewedPaths.length,
      excluded: result.excludedDecisions.length,
      byReason,
    });
  } catch (err) {
    // Fail-soft by contract: a selector bug or a corrupt review.yaml
    // must never erase a review. Without state.selection the whole
    // scope is in scope, and the summary carries the degraded note so
    // the author can tell.
    deps.errlog("select", "selection skipped (fail-soft)", {
      err: String(err instanceof Error ? err.message : err),
    });
    state.selectionDegradedReason = `selection failed: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
  }
}

export async function ciArtifactSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const configured = ctx.ciArtifactPath;
  if (!configured) return;
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir || !deps.fs) {
    state.ciArtifactUnavailableReason =
      "configured CI artifact could not be read: no repo directory or filesystem is available";
    deps.errlog(TAG_CI_ARTIFACT, "configured artifact skipped (no repo/fs)");
    return;
  }
  try {
    if (!configured.trim()) {
      state.ciArtifactUnavailableReason = "configured CI artifact path is blank";
      deps.errlog(TAG_CI_ARTIFACT, "configured artifact path is blank");
      return;
    }
    if (configured.includes("\0")) {
      state.ciArtifactUnavailableReason =
        "configured CI artifact path contains a NUL byte";
      deps.errlog(TAG_CI_ARTIFACT, "configured artifact path contains a NUL byte", {
        path: configured,
      });
      return;
    }
    if (!resolveCiArtifactPath(repoDir, configured)) {
      state.ciArtifactUnavailableReason =
        `configured CI artifact '${configured}' escapes the work tree`;
      deps.errlog(TAG_CI_ARTIFACT, "configured artifact escapes the work tree", {
        path: configured,
      });
      return;
    }
    state.ciArtifact = await loadCiArtifact(deps.fs, repoDir, configured);
    if (!state.ciArtifact) {
      state.ciArtifactUnavailableReason =
        `configured CI artifact '${configured}' is not readable or resolves outside the work tree`;
      deps.log(TAG_CI_ARTIFACT, "configured artifact not readable; skipping", {
        path: configured,
      });
      return;
    }
    deps.log(TAG_CI_ARTIFACT, "CI artifact injected as untrusted data", {
      path: state.ciArtifact.path,
      chars: state.ciArtifact.body.length,
      truncated: state.ciArtifact.truncated,
    });
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err).slice(0, 200);
    state.ciArtifactUnavailableReason =
      `configured CI artifact could not be read: ${message}`;
    deps.errlog(TAG_CI_ARTIFACT, "CI artifact skipped (fail-soft)", {
      err: message,
    });
  }
}

export async function repoContextSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir || !deps.fs || !deps.execFile) return;
  try {
    state.repoContext = await loadRepoContext(
      deps.fs,
      deps.execFile,
      repoDir,
      deps.log,
    );
  } catch (err) {
    // Fail-soft: repository context is an enhancement, never a gate.
    deps.errlog("repo-context", "repository context skipped (fail-soft)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
  }
}

// --- obligations sub-stage (BOOP-319) ------------------------------------

export async function obligationsSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_OBLIGATIONS)) {
    deps.log("obligations", "flag off; skipping");
    return;
  }
  try {
    const findings = await runObligationsPass(ctx, deps);
    if (findings.length === 0) {
      deps.log("obligations", "no violated obligation");
      return;
    }
    // The findings join the gathered ones, so they meet the same
    // gates every other finding meets: the kill filter, the
    // validator, the narrator.
    state.findings = [...(state.findings ?? []), ...findings];
    deps.log("obligations", "obligations checked", { findings: findings.length });
  } catch (err) {
    // Fail-open: the pass is an enhancement, never a gate.
    deps.errlog("obligations", "obligations pass skipped (fail-open)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
  }
}

// --- rules sub-stage (BOOP-305) ------------------------------------------

export async function rulesSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_LANGUAGE_RULES)) {
    deps.log("rules", "flag off; skipping");
    return;
  }
  const configSrc = deps.paths?.configSrc;
  if (!configSrc || !deps.fs) return;
  const rulesDir = path.join(configSrc, "skills", "boop", RULES_DIR);
  try {
    const catalog = await loadRuleCatalog(deps.fs, rulesDir, deps.log);
    if (catalog.files.length === 0) {
      deps.log("rules", "no rule files; the rule layer is inert");
      return;
    }
    state.ruleCatalog = catalog;
    // The scope is the selection's reviewed paths. Without a
    // selection there is no scope to resolve against — the selector
    // did not run, or the diff was empty — and the layer stays inert
    // rather than resolving against a guessed file list.
    const paths = state.selection?.reviewedPaths ?? [];
    const bindings = resolveRules(catalog, paths);
    if (bindings.length === 0) {
      deps.log("rules", "no selected file matched a rule", {
        rules: catalog.files.length,
        paths: paths.length,
      });
      return;
    }
    ctx.ruleBindings = bindings;
    deps.log("rules", "rule layer resolved", {
      rules: catalog.files.length,
      languages: bindings.map((b) => b.language),
    });
  } catch (err) {
    // Fail-soft: the rule layer sharpens a lens's prompt, it never
    // decides the review's outcome.
    deps.errlog("rules", "rule layer skipped (fail-soft)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
  }
}

// prNarrative, walkthrough, and classify all make model calls, so
// they gate on the key the handshake minted.
export async function apiKeyGate(state: State, _ctx: Ctx, deps: Deps): Promise<GateResult> {
  // A custom endpoint may legitimately have no key; the mounted
  // provider config is the signal that a provider was configured.
  const hasProfile = Boolean((deps.env?.BOOP_PROVIDER_CONFIG_PATH ?? "").trim());
  if (!state.providerApiKey && !hasProfile) {
    return { ok: false, reason: "no model provider api key" };
  }
  return { ok: true };
}

// prNarrativeSubStage implements the BOOP-PR-META grounding
// lifecycle:
//   - narrative exists AND authoredAgainstSha === head  → reuse
//     verbatim (zero LLM cost; classify later short-circuits off
//     the stored classification)
//   - narrative exists, head moved                      → amend
//   - no narrative                                      → author
// Failure (LLM error, no diff context) is non-fatal: the run
// proceeds exactly as it did before this stage existed. A corrupt
// narrative file is treated as absent (readNarrative returns
// null), which re-authors it.
function reuseNarrative(
  deps: Deps,
  state: State,
  narrative: NonNullable<State["prNarrative"]>,
  label: string,
): void {
  state.prNarrative = narrative;
  deps.log(TAG_PR_NARRATIVE, label, {
    authoredAgainstSha: narrative.authoredAgainstSha.slice(0, 12),
    chars: narrative.text.length,
    hasClassification: !!narrative.classification,
  });
}

async function amendPriorSummaryNarrative(
  ctx: Ctx,
  deps: Deps,
  state: State,
  priorNarrative: NonNullable<State["prNarrative"]>,
): Promise<void> {
  try {
    const result = await generateNarrative(ctx, deps, priorNarrative);
    if (!result) {
      deps.log(TAG_PR_NARRATIVE, "amend failed (no diff context or empty reply); proceeding without narrative");
      return;
    }
    if (result.mode === "amended" && priorNarrative.classification) {
      result.narrative.classification = priorNarrative.classification;
    }
    result.narrative.reviewId = ctx.reviewId ?? undefined;
    // No metaDir to write to — the summary artifact at
    // end-of-run is this run's persistence.
    state.prNarrative = result.narrative;
    deps.log(TAG_PR_NARRATIVE, `narrative ${result.mode} (prior summary)`, {
      authoredAgainstSha: result.narrative.authoredAgainstSha.slice(0, 12),
      chars: result.narrative.text.length,
    });
  } catch (err) {
    deps.log(TAG_PR_NARRATIVE, "amend threw; proceeding without narrative", {
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

async function loadProductionNarrative(ctx: Ctx, deps: Deps, state: State): Promise<void> {
  // BOOP-124: the production replacement for the local
  // prMetaDir loop. The PR's latest pr_summaries row is the
  // prior context: reuse its narrative verbatim when the head
  // SHA is unchanged, feed it to the amend path when the head
  // moved. The stored classification carries forward on
  // amend, same as the local flow. Nothing here is fatal — a
  // missing summary, an unreachable receiver, or a failed
  // amend all degrade to "proceed without narrative", which
  // is exactly what this stage did before this ticket in
  // production.
  const prior = await fetchPriorSummary(ctx, deps);
  if (!prior?.narrative) return;
  // BOOP-456: a prior classification that does not read as an
  // object (a double-encoded JSON string from a receiver that
  // predates the round-trip fix, or an object missing its
  // fields) is absent, not `{ type: undefined, ... }` garbage —
  // the run classifies fresh instead of routing off undefined.
  const carried = usableClassification(prior.classification);
  if (prior.classification && !carried) {
    deps.log(TAG_PR_NARRATIVE, "prior summary classification unreadable; the run classifies fresh");
  }
  const priorNarrative = {
    text: prior.narrative,
    authoredAgainstSha: prior.head_sha || "",
    classification: carried,
  };
  if (priorNarrative.authoredAgainstSha === ctx.prHeadSha) {
    reuseNarrative(deps, state, priorNarrative, "reused prior summary narrative (head unchanged)");
    return;
  }
  await amendPriorSummaryNarrative(ctx, deps, state, priorNarrative);
}

async function authorOrAmendLocalNarrative(
  ctx: Ctx,
  deps: Deps,
  state: State,
  metaDir: string,
  prior: State["prNarrative"] | null,
): Promise<void> {
  const mode = prior ? "amend" : "author";
  try {
    const result = await generateNarrative(ctx, deps, prior ?? null);
    if (!result) {
      deps.log(TAG_PR_NARRATIVE, `${mode} failed (no diff context or empty reply); proceeding without narrative`);
      return;
    }
    // Carry the stored classification forward on amend; it is
    // still the routing decision for the PR as a whole.
    if (result.mode === "amended" && prior?.classification) {
      result.narrative.classification = prior.classification;
    }
    result.narrative.reviewId = ctx.reviewId ?? undefined;
    await writeNarrative(metaDir, result.narrative);
    state.prNarrative = result.narrative;
    deps.log(TAG_PR_NARRATIVE, `narrative ${result.mode}`, {
      authoredAgainstSha: result.narrative.authoredAgainstSha.slice(0, 12),
      chars: result.narrative.text.length,
    });
  } catch (err) {
    deps.log(TAG_PR_NARRATIVE, `${mode} threw; proceeding without narrative`, {
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

export async function prNarrativeSubStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  const metaDir = ctx.prMetaDir;
  if (!metaDir) {
    await loadProductionNarrative(ctx, deps, state);
    return;
  }
  const prior = await readNarrative(metaDir);
  if (prior?.authoredAgainstSha === ctx.prHeadSha) {
    reuseNarrative(deps, state, prior, "reused narrative (head unchanged)");
    return;
  }
  await authorOrAmendLocalNarrative(ctx, deps, state, metaDir, prior);
}

/**
 * attachSharedUntrustedBlocks renders the walkthrough stage's three
 * untrusted blocks against ONE delimiter pair and attaches them to
 * `ctx`.
 *
 * BOOP-322: one marker pair for the whole prompt. The repository
 * context, the CI artifact, and the PR narrative travel in the same
 * prompt, so the pair is chosen against every repo-controlled string
 * they carry — a pair each block picked for itself would let one
 * block's body carry another block's marker, and the model would have
 * two open markers in one prompt to pair up. The render lives in one
 * helper so the next change here — a field rename in one of the three
 * sources, a fourth block joining the prompt — lands here, not in the
 * sub-stage's orchestration.
 *
 * The selection scans what the renderers EMIT, not the bodies alone
 * (PR #674 review, B1): the repo-context block prints each skill's
 * path outside the wrap, and the CI block prints the artifact's
 * configured path in its header. A marker inside either would put
 * bare marker text back into the prompt. Each renderer exports its
 * own inventory of the variable text it emits, so the next header
 * line added to one of them lands in the scan beside it, not here.
 */
function attachSharedUntrustedBlocks(ctx: Ctx, state: State): void {
  const stackPlanActive = hasResolvedStackPlan(ctx) ? ctx.stackPlan : null;
  const stackSeamsActive = hasActiveStackSeams(ctx)
    ? (ctx.stackSeams ?? state.stackSeams ?? null)
    : null;
  const untrustedInputs = [
    ctx.prTitle ?? "",
    repoContextUntrustedText(state.repoContext),
    ciArtifactUntrustedText(state.ciArtifact),
    narrativeUntrustedText(state.prNarrative),
  ];
  if (stackPlanActive) {
    untrustedInputs.push(stackPlanUntrustedText(stackPlanActive));
  }
  if (stackSeamsActive) {
    untrustedInputs.push(stackSeamsUntrustedText(stackSeamsActive));
  }
  const promptDelimiters = untrustedDelimiters(untrustedInputs.join("\n"));
  ctx.repoContextBlock = renderRepoContextBlock(state.repoContext, promptDelimiters);
  ctx.ciArtifactBlock = renderCiArtifactBlock(state.ciArtifact, promptDelimiters);
  ctx.prNarrativeBlock = renderNarrativeBlock(state.prNarrative, promptDelimiters);
  ctx.stackPlanBlock = renderStackPlanBlock(stackPlanActive, promptDelimiters);
  ctx.stackSeamsBlock = renderStackSeamsBlock(stackSeamsActive, promptDelimiters);
}

export async function walkthroughSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  // BOOP-322: the three untrusted blocks share one marker pair,
  // chosen against every body they carry. The render and its reason
  // live in attachSharedUntrustedBlocks above.
  attachSharedUntrustedBlocks(ctx, state);
  const gen = overrides.generateWalkthrough || defaultGenerateWalkthrough;
  // BOOP-65: the walkthrough's SDK call streams to
  // streams/<runId>/walkthrough/ when the run has an artifact
  // dir (deps.streamsDir + deps.runId); a no-op otherwise.
  //
  // The changed-file set rides on ctx so the reference checker can
  // tell an abbreviated path from a hallucinated one. Deleted files
  // are IN the set: the index answers "is this a changed file", not
  // "can I read it", and a walkthrough of a removal-shaped PR
  // naturally cites the files it removes — dropping those lines
  // left every bullet dropped and the placeholder in their place.
  //
  // Selection is fail-soft: a collector error or an unresolvable
  // scope leaves it unset, and those are exactly the awkward runs the
  // 2026-10-21 incident came from. The fallback is the run's scope,
  // resolved through the same memoized resolver every other consumer
  // uses — never a range derived here. Best-effort: a failed
  // resolution yields an empty set, which is the pre-fix behaviour —
  // logged below so a degraded run reads differently from a PR that
  // changed nothing.
  const selectionPaths = (state.selection?.decisions ?? [])
    .filter((d) => d && typeof d.path === "string")
    .map((d) => d.path);
  let changedPaths = selectionPaths;
  if (changedPaths.length === 0) {
    const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
    changedPaths = scope?.changedFiles ?? [];
  }
  ctx.changedPaths = changedPaths;
  if (changedPaths.length === 0) {
    // An empty set and a PR that changed nothing look the same to
    // the checker: bare names stop resolving either way. Say which
    // input produced it, so a degraded run is not read as a clean
    // one — the generated-walkthrough line still carries
    // `changedPaths: 0` as the fact.
    deps.log("walkthrough", "changed-file set empty; bare names will not resolve", {
      selectionPaths: selectionPaths.length,
      scopeResolved: Boolean(ctx.scope),
    });
  }
  const { walkthrough, telemetry } = await gen(ctx, withStreamSink(deps, "walkthrough"));
  state.walkthrough = walkthrough;
  state.walkthroughTelemetry = telemetry;
  deps.log("walkthrough", "walkthrough generated", {
    chars: (walkthrough || "").length,
    isPlaceholder: startsWithPlaceholderSentinel(walkthrough),
    changedPaths: changedPaths.length,
  });
}

// --- contract survey sub-stage (BOOP-1371) ---------------------------
//
// A packet is scoped to a contract, so something has to name the
// contracts a change touches. This stage is that something: one
// tool-enabled model call that reads the diff and returns contract
// cards.
//
// The stage is NOT on the review's path yet. It is not in the
// compiled stage table (workflow.ts) and not in the workflow
// definition (workflows/pr-review.yaml), because the table is the
// executor registry: a stage in it runs on every review, and this
// stage costs a model call. The cutover (#1377) puts it there.
//
// Until then the stage is here, beside the other sub-stage bodies, so
// it exists and is testable: its own test drives it directly.
//
// Fail-open by contract. A survey that cannot be made, a reply that
// cannot be parsed, and a card whose references do not resolve all
// leave the caller with no cards. The caller falls back; the run does
// not fail.

export async function surveySubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  // The same scope every other consumer reads, resolved through the
  // same memoized resolver: a stage that derived a range of its own
  // would survey a different diff than the review.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!repoDir || !scope) {
    deps.log("survey", "no review scope; the survey produced no cards", {});
    state.contractCards = [];
    state.contractSurveyTelemetry = null;
    return;
  }
  // The changed line ranges and pure deletions / deleted files are
  // the runner's answer to "which lines changed", read from git over
  // the scope's range (BOOP-1396).
  const { ranges, deletions } = await changedDiffRegions(
    deps.execFile,
    repoDir,
    scope.range,
    (err: unknown) => {
      deps.errlog("survey", "the changed ranges could not be read", {
        err: String(err instanceof Error ? err.message : err),
      });
    },
  );
  // Fail-soft: changedDiffRegions returns empty maps on any git
  // failure, which looks like a diff with no hunks. Log a note when
  // both maps are empty so an operator can tell the two apart: if the
  // scope lists changed files but both maps are empty, git likely
  // failed (and the survey's cards will own no ranges).
  if (ranges.size === 0 && deletions.size === 0) {
    const hasChangedFiles = scope.changedFiles.length > 0;
    deps.log("survey", "changed line ranges returned empty", {
      hasChangedFiles,
      range: scope.range,
      ...(hasChangedFiles
        ? { note: "git diff likely failed; cards will own no ranges" }
        : {}),
    });
  }
  const gen = overrides.runContractSurvey || defaultRunContractSurvey;
  let result;
  try {
    result = await gen(ctx, deps, {
      changedFiles: scope.changedFiles,
      ranges,
      deletions,
    });
  } catch (err) {
    // Fail-open: the survey is an enhancement, never a gate. The
    // reason is logged so an operator can tell an empty survey from
    // a survey that never ran.
    deps.errlog("survey", "the survey failed; no cards", {
      err: String(err instanceof Error ? err.message : err),
    });
    state.contractCards = [];
    state.contractSurveyTelemetry = null;
    return;
  }
  state.contractCards = result.cards;
  state.contractSurveyTelemetry = result.telemetry;
  deps.log("survey", "the survey named the contracts the change touches", {
    cards: result.cards.length,
    rejected: result.rejected.length,
    ranges: ranges.size,
  });
}

// --- bundle assignment sub-stage (BOOP-1372) ---------------------------
//
// The survey names the contracts; something has to decide which
// concern each contract is reviewed under. This stage is that
// something: one Decisions request carrying one choice question per
// contract, over the bundle catalog.
//
// Like the survey, the stage is NOT on the review's path yet. It is
// in neither the compiled stage table (workflow.ts) nor the workflow
// definition (workflows/pr-review.yaml): a stage in that table runs
// on every review, and this one costs a decision call. The cutover
// (#1377) puts it there.
//
// Fail-open by contract, like the survey: a request that fails, an
// answer that is missing, and an answer that names an unknown bundle
// all leave the caller with a usable assignment. Every contract
// keeps the always-on bundle its kind carries, so the category the
// catalog marked mandatory cannot go unrun because the model was
// silent.

export async function assignmentSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const cards = state.contractCards ?? [];
  if (cards.length === 0) {
    deps.log("assign", "no contract cards; there is nothing to assign", {});
    state.contractAssignments = [];
    return;
  }
  const gen = overrides.runBundleAssignment || defaultRunBundleAssignment;
  let result: AssignmentResult;
  try {
    result = await gen(ctx, deps, cards);
  } catch (err) {
    // Fail-open: the assignment is an enhancement, never a gate. The
    // always-on bundles stand alone.
    deps.errlog("assign", "the assignment failed; the always-on bundles stand alone", {
      err: String(err instanceof Error ? err.message : err),
    });
    state.contractAssignments = alwaysOnAssignment(cards);
    return;
  }
  state.contractAssignments = result.assignments;
  deps.log("assign", "the plan assigned a concern bundle to every contract", {
    contracts: result.assignments.length,
    degraded: result.degraded,
  });
}

export async function rangePartitionSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<PlanResult> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    deps.log("range-partition", "no repo directory; the partition produced no plan", {});
    return {
      ok: false,
      plan: null,
      reason: "the repository directory could not be resolved",
    };
  }

  // Resolve the scope the way every other consumer does: through the
  // same memoized resolver, so a run whose scope never landed in the
  // context does not skip the partition while the resolver could still
  // supply one.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    deps.log("range-partition", "no review scope; the partition produced no plan", {});
    return {
      ok: false,
      plan: null,
      reason: "the review scope was not resolved",
    };
  }

  // The changed line ranges and deletions are the runner's, read from
  // git over the scope the run established (BOOP-1396).
  const { ranges, deletions } = await changedDiffRegions(
    deps.execFile,
    repoDir,
    scope.range,
    (err: unknown) => {
      deps.errlog("range-partition", "the changed ranges could not be read", {
        err: String(err instanceof Error ? err.message : err),
      });
    },
  );
  const hasChangedRanges = [...ranges.values()].some((list) => list.length > 0);
  const hasDeletions = [...deletions.values()].some((list) => list.length > 0);
  if (!hasChangedRanges && !hasDeletions) {
    deps.log("range-partition", "no changed ranges; the partition produced no plan", {});
    return {
      ok: false,
      plan: null,
      reason: "the change set carries no changed range",
    };
  }

  const cards = state.contractCards ?? [];
  if (cards.length === 0) {
    deps.log("range-partition", "no contract cards; the partition produced no plan", {});
    return {
      ok: false,
      plan: null,
      reason: "the survey named no contract card",
    };
  }
  const assignments = state.contractAssignments ?? [];

  // The tier's packet ceiling. The Job's own value wins (the
  // tenant's quota row is editable); the tier ladder is the
  // fallback. A run with neither has no ceiling, and the partition
  // rejects only on unassigned ranges. Null is passed through, not
  // Infinity: `Plan.ceiling` reports "none given" as null, the same
  // value a serialized plan carries.
  const packetCeiling = resolveCeiling(ctx.skillQuota, ctx.skillsTier);

  const result = partitionRanges({ ranges, deletions, cards, assignments }, packetCeiling);

  deps.log("range-partition", "range partition complete", {
    packets: result.plan?.packets.length ?? 0,
    ok: result.ok,
    reason: result.reason,
  });
  return result;
}

/**
 * planSubStage builds the review's plan (BOOP-1377).
 *
 * The plan is the partition of the changed ranges into packets: every
 * changed range belongs to exactly one packet, and the packets carry
 * the contracts the survey named under the concern bundles the
 * assignment chose.
 *
 * The stage is fail-open by plan, and it says which way it fell. A
 * survey that named no contract, an assignment that could not be
 * made, a tenant with no eligible concern bundle, and a partition
 * that rejected the plan are four different facts, and each one is
 * recorded so the dispatch stage can fall back and the summary can say
 * why. The run is never blocked by the plan.
 *
 * The plan is the plan and nothing else. The review depth (BOOP-329)
 * is not chosen here: the depth is a budget on the fallback's skill
 * panel, and the dispatch stage that applies that budget is where
 * the tier is picked.
 */
export async function planSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const cards = state.contractCards;
  if (!cards || cards.length === 0) {
    recordPlanFallback(
      deps,
      state,
      "survey",
      cards
        ? "the survey named no contract card"
        : "the survey did not run, so no contract was named",
    );
    return;
  }
  const assignments = state.contractAssignments ?? [];
  if (assignments.length === 0) {
    recordPlanFallback(
      deps,
      state,
      "assignment",
      "the concern bundle assignment could not be made",
    );
    return;
  }
  // BOOP-1378: a tenant whose tier buys no concern bundle has no
  // plan to build. The partition would hand every contract an empty
  // primary bundle, and the packets would ask the generic question
  // instead of a concern's — a review of the change with no concern
  // behind it. The count is kind-aware: a menu that cannot serve any
  // kind this change's contracts carry is the same dead end. The
  // fallback runs instead: the chunk partition and the skill dispatch,
  // and the summary says why.
  if (eligibleBundleCount(cards.map((card) => card.kind)) === 0) {
    recordPlanFallback(
      deps,
      state,
      "assignment",
      "the tenant has no eligible concern bundle",
    );
    return;
  }
  const result = await rangePartitionSubStage(ctx, deps, overrides, state);
  if (!result.ok || !result.plan) {
    recordPlanFallback(
      deps,
      state,
      "plan",
      result.reason || "the partition produced no plan",
    );
    return;
  }
  state.plan = result.plan;
  const ownership = result.plan.ownership ?? [];
  const rangeOwnership = ownership.filter((o) => o.kind === "range");
  const deletionOwnership = ownership.filter((o) => o.kind === "deletion");
  const sameDirectoryRanges = rangeOwnership.filter((o) => o.rule === "same-directory").length;
  const alwaysOnBucketRanges = rangeOwnership.filter((o) => o.rule === "always-on-bucket").length;
  const sameDirectoryDeletions = deletionOwnership.filter((o) => o.rule === "same-directory").length;
  const alwaysOnBucketDeletions = deletionOwnership.filter((o) => o.rule === "always-on-bucket").length;
  const deletedRanges = result.plan.coverage.deletedRanges ?? 0;
  const assignedDeletedRanges = result.plan.coverage.assignedDeletedRanges ?? 0;
  deps.log("plan", "every changed range belongs to exactly one packet", {
    packets: result.plan.packets.length,
    changed_ranges: result.plan.coverage.changedRanges,
    assigned_ranges: result.plan.coverage.assignedRanges,
    ...(deletedRanges > 0
      ? { deleted_ranges: deletedRanges, assigned_deleted_ranges: assignedDeletedRanges }
      : {}),
    complete: result.plan.coverage.complete,
    ...(sameDirectoryRanges > 0 ? { same_directory_ranges: sameDirectoryRanges } : {}),
    ...(alwaysOnBucketRanges > 0 ? { always_on_bucket_ranges: alwaysOnBucketRanges } : {}),
    ...(sameDirectoryDeletions > 0 ? { same_directory_deletions: sameDirectoryDeletions } : {}),
    ...(alwaysOnBucketDeletions > 0 ? { always_on_bucket_deletions: alwaysOnBucketDeletions } : {}),
  });
}

/**
 * recordPlanFallback writes the fail-open record.
 *
 * The reason is the whole record: the summary states it, so a reader
 * learns which step degraded the review rather than only that it
 * did.
 */
function recordPlanFallback(
  deps: Deps,
  state: State,
  stage: "survey" | "assignment" | "plan",
  reason: string,
): void {
  state.plan = undefined;
  state.planFallback = { stage, reason };
  deps.log("plan", "no plan; the review falls back to the chunk partition", {
    stage,
    reason,
  });
}

// mineCoChanges runs BOOP-323's co-change mining. It is independent
// of the graph — it needs commit history, not the flag or the
// `.codegraph` index — so the code-graph stage calls it before either
// guard, and a repo without an index still gets the signal. Kept as
// its own helper so the graph stage reads as graph-only and this
// edit path has a home of its own (PR #777 review F3).
async function mineCoChanges(ctx: Ctx, deps: Deps, repoDir: string, changed: string[]): Promise<void> {
  const coChange = await collectCoChange(deps.execFile, repoDir, changed, {
    log: deps.log,
  });
  if (coChange.length > 0) {
    ctx.coChangeBlock = renderCoChangeBlock(coChange);
    deps.log(TAG_CODE_GRAPH, "co-change context surfaced", {
      edges: coChange.length,
    });
  }
}

// The structural sub-stage reads the index the fetch stage built for
// this run. It never builds one: the index describes the checkout the
// review reads, and building it here would race the review's own
// reads.
//
// Both reasons to skip are normal for most repos today: the tenant is
// not in the rollout (flag off), or the build failed (the failure is
// already on the run stats). Neither fails the review.
//
// Naming note: the state/ctx keys (`tokenadeIndexBriefing`,
// `tokenadeIndexBlock`, `tokenadeIndexStats`) and the `code-graph` log
// tag keep their historical names. The wire fields, feature flag and
// prompt tag are pinned by the receiver and by tenant overrides; the
// rest follows them so one concept has one name across the seam.
export async function structuralContextSubStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    // 2026-10-23 review (F2): this was the stage's last quiet exit.
    // Say why, the way the no-index skip below does — a skipped
    // structural context must not read as a clean one.
    deps.log(TAG_CODE_GRAPH, "no repo directory; skipping structural queries", {});
    return;
  }
  // BOOP-358: the stage reads the review scope, resolved through the
  // same memoized resolver every other consumer uses, so the index and
  // the review agree on the changed-file set.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    return;
  }
  // Resolve the changed-file set ONCE. Both consumers below need it.
  const changed = scope.changedFiles;

  await mineCoChanges(ctx, deps, repoDir, changed);

  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_CODE_GRAPH)) {
    return;
  }

  // NO INDEX -> NO WORK. The fetch stage sets tokenadeIndexAvailable only
  // when the build reached the store.
  if (deps.tokenadeIndexAvailable !== true) {
    deps.log(TAG_CODE_GRAPH, "no index; skipping structural queries", { dir: repoDir });
    return;
  }

  // Affected tests first, and not gated on the briefing: a PR that
  // touches only a barrel file still has an affected-test answer.
  // A failed lookup reports no tests and says so, rather than
  // presenting the changed test files as a completed answer.
  const affected = await tokenadeAffectedTests(deps.execFile, repoDir, changed, deps.fs);
  const affectedFailed = affected.status === "failed";
  state.affectedTests = affected.tests;
  state.affectedTestsFailed = affectedFailed;
  // A failed lookup is not a partial success: the cap caveat would
  // describe an analyzed prefix that never existed.
  state.affectedTestsTruncated = !affectedFailed && affected.inputCapped;
  state.affectedTestsOmitted = !affectedFailed && affected.deleted.length > 0 ? affected.deleted.length : 0;
  if (affectedFailed) {
    deps.log(TAG_CODE_GRAPH, "affected-test lookup failed; no affected tests reported", {
      dir: repoDir,
      changed: changed.length,
    });
  } else if (affected.inputCapped) {
    deps.log(TAG_CODE_GRAPH, "affected-test lookup truncated to the first changed files", {
      changed: changed.length,
      cap: AFFECTED_FILES_CAP,
      tests: affected.tests.length,
    });
  } else if (affected.deleted.length > 0) {
    deps.log(TAG_CODE_GRAPH, "deleted changed files omitted from the affected-test lookup", {
      deleted: affected.deleted.length,
      tests: affected.tests.length,
    });
  } else if (affected.tests.length > 0) {
    deps.log(TAG_CODE_GRAPH, "affected tests resolved", {
      count: affected.tests.length,
    });
  }

  // Mechanical, zero-LLM work: a handful of bounded CLI calls against
  // the index. Independent of the affected-test result above.
  const briefing = await buildTokenadeBriefing(
    deps.execFile,
    repoDir,
    changed,
    state.tokenadeIndexStats?.fileCount ?? 0,
  );
  if (!briefing) {
    // Silent by design: a run with no resolvable structure proceeds
    // without a block.
    deps.log(TAG_CODE_GRAPH, "no briefing; proceeding without structural context", {
      dir: repoDir,
    });
    return;
  }
  state.tokenadeIndexBriefing = briefing;
  ctx.tokenadeIndexBlock = briefing.text;
  deps.log(TAG_CODE_GRAPH, "briefing rendered", {
    symbols: briefing.symbolCount,
    unresolved: briefing.unresolved,
    failed_queries: briefing.failedQueries,
    bytes: Buffer.byteLength(briefing.text),
  });
}
// --- learnings sub-stage (BOOP-299) --------------------------------------

// "The tenant is not in the rollout" and "this repo has no document
// yet" are both normal states of the world, not failures, so they are
// decided in `run` rather than through a gate.

export async function learningsSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_LEARNINGS)) {
    deps.log("learnings", "flag off; skipping the learnings document");
    return;
  }
  const file = ctx.learningsFile;
  if (!file) {
    deps.log("learnings", "no learnings file path configured; skipping");
    return;
  }
  const fs = deps.fs;
  if (!fs) {
    deps.log("learnings", "no fs seam; skipping");
    return;
  }

  // A missing document, an unreachable receiver, and a malformed
  // body all resolve to null / an empty body. That is deliberate:
  // the document is a side input, and a repository's first review
  // is exactly the case where there is nothing to read yet.
  const doc = await fetchRepoLearnings(ctx, deps);
  const body = truncateAtLineBoundary(doc?.body ?? "", LEARNINGS_MAX_LINES);

  // SEED THE FILE BEFORE DISPATCH. The prompt block below tells every
  // expert to read ranges out of this path, so the file has to exist
  // by the time the first expert calls `read_learnings`. Seeding it
  // only in the reflection turn (which runs last) advertised a tool
  // pointed at a file nothing had written: ENOENT on a fresh
  // workspace, a stale copy on a reused one.
  try {
    await seedLearningsFile(fs, file, body);
  } catch (err) {
    // Cannot promise a readable file we failed to write. Skip the
    // block and the reader together rather than pointing the model at
    // a path that is not there.
    deps.errlog?.("learnings", "could not seed the document; skipping", {
      err: String(err instanceof Error ? err.message : err),
    });
    return;
  }

  // state.learnings is what the reflection turn needs — the
  // revision in particular, because the write has to quote it or a
  // concurrent run's curation gets clobbered.
  state.learnings = { body, revision: doc?.revision ?? 0 };
  const block = buildLearningsBlock({
    body,
    filePath: file,
    // canRead mirrors buildAgentTools's own gate on the tool SET
    // (ctx.toolsEnabled), so the block never tells a model to call a
    // tool the runtime will not register. Whether the document FILE
    // exists is a different question, already answered: the seed
    // above succeeded, which is what sets ctx.learningsAvailable and
    // makes the reader registerable at all.
    canRead: ctx.toolsEnabled !== false,
  });
  // A repo with nothing worth showing keeps the block unset rather
  // than set to "": the prompt builders skip it either way.
  if (block) ctx.learningsBlock = block;
  // The signal the reader keys off. Set because the seed succeeded,
  // not because a block rendered — an empty document is still a
  // readable one.
  ctx.learningsAvailable = true;
  deps.log("learnings", doc ? "document read" : "no document yet; seeding empty", {
    bytes: Buffer.byteLength(body),
    revision: doc?.revision ?? 0,
    blockBytes: Buffer.byteLength(block),
  });
}


