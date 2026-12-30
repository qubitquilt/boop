import path from "node:path";
import { MERGE_SIGNAL_DERIVED } from "./review-log-events.ts";
import { realFailedExperts } from "./empty_panel.ts";
import { stat as fsStat } from "node:fs/promises";
import { prepareToolchainCaches, type CacheFs } from "./cache-prep.ts";
import { runAutoFixStage } from "./autofix.ts";
import { buildTokenadeIndex, tokenadeIndexDbSize, type TokenadeIndexStats } from "./tokenade_index.ts";
import { collectRepoShape, collectDiffShape } from "./run-stats.ts";
import {
  FLAG_AUTO_FIX,
  FLAG_CODE_GRAPH,
  FLAG_DIFF_SIZE_ROUTING,
  isEnabled,
} from "./flags.ts";
import {
  routeByDiffSize,
  routingLensRow,
} from "./model_routing.ts";
import { routingBandsFromEnv } from "./agents_config.ts";
import { countDiffHunks } from "./git.ts";
import {
  loadSetupManifest,
  runSetup,
} from "./setup.ts";
import { buildCheckpointMarker } from "./checkpoint.ts";
import {
  cleanupPriorReview as defaultCleanupPriorReview,
  makeOctokit,
  postInlineComments,
  postReview,
  type ReviewArtifacts,
} from "./github.ts";
import { DEFAULT_GITHUB_TOKEN_PATH } from "./config.ts";
import { readSecretFile, reviewRange } from "./security.ts";
import {
  deriveReviewCoverage,
  formatReviewAndVerdict,
  renderConvergenceBlock,
  signalBlockers,
  type ReviewCoverage,
} from "./summary_format.ts";
import {
  CI_ARTIFACT_GAP_MARKER,
  renderCiArtifactGapNote,
} from "./ci_artifact.ts";
import {
  hasSelectionFooter,
  renderSelectionDegradedNote,
  renderSelectionFooter,
  SELECTION_FOOTER_MARKER,
} from "./selection.ts";
import { hasChunkCoverage, renderChunkCoverage } from "./chunking.ts";
import { hasPlanFallback, renderPlanFallbackNote } from "./plan_fallback.ts";
import { hasPreExistingSection, renderPreExistingSection } from "./preexisting-section.ts";
import {
  preExistingStampedIds,
  reportIdlessFindings,
  stampedWithIdFindings,
} from "./preexisting.ts";
import {
  appendCoverageSection,
  dropFindingsRows,
  hasEarlierStackSection,
  narratorTagToCanonicalId,
  renderEarlierStackSection,
} from "./summary_reconcile.ts";
import { ancestorAttributedFindings, ancestorAttributedIds } from "./stack_ownership.ts";
import { formatMovedAncestors, verifyStackVectorBeforePost } from "./stack_vector.ts";
import { renderCoverageReport } from "./reading_coverage.ts";
import {
  evaluateReviewVerdict,
  renderReviewVerdictBlock,
  REVIEW_VERDICT_HEADING,
} from "./review_verdict.ts";
import { postRunVerdict } from "./dashboard.ts";
import { parseFindingsRow } from "./table_row.ts";
import { withStreamSink } from "./streams.ts";
import { scanForSecrets } from "./decisions/new.ts";
import { credentialEnvName, requireProviderKey, selectedProviderID } from "./llm/provider.ts";
import { applyProviderProfile } from "./llm/profile.ts";
import { attachFindingCommentIds, computeInlineKeySet } from "./workflow_narrate_stages.ts";
import type {
  Ctx,
  Deps,
  Overrides,
  State,
  GateResult,
} from "../types.ts";

// --- macro-stage gates --------------------------------------------------

// A stage with no precondition gates open. Optional work is decided in
// run: a failing gate marks the whole run parseFailed rather than
// skipping the stage, so "nothing to do" is never a gate failure.
export async function openGate(): Promise<GateResult> {
  return { ok: true };
}

export async function fetchGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.octokit) {
    return { ok: false, reason: "handshake did not populate state.octokit" };
  }
  return { ok: true };
}


export async function summaryGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    return { ok: false, reason: "no review produced" };
  }
  if (!state.review.summary) {
    const reason = state.review.parseError || "summary empty";
    return { ok: false, reason: `summary parse failed: ${reason}` };
  }
  return { ok: true };
}

export async function inlinesGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review || !state.review.summary) {
    return { ok: false, reason: "no review summary; nothing to post" };
  }
  return { ok: true };
}

export async function cleanupGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review || !state.review.summary) {
    return { ok: false, reason: "no review landed; nothing to clean up" };
  }
  return { ok: true };
}

// BOOP-565: the machine-readable refusal reason the fix stage lands
// on the report (and, through the fix checklist row, on the
// terminal status) when a run that is not `review-autofix` reaches
// the fix stage with the auto_fix flag on. It is a stable token so
// the dashboard and the operator can grep it; the `profile=` suffix
// names what was held.
export const AUTOFIX_REFUSED_PROFILE = "autofix_refused_profile";

// --- fix macro-stage (BOOP-157/BOOP-160) -------------------------------------

// "Skip" is a normal outcome for this stage, not a failure: flag off
// and an empty selection are both silent no-ops, and routing either
// through a gate failure would post "failed" on a healthy review.
// The run() body owns every short-circuit.

