import path from "node:path";
import { checkpointEnabled, evaluateCheckpoint } from "./checkpoint.ts";
import { reviewDelta } from "./git.ts";
import { runObligationsPass } from "./obligations.ts";
import {
  resolveDiffScope,
  scopeDepsFrom,
  scopeForRun,
} from "./diff_scope.ts";
import { collectDiffShape } from "./run-stats.ts";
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
import {
  buildCodeGraphBriefing,
  codeGraphAffected,
  codeGraphIndexPresent,
  codeGraphStatus,
  codeGraphSync,
} from "./codegraph.ts";
import { collectCoChange, renderCoChangeBlock } from "./cochange.ts";
import {
  LEARNINGS_MAX_LINES,
  buildLearningsBlock,
  fetchRepoLearnings,
  seedLearningsFile,
  truncateAtLineBoundary,
} from "./learnings.ts";
import {
  capDepth,
  isRiskyPath,
  selectReviewDepth,
} from "./review_depth.ts";
import { defaultClassify } from "./classify.ts";
import { untrustedDelimiters } from "./prompt_parts.ts";
import { withStreamSink } from "./streams.ts";
import {
  FLAG_CODE_GRAPH,
  FLAG_LANGUAGE_RULES,
  FLAG_LEARNINGS,
  FLAG_OBLIGATIONS,
  FLAG_REVIEW_DEPTH,
  isEnabled,
} from "./flags.ts";
import type {
  Ctx,
  Deps,
  GateResult,
  Overrides,
  State,
} from "../types.ts";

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