export async function fixStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_AUTO_FIX)) {
    deps.log("fix", "auto_fix flag off; stage skipped");
    return;
  }
  // BOOP-565: the fix stage runs only under the review-autofix
  // profile, whose token carries contents: write. A review run that
  // reaches here with the flag on (a tenant enabled auto_fix, or the
  // review was re-run under the wrong profile) refuses the stage —
  // loudly and in the terminal status, never silently. The reason
  // is a stable machine-readable token: autofix_refused_profile.
  if (ctx.runnerProfile !== "review-autofix") {
    const profile = ctx.runnerProfile || "review";
    const skipReason = `${AUTOFIX_REFUSED_PROFILE}: profile=${profile}`;
    deps.log("fix", "refusing the fix stage: the review-autofix profile is required to push", {
      profile,
    });
    state.autofixReport = {
      ran: false,
      skipReason,
      fixed: [],
      skipped: [],
      iterations: 0,
      testFailed: false,
      verified: false,
      testCommand: null,
      bounds: null,
    };
    return;
  }
  deps.log("fix", "auto_fix enabled; running fix stage", {
    findings: (state.findings ?? []).length,
  });
  // BOOP-65: the loop's SDK calls append to streams/<runId>/autofix/
  // (production leaves streamsDir unset → the sinks disable
  // themselves).
  const runAutoFixFn = overrides.runAutoFix ?? runAutoFixStage;
  await runAutoFixFn(ctx, withStreamSink(deps, "autofix"), state);
}

// --- macro-stage functions ----------------------------------------------

export async function handshakeStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  // Local-review mode: skip the GitHub credential read entirely.
  // The runner is invoked from `bun run review`, the caller's
  // makeOctokit override returns a recording fake Octokit, and
  // the OpenRouter key comes from a file just like production.
  // The handshake still loads the OpenRouter key (so the
  // walker / walkthrough / expert calls have a working key) but
  // skips the token read because there's no Job to mint for.
  const localMode = ctx.localReview === true;
  let installationToken = "local";
  if (!localMode) {
    // BOOP-564: the receiver minted a narrowed installation token
    // for this run (the profile's permission set; contents: read
    // for review runs) and mounted it as a 0400 file. The runner
    // reads it and holds nothing else — there is no App key in the
    // pod to read. No refresh endpoint exists: the effective
    // deadline (tenant override included) is capped below the
    // token's one-hour TTL.
    installationToken = await readSecretFile(
      "GITHUB_TOKEN",
      ctx.githubTokenPath || DEFAULT_GITHUB_TOKEN_PATH,
      deps.fs,
    );
  } else {
    // review.ts --mode=runner-clone: the local-review path
    // normally writes installationToken = "local" because
    // there's no GitHub credential to read. cloneRepo
    // would treat that string as the literal credential
    // ("https://x-access-token:local@github.com") and git
    // would fail with "could not read Username" — the very
    // bug fix/runner-clone-credential-format prevents. When
    // BOOP_LOCAL_INSTALLATION_TOKEN is set, use it verbatim so
    // the operator can drive a real cloneRepo() call from
    // `bun run review --mode=runner-clone` with their `gh
    // auth token`. Production never sets this var, so the
    // token-file path above is untouched.
    const localToken = deps.env.BOOP_LOCAL_INSTALLATION_TOKEN;
    if (localToken) {
      installationToken = localToken;
      deps.log("auth", "local-review mode (using BOOP_LOCAL_INSTALLATION_TOKEN; no App mint)");
    }
  }
  // A tenant provider profile (mounted by the receiver) wins over env.
  // The helper fails closed on an unreadable config or key.
  const applied = await applyProviderProfile({ env: deps.env, fs: deps.fs });
  if (applied) {
    ctx.openrouterModel = applied.model;
    deps.log("auth", "tenant provider profile", {
      provider: applied.provider,
      model: applied.model,
      custom: applied.provider === "custom",
    });
  }

  // The selected provider's credential. Without a profile, OpenRouter
  // arrives as a mounted file (BOOP-40 / BOOP-293): the receiver picks
  // WHICH file, the tenant's BYOK Secret or the platform one, and
  // BOOP_OPENROUTER_API_KEY_PATH carries that pointer. There is no
  // env-var shortcut for it: a plaintext key in the Job spec lands in
  // etcd.
  const providerID = selectedProviderID(deps.env);
  let providerKey = applied?.key ?? "";
  if (!applied) {
    if (providerID === "openrouter") {
      providerKey = await readSecretFile("OPENROUTER_API_KEY", ctx.openrouterKeyPath, deps.fs);
      deps.env.OPENROUTER_API_KEY = providerKey;
    } else {
      const varName = credentialEnvName(providerID);
      providerKey = requireProviderKey(deps.env, providerID, providerID === "custom");
      if (providerKey) deps.env[varName] = providerKey;
    }
  }
  if (providerID !== "openrouter") {
    deps.log("auth", "model provider is not OpenRouter; Decisions and OpenRouter routing are off", {
      provider: providerID,
    });
  }
  state.installationToken = installationToken;
  state.providerApiKey = providerKey;
  state.octokit = overrides.makeOctokit
    ? overrides.makeOctokit(installationToken)
    : makeOctokit(installationToken);
  if (typeof deps.setOctokit === "function") {
    deps.setOctokit(state.octokit);
  }
  if (localMode) {
    deps.log("auth", "local-review mode (no App mint)");
  } else {
    deps.log("auth", "minted installation token");
  }
  await deps.postStatus("auth");
}

// buildRunStructuralIndex builds the Tokenade index for this run and
// logs the outcome. It never throws: a failed build is recorded on the
// run stats and the review continues without structural context.
async function buildRunStructuralIndex(deps: Deps): Promise<StructuralIndexOutcome> {
  const built = await buildTokenadeIndex(deps.execFile, deps.paths.repoDir);
  if (!built.built) {
    deps.log("clone", "structural index unavailable; reviews will run without it", {
      dir: deps.paths.repoDir,
      elapsed_ms: built.elapsedMs,
      err: built.error,
    });
    return { built: false, error: built.error };
  }
  const dbSizeBytes = await tokenadeIndexDbSize(deps.fs, process.env.TOKENADE_INDEX_DB);
  deps.log("clone", "structural index built", {
    dir: deps.paths.repoDir,
    files: built.filesIndexed,
    symbols: built.symbolCount,
    elapsed_ms: built.elapsedMs,
    db_bytes: dbSizeBytes,
  });
  return {
    built: true,
    error: null,
    stats: {
      fileCount: built.filesIndexed,
      symbolCount: built.symbolCount,
      dbSizeBytes,
      indexMs: built.elapsedMs,
    },
  };
}

type StructuralIndexOutcome =
  | { built: true; error: null; stats: TokenadeIndexStats }
  | { built: false; error: string | null };

// recordStructuralIndex hands the build outcome to the run stats: the
// index shape when it built, the failure reason when it did not. A
// flag-off run has no outcome and records nothing.
function recordStructuralIndex(state: State, outcome: StructuralIndexOutcome | null): void {
  if (!outcome) return;
  if (outcome.built) {
    state.tokenadeIndexStats = outcome.stats;
    return;
  }
  state.runStatsDraft = {
    ...(state.runStatsDraft ?? {}),
    tokenadeIndexError: outcome.error ?? "tokenade index unavailable",
  };
}

export async function fetchStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  await deps.cloneRepo(state.installationToken as string, ctx, deps);
  deps.log("clone", "repo cloned", {
    dir: deps.paths.repoDir,
    sha: ctx.prHeadSha,
  });
  // The structural index (Tokenade, replacing CodeGraph) is built per
  // run, right after the checkout and before the setup manifest can
  // write build output into the tree. Flag off = no subprocess at all.
  const structural = isEnabled(ctx.featureFlags ?? {}, FLAG_CODE_GRAPH)
    ? await buildRunStructuralIndex(deps)
    : null;
  await runSetupManifest(state, deps);
  await prepareToolchains(deps);
  // BOOP-109: buildAgentTools is sync, so whether the code_search tool
  // is registered is a value resolved here, not a probe. The index
  // exists for this run only when the build reached the store.
  deps.tokenadeIndexAvailable = structural?.built === true;
  // BOOP-111: mirror the flags onto deps so the prompt builder can
  // describe `git_log` under `code_history` without re-deriving
  // them from ctx. One source, two readers.
  deps.featureFlags = ctx.featureFlags ?? {};
  if (structural?.built) {
    deps.log("clone", "structural index available; code_search tool enabled", {
      dir: deps.paths.repoDir,
    });
  }
  recordStructuralIndex(state, structural);
  await collectRunShapes(ctx, deps, state);
  // BOOP-309: pick the model for this run from the size of the
  // diff. It happens here, in the fetch stage, for two reasons:
  // the diff shape was just measured, and the routing has to land
  // before the checkpoint gate (the first sub-stage of the review
  // sub-workflow) — the gate's config fingerprint includes the
  // model, so a model that changed after the gate would make every
  // re-review a full review.
  await routeModelByDiffSize(ctx, deps, state);
}

// runSetupManifest reads .boop/setup.yaml at clone time, then runs
// the declared setup steps with cache invalidation on
// cache_key_files mtime+size (BOOP-8). The manifest (and its test[]
// list) is attached to state so the narrate sub-stage can render the
// <available-tests> block the model picks from.
async function runSetupManifest(state: State, deps: Deps): Promise<void> {
  state.setupManifest = await loadSetupManifest(
    deps.paths.repoDir,
    deps.fs,
    deps.errlog,
  );
  await runSetup(state.setupManifest, {
    fs: deps.fs,
    execFile: deps.execFile,
    stat: deps.fs.stat ?? fsStat,
    repoDir: deps.paths.repoDir,
    log: deps.log,
    errlog: deps.errlog,
  });
}

// prepareToolchains prepares + prunes the per-language toolchain
// caches the image pins under /work/.boop-cache/ (BOOP-156). The
// toolchains are on PATH for run_command; without this pass the
// first `go test` / `cargo test` can hit a cache dir that does not
// exist yet (cargo refuses a missing home), and an over-full PVC is
// a dead review — the cap is the part that keeps a Solo PVC alive.
// Cheap by design: a stat walk, not a scan. Fails soft per dir.
async function prepareToolchains(deps: Deps): Promise<void> {
  await prepareToolchainCaches({
    fs: deps.fs as unknown as CacheFs,
    env: deps.env,
    log: deps.log,
    errlog: deps.errlog,
  });
}

// collectRunShapes gathers the run-stats figures this stage owns.
// The repo shape (BOOP-135): the clone already ran, so `git
// ls-files` and `du -sk` are two cheap execs, not a background
// scan; best-effort, any failure leaves the field unset — absence
// is information. The diff shape: one numstat exec over the range
// the run already reviews. BOOP-358: the scope sub-stage resolves
// the review scope later, in the review sub-workflow, and it
// honours the checkpoint gate's narrowing decision. This stage runs
// before both, so what it measures here is the PR's full diff — the
// same range the scope will resolve unless the gate narrows a
// re-review to the delta. When the range is unknown (no base ref)
// the field stays unset.
async function collectRunShapes(ctx: Ctx, deps: Deps, state: State): Promise<void> {
  const repoShape = await collectRepoShape(deps.execFile, deps.paths.repoDir, {
    log: deps.log,
    errlog: deps.errlog,
  });
  state.runStatsDraft = { ...(state.runStatsDraft ?? {}), ...repoShape };
  const statsRange = reviewRange(ctx);
  if (statsRange) {
    const diffShape = await collectDiffShape(deps.execFile, deps.paths.repoDir, statsRange, {
      log: deps.log,
      errlog: deps.errlog,
    });
    // The shape carries the range it measured, so the scope
    // sub-stage can tell whether the numbers describe the scope's
    // range and re-measure when they do not.
    state.runStatsDraft = { ...(state.runStatsDraft ?? {}), ...diffShape };
  }
}