// prNarrative, walkthrough, and classify all make OpenRouter calls, so
// they gate on the key the handshake minted.
export async function apiKeyGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.openrouterApiKey) {
    return { ok: false, reason: "no openrouter api key" };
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
  const promptDelimiters = untrustedDelimiters(
    [
      repoContextUntrustedText(state.repoContext),
      ciArtifactUntrustedText(state.ciArtifact),
      narrativeUntrustedText(state.prNarrative),
    ].join("\n"),
  );
  ctx.repoContextBlock = renderRepoContextBlock(state.repoContext, promptDelimiters);
  ctx.ciArtifactBlock = renderCiArtifactBlock(state.ciArtifact, promptDelimiters);
  ctx.prNarrativeBlock = renderNarrativeBlock(state.prNarrative, promptDelimiters);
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

export async function codeGraphSubStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    // 2026-10-23 review (F2): this was the stage's last quiet exit.
    // Say why, the way the no-index skip below does — a skipped
    // structural context must not read as a clean one.
    deps.log(TAG_CODE_GRAPH, "no repo directory; skipping graph queries", {});
    return;
  }
  // BOOP-358: the stage reads the review scope, resolved through the
  // same memoized resolver every other consumer uses. A pod that
  // resumes past the scope sub-stage therefore works about the SAME
  // scope as the rest of the run. Deriving a range of its own here
  // would put the graph and the co-change mining over
  // `base...head` while the review reads the delta — the exact
  // disagreement this PR closes.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    return;
  }
  const range = scope.range;
  // Resolve the changed-file set ONCE. Both consumers below need it.
  const changed = scope.changedFiles;

  await mineCoChanges(ctx, deps, repoDir, changed);

  // Two independent reasons to skip the structural graph, both of
  // which are the normal case for most repos today:
  //   - the tenant is not in the rollout (flag off)
  //   - the repo was onboarded before BOOP-107, so there is no
  //     index. The review proceeds without one; it must never
  //     build one (an index built mid-review races the checkout
  //     the review already did).
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_CODE_GRAPH)) {
    return;
  }

  // NO INDEX -> NO WORK, checked before any subprocess.
  //
  // The comment above promises a repo onboarded before BOOP-107
  // never gets an index built mid-review. Verified against v1.6.2:
  // `codegraph sync` on an uninitialized repo refuses ("CodeGraph
  // not initialized") and does NOT create `.codegraph/`, so the
  // promise holds today without this check. It is here to make the
  // invariant STRUCTURAL rather than a property of the CLI's
  // current behavior — a future version that auto-initializes on
  // sync would otherwise quietly break it.
  //
  // It also saves work: without it, every repo without an index
  // still pays a failing `sync` and a failing `affected` before
  // the briefing's own presence check rejects the run. That is the
  // common case for a while after this ships.
  const hasIndex = await codeGraphIndexPresent(deps.fs, repoDir);
  if (!hasIndex) {
    // Expected and non-fatal, logged once. The normal case for anything
    // not re-onboarded since BOOP-107.
    deps.log(TAG_CODE_GRAPH, "no index; skipping graph queries", { dir: repoDir });
    return;
  }

  // SYNC BEFORE ANY QUERY, and this ordering is deliberate.
  //
  // The index is built from the base ref at onboarding
  // (BOOP-107), so before this call the graph describes the repo
  // as it was BEFORE the PR. A file the PR adds is not in it at
  // all, and `affected` on such a file returns nothing —
  // measured against v1.6.2: a newly added `src/added.ts` with
  // `affected` given only that file yields `[]` pre-sync and
  // `["src/added.test.ts"]` post-sync.
  //
  // How much this matters in practice is smaller than that first
  // measurement suggests, because `affected` also echoes any input
  // file that is itself a test file. When a PR adds a module AND
  // its sibling test — the common shape — both are in the diff and
  // the pre-sync answer is already right. The sync is what makes
  // the query correct in general rather than right by coincidence.
  //
  // The RESULT is threaded into `synced` below rather than assumed.
  // A failed sync leaves the base graph in place, and both queries
  // would read it silently — the exact staleness this stage exists
  // to prevent. Passing the real boolean keeps the ordering
  // guarantee honest on the failure path instead of asserting a
  // fact the stage never checked.
  const synced = await codeGraphSync(deps.execFile, repoDir);
  if (!synced) {
    deps.log(TAG_CODE_GRAPH, "codegraph sync failed; queries will read the base graph", {
      dir: repoDir,
    });
    // BOOP-135: persist the degradation so the run's stats row
    // records that the graph the review read may be stale.
    state.runStatsDraft = {
      ...(state.runStatsDraft ?? {}),
      codeGraphError: "codegraph sync failed; queries read the base graph",
    };
  }
  // BOOP-135: read the index statistics ONCE here, right after
  // the sync attempt, and pass them out via state — the
  // end-of-run stats POST never re-runs `codegraph status`.
  state.codeGraphStats = await codeGraphStatus(deps.execFile, repoDir);

  // BOOP-110 first, and deliberately not gated on the briefing.
  // `affected` answers "which tests does this change reach", which
  // depends only on the changed-file list — not on whether the
  // graph could resolve a *symbol* for those files. A PR touching
  // only a barrel file or a package manifest has a perfectly good
  // affected-test answer and no briefing at all; coupling the two
  // meant such a PR silently got no `<affected-tests>` block.
  //
  // Provenance differs from the briefing's, and that is correct:
  // the tests to run ARE determined by what the PR touched. It does
  // mean a hostile PR influences which tests are suggested. The
  // blast radius is bounded — the narrator can still run anything
  // in the declared list, which is kept in the prompt — so this is
  // noted rather than defended against.
  state.affectedTests = await codeGraphAffected(deps.execFile, repoDir, changed);
  if (state.affectedTests.length > 0) {
    deps.log(TAG_CODE_GRAPH, "affected tests resolved", {
      count: state.affectedTests.length,
    });
  }

  // Mechanical, zero-LLM work: a handful of bounded CLI calls
  // against the graph. Independent of the affected-test result
  // above — a null briefing must not suppress it.
  //
  // `synced` is the real result, not a constant. On a failed sync
  // this hands over `false`, so the briefing performs its own sync
  // rather than reading the base graph believing it is current.
  const briefing = await buildCodeGraphBriefing(
    deps.execFile,
    deps.fs,
    repoDir,
    range,
    { changedFiles: changed, synced },
  );
  if (!briefing) {
    // Silent by design. This is the common case (no index).
    deps.log(TAG_CODE_GRAPH, "no briefing; proceeding without structural context", {
      dir: repoDir,
    });
    return;
  }
  state.codeGraphBriefing = briefing;
  ctx.codeGraphBlock = briefing.text;
  deps.log(TAG_CODE_GRAPH, "briefing rendered", {
    symbols: briefing.symbolCount,
    unresolved: briefing.unresolved,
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

/**
 * selectReviewDepthForRun picks the depth tier the run is reviewed
 * at (BOOP-329).
 *
 * The signals are the size of the change set and whether it
 * touches a risky path. The tier the plan buys caps the choice:
 * a plan that buys Base never runs an Apex review.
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



export async function classifySubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  // BOOP-329: the depth tier for this run. It is chosen here,
  // before the classification, because the signals are the size
  // of the change set and the paths it touches — not the PR
  // type. It sits above the narrative short-circuit so both
  // paths carry a tier.
  selectReviewDepthForRun(ctx, deps, state);
  // BOOP-PR-META short-circuit: when the narrative is fresh
  // (authored against the current head SHA) and already carries
  // a classification, reuse it. Classification is a routing
  // decision that only changes when the code does; re-running it
  // per re-review would burn an LLM call and risk flipping the
  // expert panel between reviews of identical code. "Classify
  // only once" per head SHA.
  const narrative = state.prNarrative;
  // BOOP-456: the short-circuit key is a USABLE carried
  // classification, not a truthy one. A string-typed (or
  // field-missing) carried value must not be trusted as the
  // routing decision — it falls through to the fresh classify
  // below, which sets state.classification and the degraded
  // flag from its own honest result.
  const carried = usableClassification(narrative?.classification);
  if (narrative && carried && narrative.authoredAgainstSha === ctx.prHeadSha) {
    state.classification = carried;
    state.classifierDegraded =
      carried.degraded === true ||
      carried.type === "unknown" ||
      carried.confidence === "low";
    deps.log("classify", "reused classification from narrative", {
      type: carried.type,
      confidence: carried.confidence,
      degraded: state.classifierDegraded,
    });
    return;
  }
  const classifyFn = overrides.classify || defaultClassify;
  // BOOP-65: classify's SDK call streams to streams/<runId>/classify/.
  const classification = await classifyFn(ctx, withStreamSink(deps, "classify"));
  state.classification = classification;
  // Persist the classification into the narrative's frontmatter
  // when the narrative predates it (authored earlier this run,
  // a legacy narrative, or BOOP-456: a carried value that was
  // unusable and has just been replaced). Next review at this
  // head short-circuits off the stored value.
  if (narrative && !carried && ctx.prMetaDir) {
    narrative.classification = classification;
    try {
      await writeNarrative(ctx.prMetaDir, narrative);
    } catch (err) {
      deps.log("classify", "narrative classification write-back failed (non-fatal)", {
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }
  // Degraded-coverage flag: a low-confidence classification
  // means the dispatch ran the light fallback panel (the
  // unknown-type default pool — the two cheapest lenses).
  // The narrate sub-stage reads this to add a coverage gap, and the
  // merge signal reads it as partial coverage, so a review that
  // never saw the deep lens never reads as a confident approval
  // (extension of the QUB-1 contract from failed experts to a
  // failed classifier).
  state.classifierDegraded =
    classification.degraded === true ||
    classification.type === "unknown" ||
    classification.confidence === "low";
  deps.log("classify", "classified PR", {
    type: classification.type,
    confidence: classification.confidence,
    ranked: classification.ranked ?? null,
    degraded: state.classifierDegraded,
  });
}