/**
 * routeModelByDiffSize picks the run's model from the diff size.
 *
 * The decision is deterministic and cheap: the file and line counts
 * come from the diff shape the fetch stage measured, and the hunk
 * count comes from one local `git diff --unified=0`. No tokenizer
 * runs over the diff, and no model is asked anything.
 *
 * Fail-soft in every direction: no bands configured, no range, an
 * empty diff, a git failure, or a malformed table all leave the run
 * with the model it was configured with.
 */
async function routeModelByDiffSize(ctx: Ctx, deps: Deps, state: State): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_DIFF_SIZE_ROUTING)) return;
  const table = routingBandsFromEnv(deps.env ?? {});
  if (!table) return;
  // A dropped band is not a detail: the survivor becomes the
  // ceiling for every oversized diff, so the operator has to see
  // that the cap they wrote is not the one in effect. A table
  // whose every band was dropped is the same story with a
  // louder ending: nothing routes, and the operator has to know
  // that their table is the reason.
  for (const dropped of table.dropped) {
    deps.errlog("clone", "routing band dropped", {
      index: dropped.index,
      reason: dropped.reason,
    });
  }
  if (table.error) {
    deps.errlog("clone", "the routing table could not be read", {
      reason: table.error,
    });
  }
  if (table.bands.length === 0) {
    deps.errlog("clone", "no usable routing band; the model is not routed by size", {
      dropped: table.dropped.length,
    });
    return;
  }
  const range = reviewRange(ctx);
  if (!range) return;
  const draft = state.runStatsDraft ?? {};
  // The raw fields, not a coalesced zero: a measurement that was
  // never taken must reach the router as "unmeasured" and be
  // rejected there, not as a zero that fits the cheapest band.
  const files = draft.diffFiles;
  const insertions = draft.diffInsertions;
  const deletions = draft.diffDeletions;
  const changedLines =
    insertions === undefined || deletions === undefined ? undefined : insertions + deletions;
  if ((files ?? 0) === 0 && (changedLines ?? 0) === 0) {
    // An empty diff has no size to route on. The log line says so:
    // a measurement that failed and a diff with nothing in it are
    // the same input to the router, and an operator chasing "why
    // did nothing route" has to see which one it was.
    deps.log("clone", "the diff is empty; the model is not routed by size", {
      files: files ?? 0,
      changed_lines: changedLines ?? 0,
    });
    return;
  }
  const hunks = await countDiffHunks(deps.execFile, deps.paths.repoDir, range);
  if (hunks === null) {
    // The hunk count failed. Zero would satisfy every band's
    // hunk limit and route a large diff to the cheapest band, so
    // an unmeasured size routes nowhere: the run keeps the model
    // it was configured with.
    deps.errlog("clone", "hunk count failed; the model is not routed by size", {
      range,
    });
    return;
  }
  const decision = routeByDiffSize({ files, hunks, changedLines }, table.bands);
  if (!decision) {
    // The size was not fully measured. The router rejects it
    // rather than routing on a fiction.
    deps.errlog("clone", "the diff size was not fully measured; the model is not routed by size", {
      files: files ?? null,
      changed_lines: changedLines ?? null,
    });
    return;
  }
  if (decision.model === ctx.openrouterModel) {
    // The band names the model the run already uses. There is no
    // routing to report — the choice is the deployment's default,
    // and the run carries no routing decision.
    deps.log("clone", "model routing matched the configured model", {
      band: decision.band,
      model: decision.model,
    });
    return;
  }
  const previousModel = ctx.openrouterModel;
  ctx.openrouterModel = decision.model;
  state.routingDecision = {
    model: decision.model,
    band: decision.band,
    reason: decision.reason,
    files: files ?? 0,
    hunks,
    changedLines: changedLines ?? 0,
  };
  deps.log("clone", "model routed by diff size", {
    band: decision.band,
    model: decision.model,
    previous_model: previousModel,
    files,
    hunks,
    changedLines,
  });
  // The choice is a lens row, on the same channel the Decisions API
  // rows use: a routing decision is not a lens that ran.
  deps.decideLensTelemetry?.push(routingLensRow(decision));
}


function appendSummaryBlock(state: State, block: string): void {
  const summary = state.review?.summary ?? "";
  state.review = { ...state.review!, summary: `${summary}\n\n${block}` };
}

function appendSelectionCoverage(deps: Deps, state: State): void {
  if (!state.review?.summary) return;
  // BOOP-307: the CI-artifact gap is mechanical, not narrator-owned:
  // a zero-finding run takes the placeholder path and never sees the
  // prompt that carries the coverage gap.
  const ciNote = renderCiArtifactGapNote(state.ciArtifactUnavailableReason);
  if (ciNote && !state.review.summary.includes(CI_ARTIFACT_GAP_MARKER)) {
    appendSummaryBlock(state, ciNote);
  }
  const appendCoverage = (block: string): void => {
    if (hasSelectionFooter(state.review!.summary)) {
      deps.log("summary", "coverage footer already present; append skipped", {
        marker: SELECTION_FOOTER_MARKER,
      });
      return;
    }
    appendSummaryBlock(state, block);
  };
  if (state.selection) {
    const footer = renderSelectionFooter(state.selection);
    if (footer) appendCoverage(footer);
    return;
  }
  if (state.selectionDegradedReason) {
    appendCoverage(renderSelectionDegradedNote(state.selectionDegradedReason));
  }
}

function applyChunkCoverage(state: State): void {
  if (!state.review?.summary || !state.chunkCoverage) return;
  // BOOP-300: a chunked review states its chunk coverage. The
  // block has its own marker, so it can sit next to the
  // selection footer: the two answer different questions (which
  // files the selector skipped vs which files the chunking did
  // not reach).
  // The block states the coverage. Its effect on the merge signal is
  // derived in deriveReviewCoverage, not here, so the badge is set in
  // one place.
  const chunkBlock = renderChunkCoverage(state.chunkCoverage);
  if (chunkBlock && !hasChunkCoverage(state.review.summary)) {
    appendSummaryBlock(state, chunkBlock);
  }
}

// BOOP-471: demote the pre-existing findings' PRESENTATION, in place.
// The gate stamped them on the kept findings (never a removal — the
// narrator still saw them, so the benchmark's serialization-as-usual
// carries them); this stage moves each stamped finding out of the
// Findings table into the labeled "Pre-existing code" section, so the
// author reads it as a note, not a review finding for this diff. The
// append and the row surgery sit in the summary stage — after the
// narrator and the STE polisher have both run — for the same reason
// the coverage footer does: a block the polisher could rewrite or the
// placeholder path could lose is not a label the run can promise. The
// heading check keeps a retried summary stage from stacking the
// section, and re-running the row drop is a no-op (the rows are gone).
//
// Two edges keep a finding single-rendered and a row only dropped when
// the drop is attributable:
//   - a stamped finding whose inline the anchor resolver already
//     folded (unanchorable) renders in the fold section (BOOP-438)
//     and is skipped here — the fold's row drop already happened at
//     narrate. The fold section's wording is its own; the finding's
//     stamp still rides the kept finding into findings.json.
//   - a table row that does not resolve to a kept finding (the
//     boop-210-5 patched-row shape) is left alone — the surgery only
//     drops rows it can attribute, never a row it cannot.
function applyPreExistingDemotion(ctx: Ctx, state: State): void {
  const review = state.review;
  if (!review?.summary) return;
  const stamped = stampedWithIdFindings(state.findings);
  if (stamped.length === 0) return;
  // The one stamped definition (preexisting.ts): the section list and
  // the row-drop set derive from the same predicate the inlines stage's
  // posted-set filter reads, so the two stages cannot disagree because
  // one copy drifted (PR #835 review O1 + its round-2 note).
  const stampedIds = new Set(stamped.map((f) => f.id));
  // BOOP-438: the fold section already renders a stamped finding whose
  // inline was unanchorable. Skipping those here keeps every stamped
  // finding rendered exactly once.
  const foldRendered = new Set(
    (state.dedupeRecord || [])
      .filter((e) => e.method === "anchorless-fold")
      .map((e) => e.id),
  );
  const sectionFindings = stamped.filter((f) => !foldRendered.has(f.id));
  // Drop the stamped findings' table rows. A row names its finding
  // through the same positional label map the reconciler and the
  // narrate-stage routes read (narratorTagToCanonicalId); a row that
  // resolves to a stamped finding is dropped, and one that resolves to
  // nothing stays (doubt keeps).
  const labels: string[] = [];
  for (const line of review.summary.split("\n")) {
    const row = parseFindingsRow(line);
    if (!row) continue;
    const label = `${row.idPrefix}${row.idNumber}`;
    const canonical = narratorTagToCanonicalId(label, state.findings || []);
    if (canonical && stampedIds.has(canonical)) labels.push(label);
  }
  let summary = review.summary;
  if (labels.length > 0) {
    summary = dropFindingsRows(summary, {
      unanchored: labels.map((narratorId) => ({ path: "", line: 0, body: "", narratorId })),
      anchored: [],
    }).summary;
  }
  const block = renderPreExistingSection(sectionFindings, {
    stackBase: Boolean(ctx.scope?.stack),
  });
  if (block && !hasPreExistingSection(summary)) {
    summary = `${summary.trimEnd()}\n\n${block}`;
  }
  if (summary !== review.summary) {
    state.review = { ...review, summary };
  }
}

// #1366: ensure the runner-owned "Findings in earlier stack PRs" section
// survives placeholder summaries and the STE polisher (dedupe-guarded so
// a section already rendered by reconcileSummary is not stacked).
function applyEarlierStackSection(state: State): void {
  const review = state.review;
  if (!review?.summary) return;
  const ancestorFindings = ancestorAttributedFindings(state.findings);
  if (ancestorFindings.length === 0) return;
  const ancestorIds = ancestorAttributedIds(state.findings);
  const labels: string[] = [];
  for (const line of review.summary.split("\n")) {
    const row = parseFindingsRow(line);
    if (!row) continue;
    const label = `${row.idPrefix}${row.idNumber}`;
    const canonical = narratorTagToCanonicalId(label, state.findings || []);
    if (canonical && ancestorIds.has(canonical)) labels.push(label);
  }
  let summary = review.summary;
  if (labels.length > 0) {
    summary = dropFindingsRows(summary, {
      unanchored: labels.map((narratorId) => ({ path: "", line: 0, body: "", narratorId })),
      anchored: [],
    }).summary;
  }
  const block = renderEarlierStackSection(ancestorFindings);
  if (block && !hasEarlierStackSection(summary)) {
    summary = `${summary.trimEnd()}\n\n${block}`;
  }
  if (summary !== review.summary) {
    state.review = { ...review, summary };
  }
}

/**
 * applyPlanFallback states that the fallback ran (BOOP-1377).
 *
 * A review that ran the chunk partition and the skill dispatch is not
 * a planned review, and the reader has to be able to tell the two
 * apart. The block is appended here, after the narrator and the STE
 * polisher have run, for the same reason the coverage footer is: a
 * block the polisher could rewrite is not a label the run can
 * promise.
 */
function applyPlanFallback(state: State): void {
  if (!state.review?.summary || !state.planFallback) return;
  const block = renderPlanFallbackNote(state.planFallback);
  if (block && !hasPlanFallback(state.review.summary)) {
    appendSummaryBlock(state, block);
  }
}

/**
 * applyCoverageSection publishes the coverage the review claims
 * (BOOP-1379).
 *
 * The report was computed once, at narrate time, and rides on the
 * state. Here it becomes the runner-owned "Review coverage" section:
 * the units that ran, the question each one answered, the changed
 * ranges no unit read, and every concern no unit could settle.
 *
 * The section is appended here, after the narrator and the STE
 * polisher have run, for the same reason the coverage footer is: a
 * block the polisher could rewrite is not a label the run can promise.
 * The heading check keeps a retried summary stage from stacking the
 * section.
 */
function applyCoverageSection(state: State): void {
  const report = state.coverageReport;
  if (!report || !state.review?.summary) return;
  const lines = renderCoverageReport(report);
  if (lines.length === 0) return;
  const summary = appendCoverageSection(state.review.summary, lines);
  if (summary === state.review.summary) return;
  state.review = { ...state.review, summary };
}

function applyCoverageFooter(deps: Deps, state: State): void {
  // BOOP-297: append the deterministic coverage footer (what was not
  // reviewed and why) mechanically, after the narrator and the STE
  // polisher have both run. Doing it here — rather than asking the
  // narrator to write it — makes the footer deterministic and
  // available on every path, including the placeholder summary.
  // A degraded selection run (collector failed, no derivable range)
  // gets the degraded note instead, so a full-diff run can never
  // masquerade as a full-coverage one. The dedupe match
  // is anchored to the rendered blockquote line (hasSelectionFooter), so
  // narrator prose containing the bare marker cannot suppress the real
  // footer.
  if (!state.review?.summary) return;
  appendSelectionCoverage(deps, state);
  applyChunkCoverage(state);
  applyPlanFallback(state);
}

function applyPresentedSummary(state: State): ReturnType<typeof formatReviewAndVerdict> {
  // BOOP-<badges>: format the presented summary AFTER every upstream
  // reader (reconciler, attribution check, STE polish) has run on
  // the table form. The merge signal (confidence and verdict) is
  // derived here from the final findings, the carried blockers, and
  // the coverage the run recorded. The table becomes the badge list,
  // the verdict token is stripped (the badge replaces it), and emoji
  // is scrubbed.
  const { excludeIds, carried } = signalBlockers(state);
  const presented = formatReviewAndVerdict(
    state.review!.summary,
    state.findings || [],
    { coverage: deriveReviewCoverage(state), carried, excludeIds },
  );
  state.review = {
    ...state.review!,
    summary: presented.summary,
    confidence: presented.confidence,
  };
  return presented;
}

function buildReviewArtifacts(ctx: Ctx, deps: Deps, state: State): { artifacts: ReviewArtifacts; localMode: boolean } {
  // Artifact surfacing (2026-09-16 retro, action item 2): the
  // comment used to end at the git-hash footer with no pointer
  // to the run's evidence — per-lens stream digests, the
  // findings ledger, coverage, timing. Assemble what this run
  // can honestly reference; postReview renders it above the
  // footer hash. In K8s mode the bundle dir is pod-local and
  // stays null — the block then carries review id, lenses, and
  // the dashboard link only.
  const localMode = ctx.localReview === true;
  // The K8s-safety guarantee is a code guard, not an env
  // accident (2026-09-16 review, O2): gate both filesystem
  // fields on localMode. The env stays unset in production today,
  // but a deployment that wires stream sinks would otherwise
  // publish pod-internal absolute paths in a public PR comment —
  // the same unresolvable-pointer shape retro item 2 fixed.
  const bundleDir =
    localMode && deps.streamsDir
      ? path.dirname(path.dirname(deps.streamsDir))
      : null;
  return {
    localMode,
    artifacts: {
      reviewId: ctx.reviewId || null,
      bundleDir,
      streamsDir: localMode ? (deps.streamsDir || null) : null,
      lenses: (state.lensTelemetry || []).map((l) => l.lens).filter(Boolean),
      dashboardUrl: ctx.dashboardUrl || null,
    },
  };
}

// BOOP-1128: the reason stamped into `<!-- boop-review-degraded: ... -->`
// at post time. The receiver skips any summary carrying that marker as
// a delta anchor so a push after a degraded review covers everything
// the degraded run never actually reviewed. Any non-complete coverage
// yields a reason; the placeholder body's own text catches a fallback
// summary whose state did not record the failure.
function degradedReviewReason(state: State, coverage: ReviewCoverage): string | null {
  if (coverage !== "complete") {
    const failedExperts = realFailedExperts(state.failedExperts).length;
    if (failedExperts > 0) {
      return `${failedExperts} failed expert${failedExperts === 1 ? "" : "s"}`;
    }
    if (state.narrateFailed) return "narrate failed";
    if (state.classifierDegraded) return "classifier degraded";
    if (state.selectionDegradedReason) return "selection degraded";
    if ((state.coverageReport?.unreadRanges?.length ?? 0) > 0) return "unread changed ranges";
    return coverage === "failed" ? "review coverage failed" : "partial review coverage";
  }
  if (state.review?.summary.includes("could not run to completion")) {
    return "expert dispatch failed";
  }
  return null;
}

export async function summaryStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  if (!state.review || !state.octokit) {
    throw new Error("summaryStage: missing review or octokit (gate should have caught this)");
  }
  // The id requirement's visibility half (PR #835 review sf-idless): a
  // stamped finding without an id is invisible to both consumers — the
  // fail-open answer, the pre-BOOP-471 behavior — and it must not be a
  // quiet gap. The diagnostic sits beside the call, not inside it, so
  // the demotion stays a pure state transform with one job (PR #835
  // review round 4).
  reportIdlessFindings({
    errlog: deps.errlog,
    stage: "summary",
    scope: "stamped-idless",
    consequence: "the presentation demotion skips it",
    findings: state.findings,
  });
  applyPreExistingDemotion(ctx, state);
  applyEarlierStackSection(state);
  // The narrator's CONFIDENCE line is recorded for comparison only;
  // the posted badge and verdict come from the derived merge signal.
  const narratorConfidence = state.review.confidence;
  // What moved since the last review, and the blockers it carries.
  // Appended before the coverage footer so the footer stays last.
  const convergence = renderConvergenceBlock(
    state.priorFindingsSummary,
    signalBlockers(state).carried,
  );
  if (convergence) appendSummaryBlock(state, convergence);
  applyCoverageFooter(deps, state);
  applyCoverageSection(state);
  // BOOP-534 (#1044): evaluate the two-dimension verdict (ticket-completion
  // and code-correctness) and render it cleanly inside the single PR summary
  // comment before posting, then persist it keyed by (run_id, attempt).
  const reviewVerdict = await evaluateReviewVerdict(ctx, deps, state);
  state.reviewVerdict = reviewVerdict;
  if (!state.review.summary.includes(REVIEW_VERDICT_HEADING)) {
    appendSummaryBlock(state, renderReviewVerdictBlock(reviewVerdict));
  }
  const presented = applyPresentedSummary(state);
  const coverage = deriveReviewCoverage(state);
  deps.log("summary", MERGE_SIGNAL_DERIVED, {
    confidence: state.review.confidence,
    verdict: presented.verdict,
    narrator_confidence: narratorConfidence,
    open_blocking: presented.openBlocking,
    coverage,
  });
  // Compute the inline keys here so postReview can enforce
  // "summary may only reference inline findings" before
  // the inlines stage actually posts. The keys come from
  // the same source postInlineComments uses (the review's
  // inlineComments), so this is a synchronous preview of
  // what the inlines stage will land. The summary is
  // posted before the inlines (so the author sees the
  // summary first), but the placement check is local.
  const inlineKeys = new Set(
    computeInlineKeySet(state.review.inlineComments),
  );
  // BOOP-80: a Findings row the TL;DR severity gate appended is
  // runner-owned, not a narrator reference. Its path:line comes from
  // the ledger, so admit it to the inline-only placement check — the
  // same reason the Also-flagged section is exempt. Without this the
  // posted row would lose the location cell to a rule aimed at prose.
  for (const row of state.severityClaimRows || []) {
    if (
      typeof row.path === "string" &&
      row.path !== "" &&
      Number.isInteger(row.line) &&
      row.line > 0
    ) {
      inlineKeys.add(`${row.path}:${row.line}`);
    }
  }
  const { artifacts, localMode } = buildReviewArtifacts(ctx, deps, state);
  // #1367: pre-post head-SHA re-read for stacked PRs. Non-stacked PRs
  // make zero extra GitHub API calls. If any ancestor moved mid-flight
  // (after one retry inside the run deadline), withhold the summary and
  // inline comments and report clearly on the status comment and logs.
  const stackCheck = await verifyStackVectorBeforePost(ctx, deps, state);
  if (!stackCheck.ok) {
    state.stackVectorMoved = stackCheck;
    const detail = `Withheld review: computed against a moved stack base (${formatMovedAncestors(stackCheck.moved)}).`;
    deps.log("summary", "stack vector moved mid-flight; withholding review summary", {
      reason: stackCheck.reason,
      attempts: stackCheck.attempts,
      moved: stackCheck.moved,
    });
    await deps.postStatus("done", detail);
    return;
  }
  // BOOP-301: stamp the facts the next re-review's gate reads. Best-
  // effort by construction: a repo/ref failure yields null, the comment
  // still posts, and the next re-review reviews full.
  const checkpointMarker = await buildCheckpointMarker(ctx, deps);
  const summaryCommentId = await postReview(
    state.octokit,
    state.review.summary,
    ctx.reviewNumber,
    state.review.confidence,
    ctx,
    { log: deps.log, errlog: deps.errlog },
    inlineKeys,
    artifacts,
    checkpointMarker,
    presented.verdict,
    {
      findings: state.findings,
      degradedReason: degradedReviewReason(state, coverage),
      onLintReport: (report) => {
        state.summaryLint = report;
        if (report.gaps.length > 0) {
          state.coverageGaps = [...(state.coverageGaps || []), ...report.gaps];
          if (state.review?.coverageGaps) {
            state.review = {
              ...state.review,
              coverageGaps: [...state.review.coverageGaps, ...report.gaps],
            };
          }
        }
      },
    },
  );
  // The cleanup stage reads this to exclude the current summary
  // from "prior artifact" retirement.
  state.summaryCommentId = summaryCommentId;
  // BOOP-534 (#1044): best-effort persistence to run_verdicts keyed by
  // (run_id, attempt) so the console can project both dimensions.
  if (state.reviewVerdict) {
    await postRunVerdict(
      state.reviewVerdict,
      state.reviewAttempt?.attempt ?? 1,
      ctx,
      deps,
    );
  }
  deps.log("done", localMode
    ? "summary comment recorded (local mode; not posted to GitHub)"
    : "summary comment posted", {
    review_number: ctx.reviewNumber,
    confidence: state.review.confidence,
  });
}

export async function inlinesStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  if (!state.review || !state.octokit) {
    throw new Error("inlinesStage: missing review or octokit (gate should have caught this)");
  }
  // #1367: withhold inline comments when the stack vector moved mid-flight.
  if (!state.stackVectorMoved) {
    const stackCheck = await verifyStackVectorBeforePost(ctx, deps, state);
    if (!stackCheck.ok) {
      state.stackVectorMoved = stackCheck;
      const detail = `Withheld review: computed against a moved stack base (${formatMovedAncestors(stackCheck.moved)}).`;
      await deps.postStatus("done", detail);
    }
  }
  if (state.stackVectorMoved) {
    deps.log("inlines", "stack vector moved mid-flight; withholding inline comments", {
      reason: state.stackVectorMoved.reason,
      attempts: state.stackVectorMoved.attempts,
      moved: state.stackVectorMoved.moved,
    });
    state.inlinePostCounts = { posted: 0, skipped: 0, attempted: 0, unanchored: 0 };
    return;
  }
  // BOOP-94 decision 3: nothing today stops an expert from
  // copying a credential it read out of the diff into a posted
  // inline comment. The review still posts — bodies are redacted,
  // not the run failed — and the coverage gap is recorded.
  const scan = await scanForSecrets(
    (state.review.inlineComments || []).map((c, i) => ({
      id: c.narratorId || `inline-${i}`,
      expert: "inline",
      body: c.body,
    })),
    ctx,
    deps,
  );
  const inlineComments = state.review.inlineComments.map((c, i) => {
    const redacted = scan.findings.find((f) => f.id === (c.narratorId || `inline-${i}`));
    return redacted && redacted.body !== c.body ? { ...c, body: redacted.body } : c;
  });
  if (scan.redacted.length > 0) {
    state.coverageGaps = [...(state.coverageGaps || []), scan.gap!];
    deps.log("inlines", "redacted credential-shaped finding bodies", {
      count: scan.redacted.length,
    });
  }
  // BOOP-471: a pre-existing finding's inline does not post — the
  // summary demotes the finding to the labeled pre-existing note, and
  // posting a review comment at the same line would undo the demotion
  // the author reads. The review's own inlineComments list is
  // untouched: the benchmark's serializer reads it (serialization
  // as-usual — the findings file carries the demoted finding), and the
  // posted/attempted counts describe what the stage actually posted.
  // The match goes through the same stamped-id builder the summary
  // surgery uses (preexisting.ts, PR #835 review O1), so the two
  // stages cannot disagree about which finding was demoted; a comment
  // that names no finding (untagged, legacy output) posts — doubt
  // keeps.
  const stampedIds = preExistingStampedIds(state.findings);
  const ancestorIds = ancestorAttributedIds(state.findings);
  const withheldIds = new Set([...stampedIds, ...ancestorIds]);
  // The id requirement's visibility half (PR #835 review sf-idless): a
  // stamped finding without an id posts its inline (the fail-open
  // answer, decided deliberate in round 4 — the runner's own code
  // cannot produce this input) — logged, never silent.
  reportIdlessFindings({
    errlog: deps.errlog,
    stage: "inlines",
    scope: "stamped-idless",
    consequence: "its inline posts (fail open)",
    findings: state.findings,
  });
  const postable = withheldIds.size
    ? inlineComments.filter((c) => {
        const canonical = narratorTagToCanonicalId(c.narratorId, state.findings || []);
        return !(canonical && withheldIds.has(canonical));
      })
    : inlineComments;
  if (postable.length < inlineComments.length) {
    deps.log("inlines", "pre-existing or ancestor-stack findings' inlines not posted (summary note only)", {
      withheld: inlineComments.length - postable.length,
    });
  }
  const result = await postInlineComments(state.octokit, postable, ctx, {
    log: deps.log,
    errlog: deps.errlog,
  });
  // The checklist's "Post inline findings" row renders from what
  // actually landed, not the attempted count — duplicates are
  // skipped and individual posts can fail without failing the run.
  state.inlinePostCounts = {
    posted: result.posted,
    skipped: result.skipped,
    attempted: result.attempted,
    unanchored: state.unanchoredInlineCount ?? result.unanchored,
  };
  // BOOP-437: stamp each finding whose inline landed with its GitHub
  // review-comment id (fresh or dedup-skipped). The end-of-run findings
  // batch ships it as `posted_comment_id`; the receiver's thread map
  // joins it against the GraphQL thread listing's databaseId and caches
  // the pr_findings row's thread node id — the mapping a later run's
  // fixed verdict resolves the thread with. attachFindingCommentIds
  // never invents an id: findings with no landed inline keep none, and
  // the receiver's map skips them exactly as before.
  state.findings = attachFindingCommentIds(
    state.findings || [],
    result.commentIds,
  );
}

export async function cleanupStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  if (state.stackVectorMoved) {
    state.cleanup = null;
    return;
  }
  // The live ctx carries the status comment id the run created. The
  // raw ctx still has 0 there, so passing it to cleanup let the run
  // minimize its own status comment (the #668 regression).
  const liveCtx =
    typeof deps.currentCtx === "function" ? deps.currentCtx() : ctx;
  if (liveCtx.reviewNumber <= 1 || !liveCtx.botLogin) {
    state.cleanup = null;
    return;
  }
  if (!state.installationToken) {
    state.cleanup = null;
    return;
  }
  try {
    const cleanupFn =
      overrides.cleanupPriorReview || defaultCleanupPriorReview;
    const cleaned = await cleanupFn(state.installationToken, liveCtx, deps, {
      excludeCommentIds: [
        ...(liveCtx.statusCommentId ? [liveCtx.statusCommentId] : []),
        ...(state.summaryCommentId ? [state.summaryCommentId] : []),
        ...(state.fixCommentIds || []),
      ],
      excludeReviewId: liveCtx.reviewId || null,
      excludeHeadSha: liveCtx.prHeadSha || null,
    });
    state.cleanup = cleaned;
    if (cleaned.resolved > 0 || cleaned.minimized > 0) {
      deps.log("cleanup", "retired prior review artifacts", cleaned);
    } else {
      deps.log("cleanup", "no prior artifacts to retire");
    }
  } catch (err) {
    deps.log("cleanup", "prior-review cleanup failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    state.cleanup = { resolved: 0, minimized: 0, errors: 1 };
  }
}

