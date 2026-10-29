// Workflow stages.
//
// The runner today is one process that runs five macro steps in
// order (mint token, clone, sniff, summary, inlines, plus the
// re-review cleanup pass). This module pulls those steps into a
// data structure — STAGES — and a single `runStages` executor.
//
// The `sniff` macro-stage wraps a review sub-workflow. The
// sub-workflow is itself a list of sub-stages walked by
// runSubWorkflow. The sub-stages land incrementally:
//
//   - QUB-89: one placeholder sub-stage that calls the current
//     runNarrator, so the sub-workflow is structurally
//     present but behavior is unchanged.
//   - QUB-94: classify (identify PR type)
//   - QUB-95: dispatch + gather + narrate (parallel experts)
//   - QUB-96: meta-review (bounded re-pass)
//
// Each macro and sub stage has the same contract:
//
//   id          the workflow-internal name. Pinned by the
//               status-stage mapping and by the gate logic.
//   statusStage the status label that gets PATCHed to the GitHub
//               comment. null = silent. The user-visible surface
//               is pinned by QUB-93.
//   description short prose.
//   input       what the stage reads.
//   output      what the stage writes.
//   idempotent  whether re-running is safe. Drives QUB-92.
//   retryable   whether a gate failure or run-time error is
//               worth retrying. Default true; parse failure
//               and auth-style stages set false.
//   gate        async (state, ctx, deps) -> {ok: true} |
//               {ok: false, reason: "..."}. The executor
//               calls gate before run. A failed gate posts
//               "failed" and aborts the run (after retries,
//               see QUB-91).
//   run         async (ctx, deps, overrides, state) -> void.
//               Mutates state. Throwing aborts the run (after
//               retries if retryable).
//
// The executors (runStages, runSubWorkflow) walk the stage list
// with bounded retry: a failed gate or a thrown run retries up
// to N times with exponential backoff. The retry policy lives
// in deps (stageMaxAttempts, stageBackoffBaseMs,
// stageBackoffMaxMs) so a test can collapse it to one attempt
// and exercise the failure path immediately.

import { setTimeout as defaultSleep } from "node:timers/promises";
import path from "node:path";
import { prepareToolchainCaches, type CacheFs } from "./cache-prep.ts";
import { runAutoFixStage } from "./autofix.ts";
import { defaultClassify } from "./classify.ts";
import {
  defaultMetaReview,
  gather,
  mergeByExpert,
  pickExperts,
  placeholderNarrate,
  buildNarratorFailureReview,
  runExperts,
  EXPERT_POOL,
} from "./experts.ts";
import {
  buildCodeGraphBriefing,
  codeGraphAffected,
  codeGraphSync,
  codeGraphIndexPresent,
  codeGraphStatus,
} from "./codegraph.ts";
import { collectRepoShape, collectDiffShape } from "./run-stats.ts";
import {
  FLAG_AUTO_FIX,
  FLAG_CODE_GRAPH,
  FLAG_LEARNINGS,
  FLAG_MINED_RULES,
  FLAG_RELEVANCE_PROVENANCE,
  FLAG_RISK_AREAS,
  FLAG_CHUNKING,
  FLAG_DIFF_SIZE_ROUTING,
  FLAG_REVIEW_DEPTH,
  FLAG_LANGUAGE_RULES,
  FLAG_OBLIGATIONS,
  isEnabled,
} from "./flags.ts";
import {
  RULES_DIR,
  loadRuleCatalog,
  resolveRules,
} from "./rules/rules.ts";
import { runObligationsPass } from "./obligations.ts";
import {
  routeByDiffSize,
  routingLensRow,
} from "./model_routing.ts";
import {
  capDepth,
  depthExpertBudget,
  isRiskyPath,
  selectReviewDepth,
} from "./review_depth.ts";
import { routingBandsFromEnv } from "./agents_config.ts";
import {
  planChunks,
  chunkOptionsFromEnv,
  chunkTimeBudgetMs,
  hasChunkCoverage,
  renderChunkCoverage,
  type ChunkableFile,
  type ChunkPlan,
  type ReviewChunk,
} from "./chunking.ts";
import { mergeChunkOutcomes, type ChunkOutcome } from "./chunk_merge.ts";
import {
  fetchApprovedMinedRules,
  buildMinedRulesBlock,
  runMinedRulesMiner,
  postMinedRuleCandidate,
} from "./mined_rules.ts";
import {
  fetchRelevanceProvenance,
  provenanceKey,
  recordRunProvenance,
  type RelevanceProvenanceRecord,
} from "./relevance_provenance.ts";
import {
  fetchRiskAreasForRepo,
  areasTouchingPath,
  buildRiskAreaBlock,
  capRiskAreas,
  recordRunRiskAreas,
  type RiskAreaRecord,
} from "./risk_areas.ts";
import { changedLineRanges, countDiffHunks } from "./git.ts";
import {
  affectedTestsMessage,
  availableTestsMessage,
  loadSetupManifest,
  runSetup,
} from "./setup.ts";
import { fetchPriorSummary } from "./dashboard.ts";
import { stat as fsStat } from "node:fs/promises";
import { killFilter, detectTestGapClusters } from "./kill_filter.ts";
import {
  findBorderlineDrops,
  reviewBorderlineDrops,
} from "./decisions/backstops.ts";
import {
  isBotBump,
  scanForSecrets,
  checkAttribution,
  decideComplexityTier,
  COMPLEXITY_CEILINGS,
  decideStageVerdict,
} from "./decisions/new.ts";
import { isDecisionEnabled } from "./decisions/policy.ts";
import { stageKey, verdictKey, writeDurableStageState } from "./workflow_state.ts";
import { readDiffFingerprint } from "./classify.ts";
import { untrustedDelimiters } from "./prompt_parts.ts";
import { reviewRange, shortSha } from "./security.ts";
import { resolveDiffScope, scopeDepsFrom, scopeForRun, scopeRange } from "./diff_scope.ts";
import { reviewDelta } from "./git.ts";
import { escalateFindings } from "./rule_escalate.ts";
import { runStaticAnalysis } from "./static_analysis.ts";
import {
  reconcileSummary,
  extractSummaryRows,
  dropFindingsRows,
  parseNarratorTag,
  narratorTagToCanonicalId,
  appendAdjacentObservations,
  appendAlsoFlaggedSection,
  inlineRenderedCanonicalIds,
  OVERFLOW_MAX_ROWS,
} from "./summary_reconcile.ts";
import { formatReviewAndVerdict, unanchoredBullet } from "./summary_format.ts";
import {
  fetchDiffForAnchoring,
  readRepoFileText,
  resolveReviewAnchors,
} from "./line_anchor.ts";
import { rethrowIfPermanent402, runNarrator as defaultRunNarrator } from "./openrouter.ts";
import { lintReview, summarize as summarizeLint } from "./ste-lint.ts";
import { runSteLint as defaultRunSteLint } from "./ste-lint-runner.ts";
import {
  applyIgnoredSignal,
  buildPriorAdjudications,
  classifyPriorFindings,
  fetchAddressedSignal,
  fetchPriorFindings,
  readPriorFindingsFromMetaDir,
  renderPriorAdjudicationsBlock,
  renderPriorFindingsBlock,
  type PriorFindingInput,
} from "./prior_findings.ts";
import { walkthroughCoverageGaps } from "./walkthrough.ts";
import {
  buildLearningsBlock,
  buildLearningsToc,
  fetchRepoLearnings,
  LEARNINGS_MAX_LINES,
  seedLearningsFile,
  truncateAtLineBoundary,
} from "./learnings.ts";
import { runReflection as defaultRunReflection } from "./reflection.ts";
import {
  SELECTION_FOOTER_MARKER,
  hasSelectionFooter,
  renderSelectionBlock,
  renderSelectionDegradedNote,
  renderSelectionFooter,
} from "./selection.ts";
import { runSelection } from "./selection_collect.ts";
import {
  createReadCoverage,
  renderReadingCoverageNudge,
  unreadReviewedPaths,
} from "./reading_coverage.ts";
import {
  loadRepoContext,
  renderRepoContextBlock,
  repoContextUntrustedText,
} from "./repo_context.ts";
import {
  CI_ARTIFACT_GAP_MARKER,
  ciArtifactUntrustedText,
  loadCiArtifact,
  renderCiArtifactBlock,
  renderCiArtifactGapNote,
  resolveCiArtifactPath,
} from "./ci_artifact.ts";
import { collectCoChange, renderCoChangeBlock } from "./cochange.ts";
import {
  readNarrative,
  writeNarrative,
  generateNarrative,
  narrativeUntrustedText,
  renderNarrativeBlock,
} from "./pr_narrative.ts";
import {
  cleanupPriorReview as defaultCleanupPriorReview,
  makeOctokit,
  mintInstallationToken,
  postReview,
  postInlineComments,
  updateStatusChecklist,
  type ReviewArtifacts,
} from "./github.ts";
import {
  SKILLS,
  configureDispatchCeiling,
  dispatchCeiling,
} from "./experts/registry.ts";
import { type ChecklistUpdates } from "./checklist.ts";
import { inlineLocationKey } from "./github/markers.ts";
import { readSecretFile } from "./security.ts";
import {
  buildCheckpointMarker,
  checkpointEnabled,
  evaluateCheckpoint,
} from "./checkpoint.ts";
import {
  generateWalkthrough as defaultGenerateWalkthrough,
} from "./walkthrough.ts";
import { postStage as defaultPostStage, postRepoLearnings } from "./dashboard.ts";
import {
  applyVerdicts,
  defaultValidateFindings,
} from "./validate.ts";
import {
  adversaryEnabled,
  adversaryThreshold,
  applyAdversary,
  defaultAdversaryPass,
} from "./adversary.ts";
import { runTrapsPass } from "./adversary_traps.ts";
import type { AdversaryTrapResult } from "./adversary_traps.ts";
import { withStreamSink } from "./streams.ts";
import type {
  Ctx,
  DedupeRecordEntry,
  Deps,
  ExpertShared,
  Finding,
  FindingVerdict,
  GateResult,
  InlineComment,
  LensTelemetry,
  Overrides,
  Review,
  State,
  Stage,
  OverflowRow,
} from "../types.ts";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BACKOFF_BASE_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 30000;

type MacroStageId =
  | "handshake"
  | "fetch"
  | "sniff"
  | "summary"
  | "inlines"
  | "fix"
  | "cleanup";

type SubStageId =
  | "checkpoint"
  | "scope"
  | "select"
  | "repo-context"
  | "ci-artifact"
  | "rules"
  | "pr-narrative"
  | "walkthrough"
  | "code-graph"
  | "learnings"
  | "mined-rules"
  | "risk-areas"
  | "classify"
  | "prior-adjudications"
  | "dispatch"
  | "gather"
  | "obligations"
  | "kill-filter"
  | "prior-findings"
  | "relevance-provenance"
  | "meta-review"
  | "adversary"
  | "adversary-traps"
  | "narrate"
  | "ste-lint-mechanical"
  | "static-analysis"
  | "ste-lint-polisher"
  | "reflection"
  | "mined-rules-miner"
  | "record-provenance"
  | "record-risk-areas";

export const STAGES: readonly Stage<MacroStageId>[] = [
  {
    id: "handshake",
    statusStage: "auth",
    description:
      "Read the GitHub App private key + OpenRouter API key, mint an installation token, build the Octokit instance.",
    input: "ctx, mounted secret files",
    output:
      "state.installationToken, state.openrouterApiKey, state.octokit",
    idempotent: false,
    retryable: false,
    failureMode: "closed",
    gate: openGate,
    run: handshakeStage,
  },
  {
    id: "fetch",
    statusStage: "clone",
    description:
      "Clone the PR at the head SHA into /work/repo, with the installation token via a short-lived netrc + gitconfig.",
    input: "ctx, state.octokit (for the token)",
    output: "/work/repo populated at PR_HEAD_SHA",
    idempotent: false,
    retryable: true,
    failureMode: "closed",
    gate: fetchGate,
    run: fetchStage,
  },
  {
    id: "sniff",
    statusStage: "review",
    description:
      "Run the review sub-workflow. Today a single sub-stage (sniff-legacy) that calls the existing runNarrator; QUB-94 through QUB-96 expand it into classify / dispatch / gather / meta-review / narrate.",
    input: "ctx, state.openrouterApiKey, /work/repo",
    output: "state.review (and state.findings, state.classification as the sub-stages land)",
    idempotent: false,
    retryable: true,
    failureMode: "closed",
    gate: openGate,
    run: sniffStage,
  },
  {
    id: "summary",
    statusStage: null,
    description:
      "Post the summary as a single PR comment with the head-SHA marker for re-review diffing.",
    input: "state.review.summary, state.review.confidence, ctx",
    output: "a new PR comment with the summary + head-SHA marker",
    idempotent: false,
    retryable: false,
    failureMode: "closed",
    gate: summaryGate,
    run: summaryStage,
  },
  {
    id: "inlines",
    statusStage: null,
    description:
      "Post each line-specific comment as a review comment on the diff.",
    input: "state.review.inlineComments, ctx, state.octokit",
    output: "N review comments on the PR",
    idempotent: false,
    retryable: true,
    failureMode: "closed",
    gate: inlinesGate,
    run: inlinesStage,
  },
  {
    id: "fix",
    statusStage: null,
    // BOOP-157: gated on the `auto_fix` feature flag; flag off the
    // stage logs one skip line and the pipeline is byte-identical to
    // pre-wave runs. No status emoji — the STATUS contract between
    // receiver and runner stays untouched in v1.
    description:
      "Auto-fix pass (auto_fix flag): select the mechanical findings, run the fixer agent loop against the working tree inside the BOOP_AUTOFIX_* budget slice, then commit + push the bounded diff as the bot and post the fix summary. Skipped entirely when the flag is off; silence (no fixable findings, no diff) is a correct outcome.",
    input: "ctx.featureFlags, ctx.autofix*, state.findings, /work/repo",
    output:
      "a pushed fix commit + one fix-summary comment (or a skip comment / nothing, per BOOP-161's skip table)",
    idempotent: false,
    // Fail-soft by contract (BOOP-160): any throw inside the loop
    // becomes an errlog + a structured report, never a run failure.
    // No retry — the iteration cap is the retry.
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: fixStage,
  },
  {
    id: "cleanup",
    statusStage: null,
    description:
      "On re-reviews with a known bot login, resolve outdated Boop review threads and minimize prior Boop issue comments so the PR thread is dominated by the active review. Excludes the current run's own artifacts (status comment, summary, fix comments, inline threads) by comment id and review-id marker: cleanup retires PRIOR reviews only, never the review it just posted (the #668 regression). Skipped on the first review and when botLogin is unset.",
    input: "state.installationToken, ctx, state.botLogin, state.summaryCommentId, state.fixCommentIds",
    output: "state.cleanup = { resolved, minimized, errors } (or null on skip)",
    idempotent: true,
    retryable: true,
    failureMode: "closed",
    gate: cleanupGate,
    run: cleanupStage,
  },
] as const satisfies readonly Stage[];

export const REVIEW_SUB_STAGES: readonly Stage<SubStageId>[] = [
  {
    id: "checkpoint",
    statusStage: null,
    description:
      "BOOP-301: decide whether this re-review may narrow to previousHead...head. Fail-closed: the previous head must be an ancestor of the new head, differ from it, the base ref and its merge-base must be unchanged, and the config fingerprint (model set, resolved skills + ceiling, prompt version) must match the prior summary's checkpoint marker. Any doubt sets ctx.checkpointAllowsNarrowing=false, and every range consumer reviews full.",
    input: "ctx.reviewNumber, ctx.previousHeadSha, ctx.prBaseRef, /work/repo, prior summary comment",
    output: "ctx.checkpointAllowsNarrowing",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: checkpointSubStage,
  },
  {
    id: "scope",
    statusStage: null,
    description:
      "BOOP-358: establish the run's review scope — the diff range and the authoritative changed-file set — before anything is reviewed. The scope is resolved from the three-dot range; a base that cannot be established refuses the run with a non-retryable error rather than widening the file set. Runs after the checkpoint gate, so a re-review the gate permitted to narrow is scoped to the delta.",
    input: "ctx.prBaseRef, ctx.prHeadSha, ctx.checkpointAllowsNarrowing, ctx.prOwner, ctx.prRepo, ctx.prNumber, /work/repo, state.octokit",
    output: "ctx.scope",
    idempotent: true,
    retryable: false,
    failureMode: "closed",
    gate: openGate,
    run: scopeSubStage,
  },
  {
    id: "select",
    statusStage: null,
    description:
      "BOOP-297: deterministically choose which changed files this review covers, before any LLM call. Reads the diff metadata (numstat + name-status) over the review range, runs the pure selector, records the decisions on state.selection, and renders the scope block the walkthrough + narrator prompts consume. Fail-soft: any collector error leaves selection unset and the review proceeds with the whole diff.",
    input: "ctx.diffRange, repoDirFor(ctx, deps), deps.execFile, .boop/review.yaml, deps.env",
    output: "state.selection; ctx.reviewScopeBlock",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: selectSubStage,
  },
  {
    id: "repo-context",
    statusStage: null,
    description:
      "BOOP-306: read the repository's own AGENTS.md and its skill files (nested SKILL.md files and the .boop skills directory) and render a capped DATA block the walkthrough, experts, and narrator consume. A missing file is a no-op; prompt-injection containment is the block's explicit untrusted header. The block itself is rendered by the walkthrough stage, which settles the prompt's one marker pair.",
    input: "repoDirFor(ctx, deps), deps.fs, deps.execFile",
    output: "state.repoContext",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: repoContextSubStage,
  },
  {
    id: "ci-artifact",
    statusStage: null,
    description:
      "BOOP-307: read the repo-relative CI artifact named by BOOP_CI_ARTIFACT_PATH and render it as clearly delimited untrusted data for the experts and narrator. A missing path, missing file, or unreadable file is a no-op; the block cannot change role, schema, or instructions. The block itself is rendered by the walkthrough stage, which settles the prompt's one marker pair.",
    input: "ctx.ciArtifactPath, repoDirFor(ctx, deps), deps.fs",
    output: "state.ciArtifact",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: ciArtifactSubStage,
  },
  {
    id: "rules",
    statusStage: null,
    description:
      "BOOP-305: read the per-language rule catalog from the runner-config mount and resolve it against the selected files, so every expert carries the checklist for the language of the file it reviews. The rules are a separate layer from the skill catalog: a skill is a lens the model dispatches, a rule is a checklist merged into a lens's prompt. Flag-gated; a silent no-op when the flag is off, when the rules directory is unreadable, or when selection did not run.",
    input: "ctx.featureFlags, deps.paths.configSrc, deps.fs, state.selection.reviewedPaths",
    output: "state.ruleCatalog; ctx.ruleBindings",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: rulesSubStage,
  },
  {
    id: "pr-narrative",
    statusStage: null,
    description:
      "Load or author the PR grounding narrative (BOOP-PR-META). Reuses the narrative verbatim when the head SHA is unchanged; amends it when the head moved; authors it on first review. Local flow reads the meta dir; production (BOOP-124) reads the PR's latest pr_summaries row back from the receiver and reuses or amends that. Sets state.prNarrative + ctx.prNarrativeBlock so walkthrough, experts, and narrator all start from the same analysis base. No-op when neither source has prior context.",
    input: "ctx.prMetaDir | dashboardUrl, ctx.prHeadSha, state.openrouterApiKey, /work/repo",
    output: "state.prNarrative",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: apiKeyGate,
    run: prNarrativeSubStage,
  },
  {
    id: "walkthrough",
    statusStage: null,
    description:
      "Generate a human-readable walkthrough of the PR (what it does, in 10-20 sentences). Every expert consumes the walkthrough as shared context. Failure here is non-fatal: experts fall back to reading the diff directly.",
    input: "ctx (diff range, paths, head SHA), state.openrouterApiKey",
    output: "state.walkthrough = string; state.walkthroughTelemetry = telemetry; ctx.repoContextBlock; ctx.ciArtifactBlock; ctx.prNarrativeBlock",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: apiKeyGate,
    run: walkthroughSubStage,
  },
  {
    id: "code-graph",
    statusStage: null,
    description:
      "Render the structural context for the changed symbols (callers, callees, blast radius) from the CodeGraph index into ctx.codeGraphBlock. Decides in `run`, never in the gate — a gate failure marks the whole run parseFailed, so the `code_graph` flag and a present index are both checked in the run body: flag-off runs are silent and a missing index logs its skip. Counts and paths only — no source — because the block is prepended to three expert prompts plus the narrator's.",
    input: "ctx.featureFlags, repoDirFor(ctx, deps), ctx.scope, deps.execFile, deps.fs",
    output:
      "state.codeGraphBriefing; ctx.codeGraphBlock; ctx.coChangeBlock; state.affectedTests; state.codeGraphStats",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: codeGraphSubStage,
  },
  {
    id: "learnings",
    statusStage: null,
    description:
      "Read this repository's rolling learnings document from the receiver and render its heading TOC into ctx.learningsBlock. The body is NEVER inlined — the TOC is the whole point, because it keeps the context cost flat no matter how long the document grows. Gated on the `learnings` feature flag; silent no-op otherwise.",
    input: "ctx.featureFlags, ctx.learningsFile, ctx.dashboardUrl, ctx.dashboardToken",
    output: "state.learnings, ctx.learningsBlock, ctx.learningsAvailable",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: learningsSubStage,
  },
  {
    id: "mined-rules",
    statusStage: null,
    description:
      "BOOP-324: read the tenant's approved mined rules from the receiver and render them into ctx.minedRulesBlock. Rules are markdown lenses extracted from prior fixes. Gated on the `mined_rules` feature flag; silent no-op otherwise.",
    input: "ctx.featureFlags, ctx.dashboardUrl, ctx.dashboardToken",
    output: "state.minedRules, ctx.minedRulesBlock",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: minedRulesSubStage,
  },
  {
    id: "risk-areas",
    statusStage: null,
    description:
      "BOOP-326: find risk areas touching the current change and render them into ctx.riskAreasBlock. Risk areas are code locations where bugs were fixed in prior PRs. The match is a line OVERLAP against the changed ranges, not a path comparison: an area recorded at lines 10-14 fires for an edit at line 12 and not for an edit at line 200 of the same file. With no diff range the stage shows nothing — it fails closed. Gated on the `risk_areas` feature flag; silent no-op otherwise.",
    input: "ctx.featureFlags, ctx.prOwner, ctx.prRepo, ctx.diffRange, ctx.dashboardUrl, ctx.dashboardToken, deps.execFile, repoDirFor(ctx, deps)",
    output: "state.riskAreas, ctx.riskAreasBlock",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: riskAreasSubStage,
  },
  {
    id: "classify",
    statusStage: null,
    description:
      "Identify the PR type (bug fix, feature, refactor, docs, test-only, infra) to drive the expert selection in dispatch.",
    input: "ctx, state.openrouterApiKey, /work/repo",
    output: "state.classification = { type, confidence }",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: apiKeyGate,
    run: classifySubStage,
  },
  {
    id: "prior-adjudications",
    statusStage: null,
    description:
      "BOOP-68: classify the prior run's findings (fixed / still-open / not-verifiable) BEFORE the experts run — seeded from the local run index on a first review with a meta dir, fetched from the receiver's prior-findings endpoint on a re-review. The narrate stage's triage block reads the same state fields, so classifying once here feeds both consumers and the classification runs exactly once per run. The expert-facing block (priorAdjudicationsBlock) carries the prior run's original verdict text plus verified non-issue rows (kind: \"non-issue\") as \"already verified\"; the defect rows keep the narrator's triage and the classification POST unchanged. Fail-open: a failed lookup degrades to no prior context, never a failed review.",
    input:
      "ctx (reviewNumber, reviewId, prMetaDir, prHeadSha, dashboard URL/token)",
    output:
      "state.priorFindings, state.priorFindingsSummary, state.priorAdjudicationsBlock",
    idempotent: true,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: priorAdjudicationsSubStage,
  },
  {
    id: "dispatch",
    statusStage: null,
    description:
      "Pick the experts for this PR type and run them in parallel. Each expert is an independent OpenRouter SDK call with the lens file as system prompt and the walkthrough + diff as user message. The expert prompt reads the prior adjudications (ctx.priorAdjudicationsBlock, classified by the prior-adjudications stage) so a re-review cites settled ground instead of re-deriving it. A single expert failure rejects the whole dispatch; the workflow retry machinery re-attempts.",
    input: "state.walkthrough, state.classification",
    output: "state.findings = [Finding, ...]",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: dispatchSubStage,
  },
  {
    id: "gather",
    statusStage: null,
    description:
      "De-duplicate and flatten the expert findings into a single list the meta-reviewer + narrator can consume.",
    input: "state.findings",
    output: "state.findings (de-duped in place)",
    idempotent: true,
    retryable: true,
    failureMode: "closed",
    gate: openGate,
    run: gatherSubStage,
  },
  {
    id: "obligations",
    statusStage: null,
    description:
      "BOOP-319: enumerate the change's cross-location reliance triples (where / reliesOn / property) and check each one with a small verifier that must physically read both ends. A violated obligation becomes a finding. Bounded (a cap on the triples and on the verifiers) and fail-open: any failure yields nothing and the review proceeds. Flag-gated; a silent no-op when the flag is off.",
    input: "ctx.featureFlags, ctx.diffRange, deps.paths.repoDir, deps.fs, deps.execFile, state.findings",
    output: "state.findings (plus the obligation findings)",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: obligationsSubStage,
  },
  {
    id: "static-analysis",
    statusStage: null,
    description:
      "BOOP-363: deterministic static-analysis pass using the repo's own tsc / eslint / oxlint toolchain on the changed files (ctx.scope.changedFiles). Project-aware tsc against the nearest tsconfig; classifier-free, budget-bounded, fail-soft. No LLM call; no skill catalog change (ADR-RETRO-C-02). Silent no-op when no toolchain is detected.",
    input: "ctx.scope, deps.paths.repoDir, deps.fs, deps.execFile",
    output: "state.findings (static-analysis findings appended)",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: staticAnalysisSubStage,
  },
  {
    id: "kill-filter",
    statusStage: null,
    description:
      "Mechanical pre-narrate gate. Drops orphan findings (no path:line) and underweight bodies (< 5 words). Survivors carry posted=true; rejections carry posted=false + rejected_reason. The runner POSTs both groups to the receiver so the dashboard's kill-filter ratio panel can compute emitted/kept per lens.",
    input: "state.findings (post-gather)",
    output: "state.findings (kill-filtered), state.rejectedFindings",
    idempotent: true,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: killFilterSubStage,
  },
  {
    id: "prior-findings",
    statusStage: null,
    description:
      "BOOP-318: read the tenant's repeatedly-ignored lenses (addressed-signal) and cap non-hard findings from them at optional. Runs after the kill filter because the signal caps the kept findings; the narrate stage re-applies it to anything meta-review or the adversary pass merged later. The classification half of this stage moved to the prior-adjudications stage (BOOP-68), which runs before dispatch so the expert panel can read the prior adjudications.",
    input:
      "ctx (dashboard URL/token), state.findings, GET /api/runs/{id}/addressed-signal",
    output: "state.addressedSignal (re-applied at narrate)",
    idempotent: true,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: priorFindingsSubStage,
  },
  {
    id: "relevance-provenance",
    statusStage: null,
    description:
      "BOOP-325: read the team's prior verdict on each finding's semantic key from the receiver, and hand the per-finding map to the validator. The key is lens | path | normalized title, so a finding that moved down the file still matches the row the team decided on. Runs BEFORE meta-review because the validator is the consumer: a finding the team already rejected must be challenged with that fact in hand, not after the verdict is in. Gated on the `relevance_provenance` feature flag; silent no-op otherwise.",
    input: "ctx.featureFlags, ctx.dashboardUrl, ctx.dashboardToken, state.findings",
    output: "state.provenanceByFindingId",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: relevanceProvenanceSubStage,
  },
  {
    id: "meta-review",
    statusStage: null,
    description:
      "Scan the gathered findings for things that 'stick out as potentially wrong' (false positives, contradictions, missing context). If anything sticks out, request a bounded re-pass of the specific experts that produced those findings. Bounded to one re-pass per run.",
    input: "state.findings, state.classification",
    output: "state.findings (with re-passed expert findings replaced in place)",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: metaReviewSubStage,
  },
  {
    id: "adversary",
    statusStage: null,
    description:
      "BOOP-317: an independent skeptical pass after meta-review. Each finding is challenged against its deterministic ground truth; a challenged finding may be dropped or downgraded with a recorded reason. AI-generated PRs (co-author trailers / generated-with markers) lower the drop threshold. Fail-open: a failed request, missing answer, or disabled switch keeps every finding. Switchable via BOOP_ADVERSARY_ENABLED or BOOP_DECISION_ADVERSARY.",
    input: "state.findings, ctx (title/body/range), /work/repo",
    output: "state.findings (drops moved to state.rejectedFindings), state.adversarySummary",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: adversarySubStage,
  },
  {
    id: "adversary-traps",
    statusStage: null,
    description:
      "BOOP-380: the adversary pass's additive half. One bounded LLM call looks for a hidden trap the first pass missed and may emit at most TRAPS_MAX_FINDINGS findings. Candidates are deduped against the kept findings without model calls (same path AND overlapping normalized snippet OR equal normalized title — the maintainer-settled rule) and re-enter the pipeline through the mechanical kill filter re-gate, so a trap meets the same gates every finding meets. Survivors carry their recorded source (the adversary-trap lens, an in-run stamp, and a body note). Fail-open: a failed, disabled, or empty pass changes nothing. Shares the adversary pass's switches (BOOP_ADVERSARY_ENABLED, BOOP_DECISION_ADVERSARY, BOOP_DECISIONS_ENABLED).",
    input: "state.findings, ctx (range/repo), deps.env (adversary switches)",
    output:
      "state.findings (traps appended), state.rejectedFindings (re-gate deaths), state.adversaryTrapSummary",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: adversaryTrapsSubStage,
  },
  {
    id: "narrate",
    statusStage: null,
    description:
      "Produce the cohesive summary + inline-comment set from the (possibly re-reviewed) findings. The output shape is identical to the single-LLM-call path so the downstream summary + inlines stages are unaffected. BOOP-361: the reconciliation pass receives the scope's changed-file set (ctx.scope.changedFiles) and moves any finding whose path sits outside it out of the Findings table into the tier-less Adjacent observations section, so tiering never outranks relevance.",
    input: "state.findings, ctx, /work/repo",
    output: "state.review = { summary, inlineComments, confidence, telemetry }",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: narrateSubStage,
  },
  {
    id: "ste-lint-mechanical",
    statusStage: null,
    description:
      "Run the mechanical STE linter (apps/runner/src/lib/ste-lint.ts) against the narrator's review. Records the report + drift count on state so the polisher stage and the dashboard can read them. No LLM call; deterministic. Always runs when a review was produced.",
    input: "state.review",
    output: "state.steDriftReport, state.steDriftCount",
    idempotent: true,
    retryable: true,
    failureMode: "forward",
    gate: steLintMechanicalGate,
    run: steLintMechanicalSubStage,
  },
  {
    id: "ste-lint-polisher",
    statusStage: null,
    description:
      "Drive the dedicated STE polisher agent (apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md) in an adaptive loop until the drift count is at or below ctx.steMaxDrift, the loop plateaus (no improvement across two iterations), or the iteration budget is exhausted. On budget exhaustion the runner keeps the best draft seen so far. Skipped entirely when steLintEnabled=false or the mechanical report is already under the threshold.",
    input: "state.review, state.steDriftReport, ctx.steMaxDrift, ctx.steMaxIterations",
    output: "state.review (replaced when the polisher improves it), state.stePolisherIterations, state.stePolisherFinalDrift",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: steLintPolisherGate,
    run: steLintPolisherSubStage,
  },
  {
    id: "reflection",
    statusStage: null,
    description:
      "Run the end-of-run reflection turn over the finished review: one LLM call whose only job is to edit the repository's learnings document in place through a path-pinned reader + writer. The runner compares the bytes against what it seeded and POSTs only when they differ, quoting the revision the read was taken at so a concurrent run's curation wins rather than being overwritten. Skipped entirely when the `learnings` flag is off or no document was seeded.",
    input: "state.review, state.findings, state.learnings, ctx.learningsFile",
    output: "state.reflectionTelemetry; the receiver's repo_learnings row",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: reflectionSubStage,
  },
  {
    id: "mined-rules-miner",
    statusStage: null,
    description:
      "BOOP-324: the rule miner analyzes addressed findings and proposes candidate rules. Runs at end-of-run after reflection. Gated on the `mined_rules` feature flag; silent no-op otherwise.",
    input: "state.findings, state.review, ctx.dashboardUrl, ctx.dashboardToken",
    output: "state.minedRuleCandidates (written to receiver)",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: minedRulesMinerSubStage,
  },
  {
    id: "record-provenance",
    statusStage: null,
    description:
      "BOOP-325: record the team's verdict on each finding as relevance provenance. Runs at end-of-run after reflection. Gated on the `relevance_provenance` feature flag; silent no-op otherwise.",
    input: "state.findings, ctx.dashboardUrl, ctx.dashboardToken",
    output: "provenance records written to receiver",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: recordProvenanceSubStage,
  },
  {
    id: "record-risk-areas",
    statusStage: null,
    description:
      "BOOP-326: record risk areas for findings that were posted, confirmed by the validator, and located. Runs at end-of-run after reflection. Gated on the `risk_areas` feature flag; silent no-op otherwise.",
    input: "state.findings, ctx.prOwner, ctx.prRepo, ctx.prNumber, ctx.dashboardUrl, ctx.dashboardToken",
    output: "risk area records written to receiver",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: recordRiskAreasSubStage,
  },
] as const satisfies readonly Stage[];

/**
 * recordStageVerdict asks the decisions API whether a stage finished
 * its work, and records the answer.
 *
 * The gate's answer is the default: the stage ran and the gate
 * accepted it, so the verdict is "complete". The decision can record
 * a different one, but only when its switch is on — and the switch is
 * off by default, so a run without it issues no request and every
 * stage keeps the verdict the gate gave it.
 */
async function recordStageVerdict(
  stage: Stage,
  ctx: Ctx,
  deps: Deps,
  state: State,
  // The macro stage the verdict is keyed under, or null for a macro
  // stage. The caller holds it, so the key is checkable at the call
  // site instead of read back off a field only one caller sets.
  macroId: string | null,
): Promise<void> {
  const verdict = await decideStageVerdict(
    {
      stageId: stage.id,
      intent: intentLine(stage),
      outcome: stageOutcome(stage, state, ctx),
    },
    ctx,
    deps,
  );
  if (!verdict) return;
  // The key convention is the one the attempt map uses: a macro stage
  // by its id, a sub-stage by the macro stage it lives in. Two maps on
  // the same state must not use two conventions.
  const key = verdictKey(stage.id, macroId);
  state.stageVerdicts = state.stageVerdicts || {};
  state.stageVerdicts[key] = verdict;
}

/**
 * intentLine is what the stage was asked to do, in one line.
 *
 * A stage's description is a specification of three to six sentences.
 * The prompt splices the intent into "was asked to ${intent}.", so a
 * paragraph there is a paragraph the model reads before it answers.
 * The first sentence is the ask.
 */
function intentLine(stage: Stage): string {
  // A stage in the test seam can carry no description at all.
  const description = (stage.description || "").trim();
  if (!description) return stage.id;
  const sentence = description.split(/(?<=\.)\s+/)[0] ?? description;
  return sentence.length > 0 ? sentence : stage.id;
}

/**
 * stageOutcome is the one line the decision reads about what a stage
 * produced. It names the count when the stage produced something
 * countable, because a decision with nothing to read has nothing to
 * judge.
 */
type StageOutcomeDetails = {
  failedExperts: number;
  degraded: string;
};

type StageOutcomeDescriber = (
  state: State,
  ctx: Ctx,
  details: StageOutcomeDetails,
) => string;

function findingsCount(state: State): number {
  return state.findings?.length ?? 0;
}

function describeNarrate(
  state: State,
  _ctx: Ctx,
  { degraded }: StageOutcomeDetails,
): string {
  const review = state.review;
  if (!review) return "no review was produced";
  const summaryLength = (review.summary ?? "").length;
  const inlineCount = review.inlineComments?.length ?? 0;
  return `a review of ${summaryLength} characters with ${inlineCount} inline comments${degraded}`;
}

function describeDispatch(
  state: State,
  _ctx: Ctx,
  { failedExperts }: StageOutcomeDetails,
): string {
  const findings = findingsCount(state);
  return failedExperts > 0
    ? `${findings} findings from ${failedExperts} failed experts`
    : `${findings} findings`;
}

function describeSelect(state: State): string {
  if (!state.selection) return "no file selection was recorded";
  const reviewed = state.selection.reviewedPaths?.length ?? 0;
  const excluded = state.selection.excludedDecisions?.length ?? 0;
  return `${reviewed} files reviewed, ${excluded} excluded`;
}

function describeCleanup(state: State): string {
  if (!state.cleanup) return "no prior artifacts were cleaned up";
  return `${state.cleanup.resolved ?? 0} prior artifacts were resolved, ${state.cleanup.minimized ?? 0} minimized`;
}

function describeCheckpoint(_state: State, ctx: Ctx): string {
  return ctx.checkpointAllowsNarrowing === true
    ? "the review covers the delta since the previous head"
    : "the review covers the whole diff";
}

function describeWalkthrough(state: State): string {
  return state.walkthrough
    ? `a walkthrough of ${state.walkthrough.length} characters`
    : "no walkthrough was produced";
}

function describeReflection(state: State): string {
  return state.learnings
    ? "the learnings document was updated"
    : "no learnings document was updated";
}

// One describer per stage whose output the decision can read. A stage
// with no describer ran but keeps nothing the decision can inspect.
const STAGE_OUTCOMES: Record<string, StageOutcomeDescriber> = {
  narrate: describeNarrate,
  dispatch: describeDispatch,
  gather: (state) => `${findingsCount(state)} findings after de-duplication`,
  "kill-filter": (state) =>
    `${findingsCount(state)} findings kept, ${state.rejectedFindings?.length ?? 0} rejected`,
  "meta-review": (state) =>
    `${findingsCount(state)} findings after the challenge loop`,
  adversary: (state) =>
    `${findingsCount(state)} findings after the adversarial pass`,
  "adversary-traps": (state) =>
    `${findingsCount(state)} findings after the trap pass`,
  checkpoint: describeCheckpoint,
  select: describeSelect,
  walkthrough: describeWalkthrough,
  reflection: describeReflection,
  cleanup: describeCleanup,
};

function stageOutcome(stage: Stage, state: State, ctx: Ctx): string {
  // The line states what the stage produced, never the answer: a
  // decision that is told the answer is not judging the stage.
  const failedExperts = state.failedExperts?.length ?? 0;
  const degraded =
    failedExperts > 0 ? ` with ${failedExperts} failed experts upstream` : "";
  const describe = STAGE_OUTCOMES[stage.id];
  if (describe) return describe(state, ctx, { failedExperts, degraded });
  // The stage ran and the runner keeps nothing the decision can
  // read. Saying so is the truth; claiming it produced no output
  // would not be, and neither would claiming a side effect the
  // runner never checks.
  return `the stage ran; its output is not kept on the run's state${degraded}`;
}

export function statusStageFor(id: string): string | null {
  const stage = STAGES.find((s) => s.id === id);
  return stage ? stage.statusStage : null;
}

/**
 * ResolvedRetrigger is where a retrigger's cascade starts.
 *
 * The four answers are distinct on purpose. "none" is no retrigger
 * at all, and "unknown" is a retrigger that names a stage this
 * runner does not have. Collapsing the second into the first is how a
 * typo ended up posting the duplicate-detection abort: the run read
 * the request as "no retrigger", found the prior pod's state, and
 * refused to review.
 */
export type ResolvedRetrigger =
  | { kind: "none" }
  | { kind: "unknown"; field: "stage" | "scope"; name: string }
  | { kind: "macro"; macro: string }
  | { kind: "sub"; macro: string; sub: string };

/**
 * macroCascadeStage is the macro stage a resolved retrigger cascades
 * from, or undefined when there is no retrigger.
 */
export function macroCascadeStage(
  retrigger: Exclude<ResolvedRetrigger, { kind: "unknown" }>,
): string | undefined {
  return retrigger.kind === "none" ? undefined : retrigger.macro;
}

/**
 * failOnUnknownRetrigger records that the run failed because the
 * request named a stage this runner does not have.
 *
 * Both paths — the macro walk and the sub-workflow — fail the same
 * way and say the same thing. The wording is the contract: it names
 * the field that was wrong and the name that was not known.
 */
async function failOnUnknownRetrigger(
  retrigger: { field: "stage" | "scope"; name: string },
  deps: Deps,
  state: State,
): Promise<void> {
  const reason =
    retrigger.field === "scope"
      ? `the retrigger names a scope this runner does not know: ${retrigger.name}`
      : `the retrigger names a stage this runner does not know: ${retrigger.name}`;
  deps.errlog("retrigger", reason, { field: retrigger.field, name: retrigger.name });
  state.failureReason = reason;
  state.parseFailed = true;
  await deps.postStatus("failed", reason);
}

/**
 * subStagesFor returns the sub-stages a macro stage hosts.
 *
 * An empty list is the answer for a macro stage with no sub-workflow
 * and for a scope that is not a macro stage at all: both mean "no
 * sub-stage of this name lives here".
 *
 * The only sub-workflow today is the one inside "sniff". The lookup
 * is a function so a second sub-workflow has one place to say which
 * list it owns — a name from the wrong scope has to read as unknown,
 * not as a stage in a list it does not belong to.
 */
export function subStagesFor(scope: string): readonly Stage[] {
  // An empty list is the answer for a scope that hosts no
  // sub-workflow and for a scope that is not a macro stage at all:
  // both mean "no sub-stage of this name lives here".
  //
  // The map is the one place that says which macro stage hosts
  // which sub-stages. The resolver reads it, and the macro stage
  // that runs the sub-workflow runs the list it names, so the two
  // cannot disagree about which sub-stage lives where.
  return SUB_STAGE_HOSTS[scope] ?? [];
}

/**
 * resolveRetrigger works out where a retrigger's cascade starts.
 *
 * A retrigger that names a macro stage cascades from that stage. A
 * retrigger that names a sub-stage cascades from the macro stage that
 * hosts it, so the sub-workflow runs again and does its own cascade
 * inside.
 *
 * The request is resolved as a whole. A scope the runner does not
 * know, or a stage name that is not in the scope's own list, is
 * "unknown": the runner owns the stage vocabulary, and a name it does
 * not recognize must not move the cascade.
 */
export function resolveRetrigger(ctx: Ctx): ResolvedRetrigger {
  const stage = ctx.retriggerStage;
  if (!stage) return { kind: "none" };
  const scope = ctx.retriggerScope ?? "";
  if (!scope) {
    // A macro-stage retrigger.
    if (!STAGES.some((s) => s.id === stage)) {
      return { kind: "unknown", field: "stage", name: stage };
    }
    return { kind: "macro", macro: stage };
  }
  // A sub-stage retrigger: the host macro stage has to exist, and
  // the sub-stage has to be one of the sub-stages that host owns.
  if (!STAGES.some((s) => s.id === scope)) {
    return { kind: "unknown", field: "scope", name: scope };
  }
  const subStages = subStagesFor(scope);
  if (!subStages.some((s) => s.id === stage)) {
    return { kind: "unknown", field: "stage", name: stage };
  }
  return { kind: "sub", macro: scope, sub: stage };
}

// --- status-comment checklist --------------------------------------------

// checklistStartUpdatesForStage translates a stage START (onStart
// fires before the stage's first attempt) into the rows it puts in
// motion. Without it a row stays "pending" through the stage's
// whole run — the author cannot tell a slow stage from a stalled
// one. Fire-and-forget like the pass-side updates; the merge is
// monotonic, so a start update can never regress a row.
export function checklistStartUpdatesForStage(
  state: State,
  stageId: string,
): ChecklistUpdates {
  switch (stageId) {
    case "handshake":
      return { prepare: { state: "in_progress" } };
    case "scope":
    case "select":
      return { context: { state: "in_progress", ...selectionDetail(state) } };
    case "classify":
      return { classify: { state: "in_progress" } };
    case "dispatch":
      return { lenses: { state: "in_progress" } };
    case "gather":
      return { verify: { state: "in_progress" } };
    case "prior-findings":
      return { prior: { state: "in_progress" } };
    case "narrate":
      return { write: { state: "in_progress" } };
    case "cleanup":
      return { retire: { state: "in_progress" } };
    case "summary":
      return { summary: { state: "in_progress" } };
    case "inlines":
      return { inlines: { state: "in_progress" } };
    case "fix":
      return { fix: { state: "in_progress" } };
    default:
      return {};
  }
}

function selectionDetail(state: State): { detail?: string } {
  const s = state.selection;
  if (!s) return {};
  return {
    detail: `reviewing ${s.reviewedPaths.length} of ${s.decisions.length} changed file${s.decisions.length === 1 ? "" : "s"}`,
  };
}

function findingCounts(state: State): string {
  const kept = (state.findings || []).length;
  const rejected = (state.rejectedFindings || []).length;
  return `${kept} finding${kept === 1 ? "" : "s"} kept, ${rejected} rejected`;
}

function classifyChecklistUpdate(state: State): ChecklistUpdates {
  const c = state.classification;
  return {
    classify: {
      state: "done",
      ...(c ? { detail: `${c.type} (${c.confidence} confidence)` } : {}),
    },
  };
}

function dispatchChecklistUpdate(state: State): ChecklistUpdates {
  const ran = (state.lensTelemetry || []).map((l) => l.lens).filter(Boolean);
  const failed = (state.failedExperts || []).map((f) => f?.name).filter(Boolean);
  if (ran.length === 0) {
    return {
      lenses: {
        state: "skipped",
        detail: failed.length > 0 ? "every expert failed" : "no expert dispatched",
      },
    };
  }
  const parts = [ran.join(", ")];
  if (failed.length > 0) parts.push(`${failed.length} failed`);
  return { lenses: { state: "done", detail: parts.join(" · ") } };
}

function priorFindingsChecklistUpdate(ctx: Ctx, state: State): ChecklistUpdates {
  // A local first review (reviewNumber=1) still seeds prior
  // findings from the BOOP_HOME run index when the sub-stage
  // found them (2026-09-16 retro, action item 1). The row
  // must agree with what the same run injects into the
  // comment: when a seeded summary is on state, render the
  // triage — the "first review" short-circuit only applies
  // when no seeded summary exists (no prior lookup, or none
  // found).
  const summary = state.priorFindingsSummary;
  if (!summary) {
    return {
      prior: {
        state: "done",
        detail: ctx.reviewNumber <= 1 ? "none (first review)" : "none found",
      },
    };
  }
  if (summary.total === 0) {
    return { prior: { state: "done", detail: "none found" } };
  }
  // Triage mirrors The Enforcer's contract: every prior
  // finding is fixed, still open, or not verifiable from
  // the current code.
  const parts = [`${summary.fixed} fixed`, `${summary.stillOpen} still open`];
  if (summary.notVerifiable > 0) {
    parts.push(`${summary.notVerifiable} not verifiable`);
  }
  return {
    prior: {
      state: "done",
      detail: `${summary.total} prior — ${parts.join(", ")}`,
    },
  };
}

function writeChecklistUpdate(state: State, inProgress: boolean): ChecklistUpdates {
  if (inProgress) return { write: { state: "in_progress" } };
  return {
    write: {
      state: "done",
      ...(state.review ? { detail: `${state.review.confidence} confidence` } : {}),
    },
  };
}

function cleanupChecklistUpdate(ctx: Ctx, state: State): ChecklistUpdates {
  if (!state.cleanup) {
    return {
      retire: {
        state: "skipped",
        detail: ctx.reviewNumber <= 1 ? "first review" : "no bot login",
      },
    };
  }
  return {
    retire: {
      state: "done",
      detail: `${state.cleanup.resolved ?? 0} resolved, ${state.cleanup.minimized ?? 0} minimized`,
    },
  };
}

function inlinesChecklistUpdate(state: State): ChecklistUpdates {
  // Prefer the landed counts the inlines stage recorded;
  // fall back to the attempted count only when the stage
  // never populated them (older resume paths).
  const counts = state.inlinePostCounts;
  const attempted = counts ? counts.attempted : (state.review?.inlineComments || []).length;
  // BOOP-438: unanchorable comments were stripped from the
  // review before the inlines stage, so they are not in
  // `attempted`. Surface them so a run that demoted findings to
  // summary prose does not read as "none". The inlines stage
  // copies the narrate-stage count into `inlinePostCounts`; fall
  // back to the narrate field on a resumed pod where only that
  // survived.
  const unanchored = counts?.unanchored ?? state.unanchoredInlineCount ?? 0;
  if (attempted === 0 && unanchored === 0) {
    return { inlines: { state: "done", detail: "none" } };
  }
  if (attempted === 0) {
    return {
      inlines: { state: "done", detail: `${unanchored} unanchored (in summary)` },
    };
  }
  const posted = counts ? counts.posted : attempted;
  const skipped = counts ? counts.skipped : 0;
  const parts = [
    posted === attempted ? `${posted} posted` : `${posted}/${attempted} posted`,
  ];
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (unanchored > 0) parts.push(`${unanchored} unanchored (in summary)`);
  return { inlines: { state: "done", detail: parts.join(", ") } };
}

function fixChecklistUpdate(state: State): ChecklistUpdates {
  const report = state.autofixReport;
  if (!report || !report.ran) {
    return {
      fix: {
        state: "skipped",
        detail: report?.skipReason || "not enabled",
      },
    };
  }
  const parts = [`${report.fixed.length} fixed`];
  if (report.pushed) parts.push("pushed");
  if (report.testFailed) parts.push("tests failed");
  return { fix: { state: "done", detail: parts.join(", ") } };
}

// checklistUpdatesForStage translates a completed stage (onPass
// fires only for successful stage runs) into the status-comment
// checklist rows it advances. The stage pipeline order differs
// from the checklist display order — that is fine: rows are
// checked when their work actually completes, and the merge is
// monotonic so out-of-order completions stay honest.
export function checklistUpdatesForStage(
  ctx: Ctx,
  state: State,
  stageId: string,
): ChecklistUpdates {
  switch (stageId) {
    case "fetch":
      return { prepare: { state: "done", detail: `commit ${shortSha(ctx.prHeadSha)}` } };
    case "select":
      return {
        context: {
          state: "in_progress",
          ...selectionDetail(state),
        },
      };
    case "walkthrough":
      return {
        context: { state: "done", ...selectionDetail(state) },
      };
    case "classify":
      return classifyChecklistUpdate(state);
    case "dispatch":
      return dispatchChecklistUpdate(state);
    case "kill-filter":
    case "meta-review":
    case "adversary":
    case "adversary-traps":
    case "static-analysis":
      // These stages can change the kept/rejected counts after the
      // kill filter ran; refresh the counts, never regress the row.
      return { verify: { state: "done", detail: findingCounts(state) } };
    case "prior-findings":
      return priorFindingsChecklistUpdate(ctx, state);
    case "narrate":
      return writeChecklistUpdate(state, true);
    case "ste-lint-mechanical":
    case "ste-lint-polisher":
      return writeChecklistUpdate(state, false);
    case "cleanup":
      return cleanupChecklistUpdate(ctx, state);
    case "summary":
      return { summary: { state: "done" } };
    case "inlines":
      return inlinesChecklistUpdate(state);
    case "fix":
      return fixChecklistUpdate(state);
    default:
      return {};
  }
}

// updateChecklistForStage fires the checklist PATCH for a
// completed stage. Fire-and-forget: the comment update must
// never sit on the review's critical path (the same contract
// as the dashboard postStage hook). updateStatusChecklist
// swallows its own errors and no-ops in local review mode.
function updateChecklistForStage(
  ctx: Ctx,
  deps: Deps,
  state: State,
  stageId: string,
): void {
  checklistPatch(deps, state, checklistUpdatesForStage(ctx, state, stageId), ctx);
}

// updateChecklistStartForStage fires the checklist PATCH that marks
// a stage's rows as running. Same fire-and-forget contract as the
// pass-side update.
function updateChecklistStartForStage(
  ctx: Ctx,
  deps: Deps,
  state: State,
  stageId: string,
): void {
  checklistPatch(deps, state, checklistStartUpdatesForStage(state, stageId), ctx);
}

function checklistPatch(
  deps: Deps,
  state: State,
  updates: ChecklistUpdates,
  fallbackCtx: Ctx,
): void {
  if (Object.keys(updates).length === 0) return;
  // 2026-10-07: the raw `ctx` here never carried statusCommentId —
  // the live id lives in the statusCommentSlot and only flows into
  // ctx via deps.currentCtx(). Passing the raw object made every
  // checklist PATCH skip with "no client or comment id", so the
  // author watched a permanently unchecked checklist on a run that
  // was actually fine (PR #335 run boop-qubitquilt-boop-335-c4a90f4).
  // currentCtx()/getOctokit() are the same surfaces postStatus
  // uses; state.octokit stays the fallback for the local-run path
  // and for test deps that do not provide the slot-style helpers.
  const liveOctokit =
    (typeof deps.getOctokit === "function" && deps.getOctokit()) ||
    state.octokit ||
    null;
  void updateStatusChecklist(
    typeof deps.currentCtx === "function" ? deps.currentCtx() : fallbackCtx,
    { octokit: liveOctokit, log: deps.log, errlog: deps.errlog },
    updates,
  );
}

type WalkStagesConfig = {
  skipList?: () => Promise<string[]>;
  // The stages a PRIOR pod passed. A stage in this list is the
  // duplicate-detection signal: the macro walk stops on it unless a
  // retrigger asked the walk to continue.
  inheritedList?: () => string[];
  onSkip?: (
    stage: Stage,
    passed: string[],
  ) => Promise<{ aborted: boolean; reason?: string }> | { aborted: boolean; reason?: string };
  onStart?: (stage: Stage) => void | Promise<void>;
  onEnd?: (
    stage: Stage,
    ok: boolean,
    err?: unknown,
  ) => void | Promise<void>;
  onPass?: (stage: Stage) => void | Promise<void>;
  // BOOP-373: the scope the attempt count is keyed by. It has three
  // values: the empty string for a macro stage, the macro stage's id
  // for a sub-stage, and `UNSCOPED` for a sub-workflow that ran
  // without its host. It is required: a caller that omitted it would
  // book a sub-stage's attempts under the bare macro id, with no
  // signal that it did.
  attemptScope: string;
  // BOOP-368 / BOOP-369: the retrigger. The stage the cascade starts
  // at. Every stage from that one onward runs, even the ones that
  // passed before. Undefined means no retrigger: the walk keeps the
  // behavior it had.
  cascadeFrom?: string;
  // BOOP-368: a macro stage a prior pod passed is re-run when the
  // retrigger is in flight, because a pod that starts fresh has to
  // rebuild the token, the clone, and the review. The sub-workflow
  // does the opposite: its stages are enrichment, and re-running
  // them would pay for the walkthrough again.
  rebuildInherited?: boolean;
};

type WalkResult = { aborted: true; reason?: string } | { parseFailed: true } | { ok: true };

/**
 * SUB_STAGE_HOSTS says which macro stage hosts which sub-stages.
 *
 * The resolver that reads a retrigger's stage name needs this, and
 * so does the macro stage that runs the sub-workflow. One map, so
 * a second sub-workflow has one place to register.
 */
const SUB_STAGE_HOSTS: Record<string, readonly Stage[]> = {
  sniff: REVIEW_SUB_STAGES,
};

/**
 * UNSCOPED is the scope a sub-stage's attempts are booked under when
 * the sub-workflow ran without its host.
 *
 * It is a named value rather than the empty string, because the empty
 * string is the macro stage's scope: booking a sub-stage's attempts
 * under the bare stage id would collide with a macro stage's own
 * count.
 */
const UNSCOPED = "unscoped";

/**
 * PIPELINE_PREREQUISITES are the macro stages whose output the rest
 * of the pipeline needs: the installation token, the clone, and the
 * review.
 *
 * A stage a prior pod passed left its output in that pod's memory, so
 * a pod that starts fresh has to rebuild it. The retrigger cascade
 * therefore re-runs these three even when a retrigger put them
 * before the cascade point — a pod without them cannot post a
 * summary, whatever the operator asked for.
 */
const PIPELINE_PREREQUISITES = new Set(["handshake", "fetch", "sniff"]);

type StageSkipDecision =
  | { kind: "run" }
  | { kind: "skipped" }
  | { kind: "aborted"; result: WalkResult };

async function skipCompletedStage(
  stage: Stage,
  index: number,
  cascade: { active: boolean; index: number },
  inherited: boolean,
  passed: string[],
  rebuildInherited: boolean,
  onSkip: NonNullable<WalkStagesConfig["onSkip"]>,
): Promise<StageSkipDecision> {
  // A stage inside the cascade always runs. A stage before it is
  // skipped when it already passed.
  const inCascade = cascade.active && index >= cascade.index;
  // A stage a prior pod passed left its output in that pod's
  // memory. A fresh pod has to rebuild it, so the stages the rest
  // of the pipeline needs run again even when a retrigger put them
  // before the cascade point.
  const rebuild =
    rebuildInherited || (cascade.active && PIPELINE_PREREQUISITES.has(stage.id));
  const priorPodPassed = inherited && !inCascade && !rebuild;
  const thisPodPassed = !inCascade && !inherited && passed.includes(stage.id);
  if (!priorPodPassed && !thisPodPassed) return { kind: "run" };
  // A prior pod passing the stage is the macro walk's duplicate
  // detection; the sub-workflow skips it silently.
  const result = await onSkip(stage, passed);
  if (result && result.aborted) {
    return { kind: "aborted", result: { aborted: true, reason: result.reason } };
  }
  return { kind: "skipped" };
}

async function walkStages(
  stages: readonly Stage[],
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  config: WalkStagesConfig,
): Promise<WalkResult> {
  const {
    skipList = async () => [],
    inheritedList = () => [],
    onSkip = () => ({ aborted: false }),
    onStart = () => {},
    onEnd = async () => {},
    onPass = () => {},
    attemptScope,
    cascadeFrom,
    rebuildInherited = false,
  } = config;
  // BOOP-368 / BOOP-369: where the cascade starts. An explicit
  // retrigger names the stage; a retrigger that names a stage this
  // list does not have starts nowhere, and the walk behaves as if no
  // retrigger had been asked for.
  const cascadeIndex =
    cascadeFrom === undefined ? -1 : stages.findIndex((s) => s.id === cascadeFrom);
  const cascade = { active: cascadeIndex >= 0, index: cascadeIndex };
  let index = 0;
  for (const stage of stages) {
    const i = index++;
    const passed = await skipList();
    const inherited = inheritedList().includes(stage.id);
    const skip = await skipCompletedStage(
      stage,
      i,
      cascade,
      inherited,
      passed,
      rebuildInherited,
      onSkip,
    );
    if (skip.kind === "aborted") return skip.result;
    if (skip.kind === "skipped") continue;
    await onStart(stage);
    // The run's parseFailed flag is sticky: it stays set for the rest
    // of the run. The stage's own outcome is whether THIS stage
    // failed, so the flag is sampled before and after the stage.
    const failedBefore = state.parseFailed === true;
    let stageOk = true;
    let stageErr: unknown;
    try {
      await withRetry(stage, ctx, deps, overrides, state, attemptScope);
    } catch (err) {
      stageOk = false;
      stageErr = err;
      throw err;
    } finally {
      // "This stage turned the flag on" — not a snapshot of the
      // flag, which stays on for the rest of the run.
      const newlyFailed = state.parseFailed === true && !failedBefore;
      await onEnd(stage, stageOk && !newlyFailed, stageErr);
    }
    if (state.parseFailed) return { parseFailed: true };
    await onPass(stage);
  }
  return { ok: true };
}

export async function runStages(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  options: { onStagePassed?: (stageId: string, state: State) => Promise<void> | void } = {},
): Promise<State> {
  const onStagePassed = options.onStagePassed || (() => {});
  const postStage = (deps.postStage as typeof defaultPostStage | undefined) || defaultPostStage;
  // Mirror the deps.runLog accumulator onto state so the
  // artifact writer can serialize the full call sequence
  // even after the runner returns. runLog is a live array
  // reference; mutations through deps.log / deps.errlog
  // are visible here without an explicit copy.
  state.runLog = deps.runLog;
  // Per-stage timing record. The boop-210-5 retro: when
  // experts hung, the operator had to correlate timestamps
  // across log lines by hand to see which stage stalled.
  // timing.json (materialized from this array by the
  // artifact writer) gives a per-stage wall-time breakdown.
  state.stageTiming = [];
  // BOOP-372: a macro stage's scope is empty — the scope is what
  // tells a sub-stage apart from a macro stage, and a macro stage
  // has no host. A sub-stage's scope names the macro stage it lives
  // in.
  const stageScope = "";
  // BOOP-368 / BOOP-369: the retrigger. A retrigger that names a
  // macro stage cascades from that stage; a retrigger that names a
  // sub-stage cascades from the macro stage that hosts it, so the
  // sub-workflow runs again and does its own cascade inside.
  const retrigger = resolveRetrigger(ctx);
  if (retrigger.kind === "unknown") {
    // The request names a stage this runner does not have. The run
    // says so instead of reading the request as "no retrigger" and
    // then refusing to review because a prior pod passed a stage.
    await failOnUnknownRetrigger(retrigger, deps, state);
    return state;
  }
  const macroCascadeFrom = macroCascadeStage(retrigger);
  await walkStages(STAGES, ctx, deps, overrides, state, {
    // BOOP-373: a macro stage's attempt count is keyed by its own
    // id; the scope is empty.
    attemptScope: "",
    skipList: async () => state.passed || [],
    inheritedList: () => state.inheritedPassed || [],
    cascadeFrom: macroCascadeFrom,
    onSkip: async (stage, passed) => {
      if (macroCascadeFrom !== undefined) {
        // A retrigger is in flight. The stages before the retrigger
        // point keep their passed state and the walk continues to
        // the retrigger point.
        deps.log("resume", `macro stage ${stage.id} already passed; skipping`, {
          stage: stage.id,
          passed,
        });
        return { aborted: false };
      }
      const reason = `another pod already passed [${passed.join(", ")}]; refusing to duplicate the review`;
      deps.errlog("abort", reason, {
        stage: stage.id,
        passed,
      });
      state.failureReason = reason;
      state.parseFailed = true;
      await deps.postStatus("failed", reason);
      return { aborted: true, reason };
    },
    onStart: (stage) => {
      // BOOP-372: the artifacts captured from here on belong to
      // this stage, and the post carries the same scope. One post:
      // the stage row is fire-and-forget, and two writes to the
      // same endpoint per stage is a cost with no reader.
      deps.artifacts?.setStage(stage.id, stageScope);
      void postStage(stage.id, ctx, deps, { status: "running", scope: stageScope });
      state.stageTiming?.push({
        stage: stage.id,
        startedAt: new Date().toISOString(),
        endedAt: null,
        durationMs: null,
        ok: null,
      });
      // Fire-and-forget: the stage-start POST is telemetry, not
      // a correctness gate. Awaiting it would put a 5s dashboard
      // timeout * N stages on the critical path of every review;
      // dropping the promise keeps the waterfall non-blocking. The
      // dashboard helper absorbs its own errors (O2 on PR #198).
      // The checklist start update rides the same contract: a row
      // shows "running" while its stage runs, not only after it
      // passed.
      updateChecklistStartForStage(ctx, deps, state, stage.id);
    },
    onEnd: (stage, ok, err) => {
      // BOOP-372: the stage is over, so the artifacts captured from
      // here on belong to the run, not to this stage. The summary,
      // the run log, and the telemetry batch are uploaded after the
      // walk, and they are run-level artifacts.
      deps.artifacts?.setStage(null);
      const endedAt = new Date().toISOString();
      const last = state.stageTiming?.[state.stageTiming.length - 1];
      if (last && last.stage === stage.id && last.endedAt === null) {
        last.endedAt = endedAt;
        last.durationMs =
          new Date(endedAt).getTime() - new Date(last.startedAt).getTime();
        last.ok = ok;
        if (err) last.error = String(err instanceof Error ? err.message : err);
      } else {
        // onEnd fired without onStart (aborted before start).
        // Record a stub row so the timing array stays consistent.
        state.stageTiming?.push({
          stage: stage.id,
          startedAt: endedAt,
          endedAt,
          durationMs: 0,
          ok,
          ...(err ? { error: String(err instanceof Error ? err.message : err) } : {}),
        });
      }
      // BOOP-372: the stage's outcome is part of the row, so the
      // consoles can show what happened without reading the logs.
      // The walk hands over the stage's own outcome: a stage whose
      // gate rejected the result never ran, and the row must not
      // say it passed.
      void postStage(stage.id, ctx, deps, {
        ended: true,
        status: ok ? "passed" : "failed",
        scope: stageScope,
        // BOOP-373: the budget the stage spent. The column is
        // there to be read, and the count is what the console
        // draws as the stage's tries.
        attempts: state.stageAttempts?.[stageKey(stageScope, stage.id)] ?? 0,
      });
    },
    onPass: async (stage) => {
      state.passed = state.passed || [];
      if (!state.passed.includes(stage.id)) state.passed.push(stage.id);
      // BOOP-371: the stage's completion is a verdict. The gate's
      // answer is the default; the decisions API can record a
      // different one when the switch is on. With the switch off no
      // request is issued and nothing changes.
      await recordStageVerdict(stage, ctx, deps, state, null);
      // Fire-and-forget checklist update — the status comment's
      // task list moves as stages pass (see checklistUpdatesForStage).
      updateChecklistForStage(ctx, deps, state, stage.id);
      await onStagePassed(stage.id, state);
    },
  });
  return state;
}

export async function runSubWorkflow(
  stages: readonly Stage[],
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const macroId = state._subWorkflowOf;
  const postStage = (deps.postStage as typeof defaultPostStage | undefined) || defaultPostStage;
  // The host scope, derived once. The guard and the scope arguments
  // read this one value, so they cannot disagree about what a
  // missing host means: an empty-string host is no host, and it
  // books under the unscoped marker rather than under the bare
  // stage id, which is the collision the marker exists to prevent.
  const hostless = !macroId;
  const hostScope = hostless ? UNSCOPED : macroId;
  if (hostless) {
    // The sub-workflow ran without its host. The attempts of these
    // sub-stages land under the unscoped marker, where the next pod
    // — which has the host — will not look, so their budget does
    // not survive. Only the sniff stage runs a sub-workflow and it
    // always sets the host, so this is a guard on the invariant,
    // not a branch the pipeline takes.
    deps.errlog("workflow", "the sub-workflow ran without a host stage; its attempt budget will not survive", {});
  }
  // BOOP-369: a retrigger that names a sub-stage cascades from that
  // sub-stage. A retrigger that names a macro stage leaves the
  // sub-workflow's own skip alone: the macro stage re-runs, and the
  // sub-stages it skipped stay skipped.
  // The retrigger is resolved once: the cascade starts at the macro
  // stage it names, and the sub-stage it names cascades inside that
  // macro stage.
  const retrigger = resolveRetrigger(ctx);
  if (retrigger.kind === "unknown") {
    // The same failure as on the macro path: a request that names a
    // stage this runner does not have is not a resume.
    await failOnUnknownRetrigger(retrigger, deps, state);
    return;
  }
  const subCascadeFrom =
    retrigger.kind === "sub" && retrigger.macro === macroId ? retrigger.sub : undefined;
  // The macro cascade is what tells the sub-workflow that the review
  // is being rebuilt from scratch rather than resumed.
  const macroCascadeFrom = macroCascadeStage(retrigger);
  await walkStages(stages, ctx, deps, overrides, state, {
    // BOOP-373: a sub-stage's attempt count is keyed by the macro
    // stage it lives in, the same key the durable state uses. A
    // missing host is logged above and keys under the unscoped
    // marker.
    attemptScope: hostScope,
    skipList: async () => {
      if (!macroId || !state.sub || !Array.isArray(state.sub[macroId])) {
        return [];
      }
      return state.sub[macroId] as string[];
    },
    inheritedList: () => (macroId ? state.inheritedSub?.[macroId] || [] : []),
    cascadeFrom: subCascadeFrom,
    // A macro-stage retrigger re-runs the whole sub-workflow, so the
    // review is rebuilt from scratch. A sub-stage retrigger keeps
    // the sub-stages before it skipped: the cascade's scope is
    // accurate, and the stages before it are enrichment.
    rebuildInherited: subCascadeFrom === undefined && macroCascadeFrom !== undefined,
    onStart: (stage) => {
      // BOOP-372: a sub-stage's artifacts belong to that sub-stage,
      // inside the macro stage that hosts it. The sub-stage also
      // gets its own row, with the macro stage as its scope, so the
      // console can draw the sub-stages under the stage that hosts
      // them.
      // The artifacts carry the scope the row carries: the host, or
      // the unscoped marker when the sub-workflow has none. A row
      // that says "unscoped" and artifacts that say "" would leave
      // the timeline with no artifacts for the row.
      deps.artifacts?.setStage(stage.id, hostScope);
      // The scope the row carries is the scope the budget is keyed
      // under, so the next pod re-keys the count the same way. A
      // sub-workflow without its host books under the unscoped
      // marker, and the row has to say so.
      void postStage(stage.id, ctx, deps, { status: "running", scope: hostScope });
      // Sub-stages start rows too (dispatch, narrate, …).
      updateChecklistStartForStage(ctx, deps, state, stage.id);
    },
    onEnd: (stage, ok) => {
      // The sub-stage is over, but the macro stage that hosts it is
      // still running: anything it captures from here on belongs to
      // it, not to the run.
      deps.artifacts?.setStage(hostless ? null : hostScope, "");
      void postStage(stage.id, ctx, deps, {
        ended: true,
        status: ok ? "passed" : "failed",
        scope: hostScope,
        // BOOP-373: the budget the stage spent, keyed the same
        // way the durable state keys it — the walk's macro scope,
        // which is the host or the unscoped marker.
        attempts: state.stageAttempts?.[stageKey(hostScope, stage.id)] ?? 0,
      });
    },
    onSkip: (stage, sub) => {
      deps.log("resume", `sub-stage ${stage.id} already passed; skipping`, {
        sub,
      });
      return { aborted: false };
    },
    onPass: async (stage) => {
      if (macroId) {
        state.sub = state.sub || {};
        state.sub[macroId] = state.sub[macroId] || [];
        if (!(state.sub[macroId] as string[]).includes(stage.id)) {
          (state.sub[macroId] as string[]).push(stage.id);
        }
      }
      // BOOP-371: the stage's completion is a verdict, for the
      // sub-stages too.
      await recordStageVerdict(stage, ctx, deps, state, macroId ?? null);
      // Fire-and-forget checklist update for the sniff
      // sub-workflow stages (dispatch, kill-filter, narrate, …).
      updateChecklistForStage(ctx, deps, state, stage.id);
    },
  });
}

type RetryPolicy = {
  attempts: number;
  baseMs: number;
  capMs: number;
  key: string;
  spent: number;
  sleep: (ms: number) => Promise<unknown>;
};

function retryPolicy(stage: Stage, deps: Deps, state: State, attemptScope: string): RetryPolicy {
  const maxAttempts =
    typeof deps.stageMaxAttempts === "number"
      ? deps.stageMaxAttempts
      : DEFAULT_MAX_ATTEMPTS;
  const baseMs =
    typeof deps.stageBackoffBaseMs === "number"
      ? deps.stageBackoffBaseMs
      : DEFAULT_BACKOFF_BASE_MS;
  const capMs =
    typeof deps.stageBackoffMaxMs === "number"
      ? deps.stageBackoffMaxMs
      : DEFAULT_BACKOFF_MAX_MS;
  const key = stageKey(attemptScope, stage.id);
  return {
    attempts: stage.retryable ? maxAttempts : 1,
    baseMs,
    capMs,
    key,
    spent: state.stageAttempts?.[key] ?? 0,
    sleep: deps.sleep || defaultSleep,
  };
}

async function failSpentBudget(
  stage: Stage,
  state: State,
  deps: Deps,
  spent: number,
  attempts: number,
): Promise<void> {
  // The stage already spent its whole budget. It fails closed
  // without retrying again — a stage that keeps retrying forever
  // is the "full workflow failure" the budget exists to prevent.
  const reason = `${stage.id} already spent its retry budget (${spent} of ${attempts} attempts)`;
  deps.errlog("budget", reason, { stage: stage.id, spent, max: attempts });
  // The run still ends the way a gate failure ends it, but the
  // log line says which of the two it was: anyone grepping the
  // "gate" channel must not pick up a budget exhaustion.
  await onStageFailure(stage.id, reason, state, deps, "budget");
}

function isNonRetryable(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { nonRetryable?: unknown }).nonRetryable === true
  );
}

async function handleGateRejection(
  stage: Stage,
  reason: string,
  attempt: number,
  ctx: Ctx,
  deps: Deps,
  state: State,
  policy: RetryPolicy,
): Promise<boolean> {
  // The attempt is spent whether it failed at the gate or in the
  // run. The count is written before the retry so a pod that
  // dies in the backoff comes back with the budget it had.
  await spendAttempt(stage, policy.key, attempt, ctx, deps, state);
  if (attempt === policy.attempts) {
    await onStageFailure(stage.id, reason, state, deps, "gate");
    return false;
  }
  deps.log("retry", `${stage.id} gate failed, retrying`, {
    attempt,
    max: policy.attempts,
    reason,
  });
  await policy.sleep(backoff(attempt, policy.baseMs, policy.capMs));
  return true;
}

async function handleRunRejection(
  stage: Stage,
  err: unknown,
  attempt: number,
  ctx: Ctx,
  deps: Deps,
  state: State,
  policy: RetryPolicy,
): Promise<void> {
  if (isNonRetryable(err)) throw err;
  await spendAttempt(stage, policy.key, attempt, ctx, deps, state);
  if (attempt === policy.attempts) throw err;
  deps.log("retry", `${stage.id} run threw, retrying`, {
    attempt,
    max: policy.attempts,
    err: String(err instanceof Error ? err.message : err),
  });
  await policy.sleep(backoff(attempt, policy.baseMs, policy.capMs));
}

async function withRetry(
  stage: Stage,
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  // BOOP-373: the scope the attempt count is keyed by. It is
  // threaded in rather than read off a marker, so the key and the
  // scope cannot disagree. A sub-workflow that runs without its host
  // passes `UNSCOPED`, and its counts land under the unscoped scope
  // — the run logs that, because the next pod looks under the host's
  // key.
  attemptScope: string,
): Promise<void> {
  const policy = retryPolicy(stage, deps, state, attemptScope);
  // BOOP-373: the retry budget is durable. The count of the attempts
  // a stage already spent travels with the durable state, so a pod
  // death between two attempts does not hand the stage a fresh
  // budget: the next pod picks the budget up where the last one left
  // it.
  if (policy.spent >= policy.attempts) {
    await failSpentBudget(stage, state, deps, policy.spent, policy.attempts);
    return;
  }

  for (let attempt = policy.spent + 1; attempt <= policy.attempts; attempt++) {
    const pre = await stage.gate(state, ctx, deps);
    if (!pre.ok) {
      const retry = await handleGateRejection(
        stage,
        pre.reason,
        attempt,
        ctx,
        deps,
        state,
        policy,
      );
      if (!retry) return;
      continue;
    }

    try {
      await stage.run(ctx, deps, overrides, state);
      return;
    } catch (err) {
      await handleRunRejection(stage, err, attempt, ctx, deps, state, policy);
    }
  }
}

/**
 * spendAttempt records that a stage used one of its attempts, and
 * writes the count to the durable store.
 *
 * The write is what makes the budget durable: a pod that dies after
 * this call comes back with the count already spent, so the retry
 * continues from where it stopped instead of starting over.
 */
async function spendAttempt(
  stage: Stage,
  key: string,
  attempt: number,
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<void> {
  state.stageAttempts = state.stageAttempts || {};
  state.stageAttempts[key] = attempt;
  // The wrapper owns what a failed write means: it sets the flag and
  // logs the fact, so both writers of the durable state behave the
  // same way.
  const write = await writeDurableStageState(ctx, deps, {
    passed: state.passed || [],
    sub: state.sub || {},
    stageAttempts: state.stageAttempts || {},
  });
  if (write.budgetNotPersisted) {
    // The count is in this pod's memory and nowhere else. A pod
    // that dies now hands the next one a fresh budget, so the
    // degradation has to be on the record.
    state.retryBudgetWriteFailed = true;
  }
  // "unconfigured" is not a failure: there is no store to write to,
  // so nothing was lost and nothing reset.
}

function backoff(attempt: number, baseMs: number, capMs: number): number {
  const ms = baseMs * Math.pow(2, attempt - 1);
  return Math.min(ms, capMs);
}

// FAILURE_MESSAGES says what each failure was. A map, not a ternary:
// a third source would be a compile error rather than a wrong line.
const FAILURE_MESSAGES: Record<"gate" | "budget", string> = {
  gate: "gate failed",
  budget: "spent its retry budget",
};

async function onStageFailure(
  stageId: string,
  reason: string,
  state: State,
  deps: Deps,
  source: "gate" | "budget",
): Promise<void> {
  deps.log(source, `${stageId} ${FAILURE_MESSAGES[source]}`, { reason });
  await deps.postStatus("failed", reason);
  state.parseFailed = true;
  state.failureReason = reason;
}

// --- macro-stage gates --------------------------------------------------

// A stage with no precondition gates open. Optional work is decided in
// run: a failing gate marks the whole run parseFailed rather than
// skipping the stage, so "nothing to do" is never a gate failure.
async function openGate(): Promise<GateResult> {
  return { ok: true };
}

async function fetchGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.octokit) {
    return { ok: false, reason: "handshake did not populate state.octokit" };
  }
  return { ok: true };
}


async function summaryGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    return { ok: false, reason: "no review produced" };
  }
  if (!state.review.summary) {
    const reason = state.review.parseError || "summary empty";
    return { ok: false, reason: `summary parse failed: ${reason}` };
  }
  return { ok: true };
}

async function inlinesGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review || !state.review.summary) {
    return { ok: false, reason: "no review summary; nothing to post" };
  }
  return { ok: true };
}

async function cleanupGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review || !state.review.summary) {
    return { ok: false, reason: "no review landed; nothing to clean up" };
  }
  return { ok: true };
}

// --- fix macro-stage (BOOP-157/BOOP-160) -------------------------------------

// "Skip" is a normal outcome for this stage, not a failure: flag off
// and an empty selection are both silent no-ops, and routing either
// through a gate failure would post "failed" on a healthy review.
// The run() body owns every short-circuit.

async function fixStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_AUTO_FIX)) {
    deps.log("fix", "auto_fix flag off; stage skipped");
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

async function handshakeStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  // Local-review mode: skip the App credential mint entirely.
  // The runner is invoked from `bun run review`, the caller's
  // makeOctokit override returns a recording fake Octokit, and
  // the OpenRouter key comes from a file just like production.
  // The handshake still loads the OpenRouter key (so the
  // walker / walkthrough / expert calls have a working key) but
  // skips mintInstallationToken because there's no App.
  const localMode = !ctx.githubAppId;
  let installationToken = "local";
  if (!localMode) {
    const GITHUB_APP_PRIVATE_KEY = await readSecretFile(
      "GITHUB_APP_PRIVATE_KEY",
      ctx.privateKeyPath,
      deps.fs,
    );
    installationToken = await mintInstallationToken(
      ctx.githubAppId,
      GITHUB_APP_PRIVATE_KEY,
      ctx.githubAppInstallationId,
      deps,
    );
  } else if (deps.env.BOOP_LOCAL_INSTALLATION_TOKEN) {
    // review.ts --mode=runner-clone: the local-review path
    // normally writes installationToken = "local" because
    // there's no App to mint a real token. cloneRepo would
    // treat that string as the literal credential
    // ("https://x-access-token:local@github.com") and git
    // would fail with "could not read Username" — the very
    // bug fix/runner-clone-credential-format prevents. When
    // BOOP_LOCAL_INSTALLATION_TOKEN is set, use it verbatim so
    // the operator can drive a real cloneRepo() call from
    // `bun run review --mode=runner-clone` with their `gh
    // auth token`. Production never sets this var, so the
    // App-mint path is untouched.
    installationToken = deps.env.BOOP_LOCAL_INSTALLATION_TOKEN;
    deps.log("auth", "local-review mode (using BOOP_LOCAL_INSTALLATION_TOKEN; no App mint)");
  }
  // BOOP-40 / BOOP-293: the OpenRouter key always arrives
  // as a mounted file. The receiver picks WHICH file —
  // the tenant's own BYOK Secret or the platform one — and
  // BOOP_OPENROUTER_API_KEY_PATH carries that pointer. There
  // is deliberately no env-var shortcut: a plaintext key in
  // the Job spec lands in etcd and is readable by anyone who
  // can `kubectl get job -o yaml`.
  const OPENROUTER_API_KEY = await readSecretFile(
    "OPENROUTER_API_KEY",
    ctx.openrouterKeyPath,
    deps.fs,
  );
  state.installationToken = installationToken;
  state.openrouterApiKey = OPENROUTER_API_KEY;
  deps.env.OPENROUTER_API_KEY = OPENROUTER_API_KEY;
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

async function fetchStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  await deps.cloneRepo(state.installationToken as string, ctx, deps);
  deps.log("clone", "repo cloned", {
    dir: deps.paths.repoDir,
    sha: ctx.prHeadSha,
  });
  // BOOP-8: read .boop/setup.yaml at clone time, then run the
  // declared setup steps with cache invalidation on
  // cache_key_files mtime+size. The manifest (and its test[]
  // list) is attached to state so the narrate sub-stage can
  // render the <available-tests> block the model picks from.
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
  // BOOP-156: prepare + prune the per-language toolchain caches the
  // image pins under /work/.boop-cache/. The toolchains are on PATH
  // for run_command; without this pass the first `go test` /
  // `cargo test` can hit a cache dir that does not exist yet (cargo
  // refuses a missing home), and an over-full PVC is a dead review
  // — the cap is the part that keeps a Solo PVC alive. Cheap by
  // design: a stat walk, not a scan. Fails soft per dir.
  await prepareToolchainCaches({
    fs: deps.fs as unknown as CacheFs,
    env: deps.env,
    log: deps.log,
    errlog: deps.errlog,
  });
  // BOOP-109: resolve whether this repo has a code graph, once,
  // right after the checkout. Only the runner can answer it —
  // the receiver cannot know whether this particular repo was
  // onboarded after BOOP-107 — and buildAgentTools is sync, so
  // the answer has to be a value rather than a probe.
  //
  // The flag gate is applied here too, so the tool stays off for
  // a tenant outside the rollout even if an index exists. Absent
  // flag = absent index = the three tools from before.
  deps.codeGraphAvailable =
    isEnabled(ctx.featureFlags ?? {}, FLAG_CODE_GRAPH) &&
    (await codeGraphIndexPresent(deps.fs, deps.paths.repoDir));
  // BOOP-111: mirror the flags onto deps so the prompt builder can
  // describe `git_log` under `code_history` without re-deriving
  // them from ctx. One source, two readers.
  deps.featureFlags = ctx.featureFlags ?? {};
  if (deps.codeGraphAvailable) {
    deps.log("clone", "code graph available; code_graph tool enabled", {
      dir: deps.paths.repoDir,
    });
  }
  // BOOP-135: collect the repo-shape figures in this stage —
  // the clone already ran, so `git ls-files` and `du -sk` are
  // two cheap execs, not a background scan. Best-effort: any
  // failure leaves the field unset (absence is information).
  const repoShape = await collectRepoShape(deps.execFile, deps.paths.repoDir, {
    log: deps.log,
    errlog: deps.errlog,
  });
  state.runStatsDraft = { ...(state.runStatsDraft ?? {}), ...repoShape };
  // Diff shape rides the same stage: one numstat exec over the
  // range the run already reviews. BOOP-358: the scope sub-stage
  // resolves the review scope later, in the review sub-workflow, and
  // it honours the checkpoint gate's narrowing decision. This stage
  // runs before both, so what it measures here is the PR's full
  // diff — the same range the scope will resolve unless the gate
  // narrows a re-review to the delta. When the range is unknown (no
  // base ref) the field stays unset.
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
  // BOOP-309: pick the model for this run from the size of the
  // diff. It happens here, in the fetch stage, for two reasons:
  // the diff shape was just measured, and the routing has to land
  // before the checkpoint gate (the first sub-stage of the review
  // sub-workflow) — the gate's config fingerprint includes the
  // model, so a model that changed after the gate would make every
  // re-review a full review.
  await routeModelByDiffSize(ctx, deps, state);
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

async function sniffStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  state._subWorkflowOf = "sniff";
  try {
    // The sub-stages this stage hosts, from the same lookup the
    // retrigger resolver reads.
    await runSubWorkflow(subStagesFor("sniff"), ctx, deps, overrides, state);
  } finally {
    delete state._subWorkflowOf;
  }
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
  } else if (state.selectionDegradedReason) {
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
  const chunkBlock = renderChunkCoverage(state.chunkCoverage);
  if (chunkBlock && !hasChunkCoverage(state.review.summary)) {
    appendSummaryBlock(state, chunkBlock);
  }
  const review = state.review;
  if ("skipped" in state.chunkCoverage) {
    // The change set was not chunked, so the review did not
    // get the coverage a chunked review would have had. It
    // must not claim the highest confidence.
    if (review.confidence === "high") {
      state.review = { ...review, confidence: "medium" };
    }
    return;
  }
  // A chunk that failed entirely means part of the change set
  // was never reviewed. The review must not claim the highest
  // confidence with a hole in it — and when no chunk ran at
  // all, the review is the partial-failure case: confidence
  // low, the same contract the QUB-1 placeholder uses for a
  // panel that failed outright.
  if (state.chunkCoverage.chunksRun === 0 && review.confidence !== "low") {
    state.review = { ...review, confidence: "low" };
  } else if (state.chunkCoverage.chunksFailed > 0 && review.confidence === "high") {
    state.review = { ...review, confidence: "medium" };
  }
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
}

function applyPresentedSummary(state: State): ReturnType<typeof formatReviewAndVerdict> {
  // BOOP-<badges>: format the presented summary AFTER every upstream
  // reader (reconciler, attribution check, STE polish) has run on
  // the table form, and derive the merge-signal verdict from the
  // final findings. The table becomes the badge list here, the
  // verdict token is stripped (the badge replaces it), and emoji is
  // scrubbed.
  const presented = formatReviewAndVerdict(
    state.review!.summary,
    state.findings || [],
    state.review!.confidence,
  );
  if (presented.summary !== state.review!.summary) {
    state.review = { ...state.review!, summary: presented.summary };
  }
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
  const localMode = !ctx.githubAppId;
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

async function summaryStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  if (!state.review || !state.octokit) {
    throw new Error("summaryStage: missing review or octokit (gate should have caught this)");
  }
  applyCoverageFooter(deps, state);
  const presented = applyPresentedSummary(state);
  // Compute the inline keys here so postReview can enforce
  // "summary may only reference inline findings" before
  // the inlines stage actually posts. The keys come from
  // the same source postInlineComments uses (the review's
  // inlineComments), so this is a synchronous preview of
  // what the inlines stage will land. The summary is
  // posted before the inlines (so the author sees the
  // summary first), but the placement check is local.
  const inlineKeys = computeInlineKeySet(state.review.inlineComments);
  const { artifacts, localMode } = buildReviewArtifacts(ctx, deps, state);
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
    { log: deps.log, errlog: deps.errlog } as { log: Deps["log"]; errlog: Deps["errlog"] },
    inlineKeys,
    artifacts,
    checkpointMarker,
    presented.verdict,
  );
  // The cleanup stage reads this to exclude the current summary
  // from "prior artifact" retirement.
  state.summaryCommentId = summaryCommentId;
  deps.log("done", localMode
    ? "summary comment recorded (local mode; not posted to GitHub)"
    : "summary comment posted", {
    review_number: ctx.reviewNumber,
    confidence: state.review.confidence,
  });
}

async function inlinesStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  if (!state.review || !state.octokit) {
    throw new Error("inlinesStage: missing review or octokit (gate should have caught this)");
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
  const result = await postInlineComments(state.octokit, inlineComments, ctx, {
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

async function cleanupStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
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
async function scopeSubStage(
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
function repoDirFor(ctx: Ctx, deps: Deps): string | undefined {
  return deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
}

async function selectSubStage(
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

async function ciArtifactSubStage(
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
    deps.errlog("ci-artifact", "configured artifact skipped (no repo/fs)");
    return;
  }
  try {
    if (!configured.trim()) {
      state.ciArtifactUnavailableReason = "configured CI artifact path is blank";
      deps.errlog("ci-artifact", "configured artifact path is blank");
      return;
    }
    if (configured.includes("\0")) {
      state.ciArtifactUnavailableReason =
        "configured CI artifact path contains a NUL byte";
      deps.errlog("ci-artifact", "configured artifact path contains a NUL byte", {
        path: configured,
      });
      return;
    }
    if (!resolveCiArtifactPath(repoDir, configured)) {
      state.ciArtifactUnavailableReason =
        `configured CI artifact '${configured}' escapes the work tree`;
      deps.errlog("ci-artifact", "configured artifact escapes the work tree", {
        path: configured,
      });
      return;
    }
    state.ciArtifact = await loadCiArtifact(deps.fs, repoDir, configured);
    if (!state.ciArtifact) {
      state.ciArtifactUnavailableReason =
        `configured CI artifact '${configured}' is not readable or resolves outside the work tree`;
      deps.log("ci-artifact", "configured artifact not readable; skipping", {
        path: configured,
      });
      return;
    }
    deps.log("ci-artifact", "CI artifact injected as untrusted data", {
      path: state.ciArtifact.path,
      chars: state.ciArtifact.body.length,
      truncated: state.ciArtifact.truncated,
    });
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err).slice(0, 200);
    state.ciArtifactUnavailableReason =
      `configured CI artifact could not be read: ${message}`;
    deps.errlog("ci-artifact", "CI artifact skipped (fail-soft)", {
      err: message,
    });
  }
}

async function repoContextSubStage(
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

async function obligationsSubStage(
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

async function rulesSubStage(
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
async function apiKeyGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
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
  deps.log("pr-narrative", label, {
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
      deps.log("pr-narrative", "amend failed (no diff context or empty reply); proceeding without narrative");
      return;
    }
    if (result.mode === "amended" && priorNarrative.classification) {
      result.narrative.classification = priorNarrative.classification;
    }
    result.narrative.reviewId = ctx.reviewId ?? undefined;
    // No metaDir to write to — the summary artifact at
    // end-of-run is this run's persistence.
    state.prNarrative = result.narrative;
    deps.log("pr-narrative", `narrative ${result.mode} (prior summary)`, {
      authoredAgainstSha: result.narrative.authoredAgainstSha.slice(0, 12),
      chars: result.narrative.text.length,
    });
  } catch (err) {
    deps.log("pr-narrative", "amend threw; proceeding without narrative", {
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
  const priorNarrative = {
    text: prior.narrative,
    authoredAgainstSha: prior.head_sha || "",
    classification: prior.classification
      ? { type: prior.classification.type, confidence: prior.classification.confidence }
      : undefined,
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
      deps.log("pr-narrative", `${mode} failed (no diff context or empty reply); proceeding without narrative`);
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
    deps.log("pr-narrative", `narrative ${result.mode}`, {
      authoredAgainstSha: result.narrative.authoredAgainstSha.slice(0, 12),
      chars: result.narrative.text.length,
    });
  } catch (err) {
    deps.log("pr-narrative", `${mode} threw; proceeding without narrative`, {
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

async function prNarrativeSubStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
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

async function walkthroughSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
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
    isPlaceholder: walkthrough.startsWith("(walkthrough unavailable"),
    changedPaths: changedPaths.length,
  });
}

async function codeGraphSubStage(ctx: Ctx, deps: Deps, _overrides: Overrides, state: State): Promise<void> {
  const repoDir = repoDirFor(ctx, deps);
  if (!repoDir) {
    // 2026-10-23 review (F2): this was the stage's last quiet exit.
    // Say why, the way the no-index skip below does — a skipped
    // structural context must not read as a clean one.
    deps.log("code-graph", "no repo directory; skipping graph queries", {});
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

  // BOOP-323: co-change mining is independent of the graph. It needs
  // commit history, not the flag or the `.codegraph` index, so it runs
  // before either guard. A repo without an index still gets the signal.
  const coChange = await collectCoChange(
    deps.execFile,
    repoDir,
    changed,
    { log: deps.log },
  );
  if (coChange.length > 0) {
    ctx.coChangeBlock = renderCoChangeBlock(coChange);
    deps.log("code-graph", "co-change context surfaced", {
      edges: coChange.length,
    });
  }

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
    deps.log("code-graph", "no index; skipping graph queries", { dir: repoDir });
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
    deps.log("code-graph", "codegraph sync failed; queries will read the base graph", {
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
    deps.log("code-graph", "affected tests resolved", {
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
    deps.log("code-graph", "no briefing; proceeding without structural context", {
      dir: repoDir,
    });
    return;
  }
  state.codeGraphBriefing = briefing;
  ctx.codeGraphBlock = briefing.text;
  deps.log("code-graph", "briefing rendered", {
    symbols: briefing.symbolCount,
    unresolved: briefing.unresolved,
    bytes: Buffer.byteLength(briefing.text),
  });
}

// --- learnings sub-stage (BOOP-299) --------------------------------------

// "The tenant is not in the rollout" and "this repo has no document
// yet" are both normal states of the world, not failures, so they are
// decided in `run` rather than through a gate.

async function learningsSubStage(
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



async function classifySubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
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
  if (
    narrative?.classification &&
    narrative.authoredAgainstSha === ctx.prHeadSha
  ) {
    const classification = narrative.classification;
    state.classification = classification;
    state.classifierDegraded =
      classification.degraded === true ||
      classification.type === "unknown" ||
      classification.confidence === "low";
    deps.log("classify", "reused classification from narrative", {
      type: classification.type,
      confidence: classification.confidence,
      degraded: state.classifierDegraded,
    });
    return;
  }
  const classifyFn = overrides.classify || defaultClassify;
  // BOOP-65: classify's SDK call streams to streams/<runId>/classify/.
  const classification = await classifyFn(ctx, withStreamSink(deps, "classify"));
  state.classification = classification;
  // Persist the classification into the narrative's frontmatter
  // when the narrative exists but predates it (authored earlier
  // this run, or a legacy narrative). Next review at this head
  // short-circuits off the stored value.
  if (narrative && !narrative.classification && ctx.prMetaDir) {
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
  // The narrate sub-stage reads this to add a coverage gap
  // and cap review confidence at "medium", so a review that
  // never saw the deep lens never reads as a confident
  // approval (extension of the QUB-1 contract from failed
  // experts to a failed classifier).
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
): Promise<boolean> {
  // BOOP-94 decisions 1 and 2. Both read the diff fingerprint, so
  // the read is behind the switches — a run with the decisions off
  // pays nothing.
  const env = deps.env ?? {};
  if (!isDecisionEnabled("bot_bump", env) && !isDecisionEnabled("complexity", env)) {
    return false;
  }
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  const fingerprint = scope ? await readDiffFingerprint(ctx, deps, scope) : null;
  if (!fingerprint) return false;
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
  if ((await isBotBump(fingerprint, ctx, deps)) !== true) return false;
  deps.log("dispatch", "mechanical change; walkthrough-only review", {
    names: [],
  });
  state.dispatchedExperts = [];
  state.findings = [];
  state.lensTelemetry = [];
  return true;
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

function failEmptyDispatch(deps: Deps, state: State): void {
  // BOOP-342: an empty dispatch is not a clean pass. Before the
  // narrate placeholder can read it as "0 findings → approval",
  // synthesize a failed entry so the partial-failure narrative
  // fires (explicit, confidence low). The deliberate zero-expert
  // path (BOOP-94 mechanical/bot-bump) returns above; reaching
  // here with no names means the resolved menu was empty or every
  // candidate was filtered out.
  deps.errlog("dispatch", "dispatch resolved to zero skills; partial-failure review", {});
  state.dispatchedExperts = [];
  state.findings = [];
  state.lensTelemetry = [];
  state.failedExperts = [
    {
      name: "(no skill dispatched)",
      err: new Error(
        "dispatch resolved to zero skills; the resolved menu was empty or all candidates were filtered",
      ),
    },
  ];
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

async function dispatchSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const pick = overrides.pickExperts || pickExperts;
  const run = overrides.runExperts || runExperts;
  let names = pick(state.classification || { type: "unknown", confidence: "low" });
  names = applyTenantSkillSet(ctx, deps, names);
  if (await applyDispatchDecisions(ctx, deps, state)) return;
  // BOOP-341: the cap is applied after the BOOP-94 block above on
  // purpose: that block sets the ceiling, so capping first would let
  // a complexity decision narrow the ceiling with no second pass to
  // apply it.
  names = capPanelAtQuota(deps, names);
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
  state.failedExperts = expertFailed;
  deps.log("dispatch", "experts returned", {
    count: findings.length,
    names,
    lensRows: lensTelemetry.length,
    failed_experts: expertFailed.length,
  });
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
  state.failedExperts = merged.failedExperts.map((f) => ({
    name: f.name,
    err: new Error(f.error),
  }));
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


async function gatherSubStage(_ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  if (typeof overrides.gather === "function") {
    state.findings = overrides.gather(state.findings || []);
  } else {
    state.findings = gather(state.findings || []);
  }
  deps.log("gather", "de-duplicated findings", {
    count: (state.findings || []).length,
  });
}


async function killFilterSubStage(
  _ctx: Ctx,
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
    _ctx,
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
  const escalated = escalateFindings(state.findings);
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
        deps.log("prior-adjudications", "seeded from local run index", {
          source: "runs.jsonl",
          total: state.priorFindingsSummary?.total ?? 0,
          fixed: state.priorFindingsSummary?.fixed ?? 0,
          stillOpen: state.priorFindingsSummary?.stillOpen ?? 0,
          notVerifiable: state.priorFindingsSummary?.notVerifiable ?? 0,
          verifiedNonIssues: seeded.nonIssues.length,
        });
        return;
      }
      deps.log("prior-adjudications", "skipped (first review; no local prior runs found)");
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
    deps.log("prior-adjudications", "skipped (first review)");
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
    deps.log("prior-adjudications", "no prior findings to classify");
    return;
  }
  await storePriorAdjudications(prior.findings, prior.nonIssues, ctx, deps, state);
  deps.log("prior-adjudications", "classified prior findings", {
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
  if (hasFreshInfo && freshRuns.length === 0) {
    deps.log("meta-review", "re-pass skipped (no fresh work)", {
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
    deps.log("meta-review", "re-pass merge re-gated findings", {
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
  deps.log("meta-review", logEvent, {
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
  deps.log("meta-review", "challenge pass applied", {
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
    deps.log("meta-review", "findings approved by challenge pass", { pass });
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
    deps.log("meta-review", "no re-pass requested", {
      findings: findings.length,
    });
    return;
  }
  deps.log("meta-review", "re-dispatching experts", { reDispatch });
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
  deps.log("meta-review", "challenge pass repeated (no progress); stopping loop", {
    pass,
  });
  return true;
}

async function metaReviewSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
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
  deps.log("meta-review", "loop finished", {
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
  const record = (ran: boolean, generated: number, suppressed: number, rejected: number) => {
    state.adversaryTrapSummary = { ran, generated, suppressed, rejected };
  };
  // A test override replaces the pass wholesale, mirroring the
  // adversaryPass seam. Without one, the pass shares the adversary
  // pass's switches.
  if (!overrides.adversaryTrapPass && !adversaryEnabled(env)) {
    deps.log("adversary-traps", "disabled; nothing generated", { findings: findings.length });
    record(false, 0, 0, 0);
    return;
  }
  let result: AdversaryTrapResult;
  try {
    result = overrides.adversaryTrapPass
      ? await overrides.adversaryTrapPass(findings, ctx, deps)
      : await runTrapsPass(findings, ctx, deps);
  } catch (err) {
    // Fail-open: the pass is an enhancement, never a gate.
    deps.errlog("adversary-traps", "trap pass failed; nothing generated (fail-open)", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    record(false, 0, 0, 0);
    return;
  }
  const rejectedIds = new Set(
    (state.rejectedFindings || []).map((f) => f?.id).filter(Boolean),
  );
  // PR #738 review O1: the TRAP-N ids are minted per parse, so a
  // restored-state rerun of this stage can re-mint an id the ledger
  // already holds. The filter below is what keeps a re-gated death
  // dead, but the drop was silent — a fresh trap vanished with no log
  // and no count. The collision is logged so the counts stay honest.
  const collided = (result.traps || []).filter(
    (f) => f && f.id && rejectedIds.has(f.id),
  );
  if (collided.length > 0) {
    deps.log(
      "adversary-traps",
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
    "adversary-traps",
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


// applyDegradedReviewPresentation folds the BOOP-342 degraded-run
// presentation rules into one place: append the visible footer
// naming the tier default skill set (so it survives both the LLM
// narrator and the placeholder), and cap a high confidence at
// medium. Called once after the review is built; the run itself
// already dispatched from the resolved menu, so these rules only
// change what the author reads.
function applyDegradedReviewPresentation(
  state: State,
  ctx: Ctx,
  deps: Deps,
): void {
  if (!state.classifierDegraded || !state.review) return;
  if (state.review.summary) {
    const panel = (state.lensTelemetry || [])
      .map((l) => l.lens)
      .filter(Boolean);
    const tier = ctx.skillsTier ? ` (${ctx.skillsTier})` : "";
    const note =
      `\n\n---\n\n> Classification was unavailable for this run.` +
      ` The review used the tier default skill set${tier}` +
      ` (${panel.join(", ") || "none dispatched"}) instead of a PR-type tailored panel.`;
    state.review = {
      ...state.review,
      summary: `${state.review.summary}${note}`,
    };
  }
  // Demote a high rating to medium so the author reads the review
  // at its real coverage. "low" stays "low" (failed experts /
  // narrator failure paths already set it).
  if (state.review.confidence === "high") {
    state.review = { ...state.review, confidence: "medium" };
    deps.log("narrate", "confidence capped (classifier degraded)", {
      from: "high",
      to: "medium",
    });
  }
}

// reapplyAddressedSignal is the narrate-stage half of BOOP-318:
// meta-review and the adversary pass run after the prior-findings
// stage and can merge or re-raise a finding, so the cap is applied
// again at the last point before the findings are fixed. Exported for
// its own test; idempotent because a capped finding is already
// `optional`.
export function reapplyAddressedSignal(state: Pick<State, "findings" | "addressedSignal">): number {
  if (!state.addressedSignal || state.addressedSignal.length === 0) return 0;
  return applyIgnoredSignal(state.findings ?? [], state.addressedSignal);
}

type NarrateReviewPlan = {
  findings: Finding[];
  walkthrough: string;
  walkthroughIsPlaceholder: boolean;
  narrateCtx: Ctx;
  narrateDeps: Deps;
};

function narratorFindings(state: State): Finding[] {
  // BOOP-360 (ADR-RETRO-C-04): verified non-issues never enter the
  // narrator's source list. The reconciler numbers table rows by
  // position within each severity tier, so the narrator's view and the
  // reconciler's index must hold the same findings in the same order —
  // a non-issue in the list would shift every later row in its tier
  // and can pin one finding's prose onto another (the boop-210
  // misattribution class). A non-issue is not source material to flag
  // anyway; it renders under "Non-Issues" from state.findings, which
  // the reconciler reads after the narrator has run.
  return (state.findings || []).filter((f) => f?.kind !== "non-issue");
}

function addReadingCoverageGap(
  ctx: Ctx,
  deps: Deps,
  state: State,
  coverageGaps: string[],
): void {
  // BOOP-308: the one-time reading-coverage pre-flight. Computed once
  // here, at the first (and only) post, from the paths the read tools
  // touched during the run. Generated files are exempt inside the
  // helper. A selection-less run has no scope to measure, so it is
  // never nudged. This adds a coverage gap, never a blocking gate.
  if (!state.selection || !state.readCoverage) return;
  const unread = unreadReviewedPaths(state.readCoverage, state.selection.reviewedPaths);
  const nudge = renderReadingCoverageNudge(unread);
  if (!nudge) return;
  coverageGaps.push(nudge);
  deps.log("narrate", "reading-coverage nudge fired", {
    unread: unread.length,
    selected: state.selection.reviewedPaths.length,
  });
}

function availableTestsBlock(deps: Deps, state: State): string {
  // BOOP-8: also inject the pre-rendered <available-tests>
  // block from the setup manifest. Empty string when the
  // manifest declares no tests; non-empty -> the prompt builder
  // inlines the block so the model knows which tests are wired
  // up via run_command. The block lives on a copy of ctx (the
  // shared Ctx is not mutated).
  let availableTests = state.setupManifest
    ? availableTestsMessage(state.setupManifest)
    : "";
  // BOOP-110: when the repo has a graph, append the tests this PR
  // actually touches. Gated on the same flag AND the same index
  // probe as the briefing + tool, so a repo without a graph is
  // untouched. `affectedTests` is computed once in the code-graph
  // sub-stage; here we only render it.
  const affected = state.affectedTests ?? [];
  if (deps.codeGraphAvailable && affected.length > 0) {
    // Both sections are kept, as two sibling blocks with their own
    // tags. Dropping the manifest list would hide tests the repo
    // can run; dropping the graph list would put every declared
    // test back on equal footing, which is the status quo this
    // ticket exists to fix. The graph section says which is which,
    // so the model can prefer it without losing the other.
    availableTests = [availableTests, affectedTestsMessage(affected)]
      .filter(Boolean)
      .join("\n");
  }
  return availableTests;
}

function buildNarrateCtx(
  ctx: Ctx,
  deps: Deps,
  state: State,
  findings: Finding[],
  walkthroughIsPlaceholder: boolean,
  coverageGaps: string[],
): Ctx {
  // Inject the prior-findings block + walkthrough-placeholder flag
  // into a Ctx the prompt builder can read. Ctx is shared across
  // stages so we pass a copy, not a mutation. The placeholder
  // flag tells the prompt builder to shrink its data section —
  // the narrator should not be asked to orient on a "(walkthrough
  // unavailable)" line and then forced to either hallucinate or
  // refuse. The 2026-08-28 qubitquilt/boop#214 incident is the
  // canonical failure: narrator saw a 197-char apology, made 1–2
  // tool calls, and exited without the structured block.
  //
  // CRITICAL: the narrate ctx must carry the walkthrough, the
  // findings, and the dispatched skill list. Pre-2026-09 this
  // ctx never did — buildBoopPrompt saw an empty
  // ctx.walkthrough, flipped to single-LLM mode, and inlined
  // ALL lens files while the experts' findings never reached
  // the narrator at all (the 2026-09-08 runs: 94,624-byte
  // narrator prompt = SKILL + persona + 7 lenses, zero
  // walkthrough, zero findings — the narrator silently
  // re-reviewed the diff itself). Always spread; never mutate
  // the shared ctx.
  const dispatchedSkills = (state.lensTelemetry || []).map((l) => l.lens).filter(Boolean);
  return {
    ...ctx,
    walkthrough: state.walkthrough || "",
    // The filtered list — the same one the failure paths below read —
    // not state.findings: verified non-issues (BOOP-360) must not
    // reach the narrator's source material.
    findings,
    dispatchedSkills,
    priorFindingsBlock: state.priorFindingsSummary?.block || "",
    coverageGaps,
    testGapClusters: state.testGapClusters,
    walkthroughIsPlaceholder,
    availableTests: availableTestsBlock(deps, state),
    // BOOP-108: the briefing rides along in the spread. Setting
    // it here rather than mutating the shared ctx is the same
    // contract the comment above describes for walkthrough and
    // findings — the narrator's prompt must see it, and a
    // mutation would leak it into stages that run later.
    codeGraphBlock: ctx.codeGraphBlock,
  };
}

async function prepareNarrateReview(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<NarrateReviewPlan> {
  const findings = narratorFindings(state);
  const walkthrough = state.walkthrough || "";
  const walkthroughIsPlaceholder = walkthrough.startsWith(
    "(walkthrough unavailable",
  );
  // Thread failed experts through deps so walkthroughCoverageGaps
  // can surface them in the narrator's TL;DR ("expert api-design
  // skipped: no lens file mapped"). The dispatch stage populates
  // state.failedExperts from runExperts' partial-failure result;
  // the narrator reads them as coverage gaps alongside rtk-disabled.
  const depsForNarrate: Deps =
    state.failedExperts && state.failedExperts.length > 0
      ? ({ ...deps, failedExperts: state.failedExperts } as Deps)
      : deps;
  // BOOP-65: the narrator's SDK call streams to
  // streams/<runId>/narrate/. Applies to every narrator path
  // below (override, default, placeholder) since they all read
  // the sink off deps.
  const narrateDeps = withStreamSink(depsForNarrate, "narrate");
  const coverageGaps = [...walkthroughCoverageGaps(ctx, narrateDeps)];
  addReadingCoverageGap(ctx, deps, state, coverageGaps);
  // Degraded classifier → tell the author the panel was the
  // fallback light pool. Without this, a review that ran
  // design-pattern + readability instead of the deep lens
  // reads as a full-coverage approval (the 2026-09-08 local
  // run: classify aborted, the panel collapsed, and the
  // summary still posted confidence "high").
  if (state.classifierDegraded) {
    const panel = (state.lensTelemetry || []).map((l) => l.lens).filter(Boolean).join(", ");
    coverageGaps.push(
      `classifier failed; the review ran the fallback expert panel` +
        ` (${panel || "none dispatched"}) — deeper lenses did not run`,
    );
  }
  // Mirror the computed gaps on state so the artifact writer
  // (and any future consumer of finalState) sees what the
  // narrator was told. The boop-210-5 retro: the in-run
  // narrator prompt was correct ("rtk disabled"), but the
  // artifact's coverage.json was always empty because the
  // local-run wrapper held a hard-coded `[]`. Pin the real
  // value on state at the source.
  state.coverageGaps = coverageGaps;
  return {
    findings,
    walkthrough,
    walkthroughIsPlaceholder,
    narrateCtx: buildNarrateCtx(
      ctx,
      deps,
      state,
      findings,
      walkthroughIsPlaceholder,
      coverageGaps,
    ),
    narrateDeps,
  };
}

function throwNarratorParseError(review: Review): void {
  if (!(review.parseError || !review.summary)) return;
  const reason = review.parseError || "summary empty";
  const sizes = review._rawLlmOutput ? `stdout=${review._rawLlmOutput.length}` : "stdout=0";
  const err = new Error(`narrator parse failed (${reason}; ${sizes})`);
  // Error.name is a non-writable own property in V8; a
  // plain assignment is a no-op. Use defineProperty so
  // buildNarratorFailureReview's `errorName` field and
  // the narrate errlog both surface "NarratorParseError"
  // and an operator can grep for it. The boop-214-v2-9
  // incident was hard to distinguish from a generic empty
  // completion; this name is the search hook.
  Object.defineProperty(err, "name", {
    value: "NarratorParseError",
    writable: true,
    configurable: true,
  });
  throw err;
}

async function runDefaultNarrator(
  deps: Deps,
  state: State,
  plan: NarrateReviewPlan,
): Promise<void> {
  // Durable-review path. The narrator's SDK call can fail
  // for reasons the dispatcher can't predict: HTTP402
  // (in-flight budget exhausted — the boop-214-v2-6
  // incident), network timeout, model refused to respond,
  // etc. When this happens, the run's experts already
  // produced valid findings; throwing them away on a
  // narrator-side error wastes the entire review's token
  // budget. Instead we wrap the call in a try/catch
  // and on failure synthesize a Review that:
  //   - carries inlineComments derived from the
  //     findings (so the inlines stage posts them)
  //   - has a partial-failure summary body that names
  //     the failure mode (so the author reads "narrator
  //     failed, but findings below are valid")
  //   - confidence is `low` (consistent with QUB-1)
  // The summary stage still fires (the summary body
  // is non-empty), the inlines stage fires (comments
  // are populated), and the review reaches GitHub.
  //
  // Two failure modes converge here:
  //
  //   1. The SDK throws (HTTP402, network, abort). The
  //      catch below synthesises a partial-failure
  //      Review from the findings. Pre-fix the catch
  //      returned an empty Review with parseError set
  //      and the summary gate rejected it (the
  //      boop-214-v2-6 incident).
  //
  //   2. The SDK returns cleanly (code 0, killed=false)
  //      but parseReviewOutput could not extract a
  //      structured block — the model emitted a
  //      think-aloud sentence and stopped. The
  //      orchestrator returns a Review with parseError
  //      set and summary:"". Without the throw below,
  //      the empty summary passes through to the macro
  //      summary gate, which rejects the run before the
  //      inlines stage can post the experts' valid
  //      findings (the boop-214-v2-9 incident: 8 valid
  //      findings, 0 posted). Routing the parse-failure
  //      case into the same synthesis path makes the
  //      run durable: the findings ship to GitHub
  //      alongside a summary that names the failure
  //      mode and a low confidence rating.
  try {
    state.review = await defaultRunNarrator(
      state.openrouterApiKey || "",
      plan.narrateCtx,
      plan.narrateDeps,
    );
    if (state.review) throwNarratorParseError(state.review);
  } catch (err) {
    // BOOP-386: permanent 402 (account out of credits) fails
    // immediately — no partial-failure synthesis, no placeholder
    // review, no stage retries. The shared guard logs, stamps
    // nonRetryable (the stage retry helper honours the flag),
    // and rethrows; the run ends with a status comment that
    // names credit exhaustion so the author knows what happened.
    rethrowIfPermanent402(err, deps.errlog, "narrate", {
      findingCount: plan.findings.length,
    });
    const failedExperts = state.failedExperts || [];
    deps.errlog("narrate", "narrator failed; synthesising partial-failure review", {
      error: String(err instanceof Error ? err.message : err),
      errorName: err instanceof Error ? err.name : undefined,
      findingCount: plan.findings.length,
      failedExperts: failedExperts.length,
    });
    state.review = buildNarratorFailureReview(
      plan.findings,
      err,
      plan.walkthroughIsPlaceholder,
      failedExperts,
      plan.walkthrough,
    );
  }
}

async function produceNarrateReview(
  _ctx: Ctx,
  deps: Deps,
  state: State,
  plan: NarrateReviewPlan,
  overrides: Overrides,
): Promise<void> {
  if (typeof overrides.runNarrator === "function") {
    const skillFn = overrides.runNarrator;
    state.review = await skillFn(
      state.openrouterApiKey || "",
      plan.narrateCtx,
      plan.narrateDeps,
    );
    return;
  }
  if (typeof overrides.narrate === "function") {
    state.review = await overrides.narrate(plan.findings, plan.narrateCtx, plan.narrateDeps);
    return;
  }
  if (plan.findings.length === 0) {
    const failedExpertCount = state.failedExperts?.length ?? 0;
    deps.log("narrate", "placeholder used (0 findings)", {
      walkthrough_chars: plan.walkthrough.length,
      walkthrough_is_placeholder: plan.walkthroughIsPlaceholder,
      failed_experts: failedExpertCount,
      // The QUB-1 confidence contract: 0 findings + 0 failed
      // experts → high (real approval); 0 findings + any
      // failed experts → low (audit didn't actually run). The
      // boop-214-v2-4 incident: confidence stayed high when
      // both dispatched experts aborted on timeout, which
      // read as "approved" to the author.
      placeholder_variant: failedExpertCount > 0 ? "partial-failure" : "clean",
    });
    state.review = placeholderNarrate(
      plan.findings,
      plan.walkthrough,
      plan.walkthroughIsPlaceholder,
      plan.narrateCtx,
      plan.narrateDeps,
    );
    return;
  }
  await runDefaultNarrator(deps, state, plan);
}

type AnchoredReview = Awaited<ReturnType<typeof anchorReviewInlines>>;

async function anchorNarrateReview(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<AnchoredReview | null> {
  // BOOP-438: resolve snippet anchors before reconciliation. A
  // comment the narrator anchored with an `existing_code` snippet
  // gets its line from the diff/file matcher; a comment that cannot
  // be anchored is pulled out of the postable set. Comments with no
  // snippet (legacy output) keep their model line and are untouched.
  const preAnchorReview = state.review;
  if (!preAnchorReview) {
    // The narrate stage always assigns state.review (placeholder,
    // defaultRunNarrator, or buildNarratorFailureReview). If
    // we land here something upstream bypassed those paths — bail
    // with a parseFailed so the runner refuses to post a half-baked
    // summary.
    state.parseFailed = true;
    state.failureReason = "narrate returned no Review";
    return null;
  }
  const anchoredReview = await anchorReviewInlines(preAnchorReview, ctx, deps);
  state.review = anchoredReview.review;
  state.unanchoredInlineCount = anchoredReview.unanchored.length;
  // BOOP-356: the folded rows themselves, with the resolved
  // path-in-diff marker, for the local artifact writer
  // (findings.json's `unanchored` array). The scripts read State —
  // they never re-resolve anchors. The rows strip to what the
  // artifact needs (path, id, body, marker); the line-0 sentinel and
  // the failed snippet stay internal.
  state.unanchoredInlines = anchoredReview.unanchored.map((c) => ({
    path: c.path,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(typeof c.pathInDiff === "boolean" ? { pathInDiff: c.pathInDiff } : {}),
  }));
  // BOOP-301: the anchored snippet is the finding's line-independent
  // identity. Copy it onto the canonical finding now, while the inline
  // and the finding are in the same place; the end-of-run findings POST
  // ships it to the receiver, which keys pr_findings on it.
  state.findings = attachFindingSnippets(
    state.findings || [],
    state.review.inlineComments,
  );
  return anchoredReview;
}

async function reconcileNarrateSummary(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<ReturnType<typeof reconcileSummary>> {
  // Reconcile the summary's findings table against the canonical
  // kill-filter output. The narrator LLM is allowed to renumber /
  // rephrase rows, but a maintainer scanning the table should not
  // see severity tags that disagree with the underlying finding —
  // that disagreement was the boop-210 incident (summary B1
  // referenced handler.go:1213; the actual Blocking was at
  // installations.go:191). This is a deterministic post-process;
  // it cannot promote a finding the narrator missed, only correct
  // rows whose path:line / severity disagree with the source.
  const review = state.review!;
  const reconciliation = reconcileSummary(
    review.summary || "",
    state.findings || [],
    review.inlineComments,
    // BOOP-361: the scope's changed-file set is the adjacent bucket's
    // definition — a finding outside it cannot carry a PR tier
    // (ADR-RETRO-C-03). scopeForRun memoized the scope on ctx during the
    // anchoring call above, so a resumed pod whose scope sub-stage a
    // prior pod passed still reads the set here. An unresolvable scope
    // leaves it undefined: every finding then tiers as before, because a
    // set nobody established must not demote findings.
    ctx.scope?.changedFiles,
  );
  if (reconciliation.report.rowsAdjacent > 0) {
    deps.log("narrate", "out-of-scope findings moved to Adjacent observations", {
      count: reconciliation.report.rowsAdjacent,
      paths: reconciliation.report.adjacentRows.slice(0, 5).map((r) => r.path),
    });
  }
  if (reconciliation.report.nonIssuesRendered > 0) {
    // BOOP-360: the verified non-issues reached the posted summary —
    // the run log names the count so a missing section is a visible
    // failure, not a silent one.
    deps.log("narrate", "verified non-issues rendered under Non-Issues", {
      count: reconciliation.report.nonIssuesRendered,
    });
  }
  // BOOP-94 decision 6: the reconciler patches rows against the
  // findings ledger and so catches a row that OMITS a finding, but
  // not one that MISATTRIBUTES a finding to the wrong id. One
  // `noul` per rendered row closes that gap. Mismatches are
  // logged, not patched — the inline comment is the finding's
  // canonical home, so rewriting prose to fix a row would
  // diverge from it.
  for (const rowId of await checkAttribution(
    extractSummaryRows(reconciliation.summary),
    Object.fromEntries((state.findings || []).map((f) => [f.id, f])),
    ctx,
    deps,
  )) {
    deps.log("narrate", "summary row misattributes its finding", { id: rowId });
  }
  if (reconciliation.summary !== review.summary) {
    state.review = { ...review, summary: reconciliation.summary };
  }
  return reconciliation;
}

type NarratePartition = {
  adjacentRouted: FoldedInline[];
  foldable: FoldedInline[];
  foldRenderedEntries: DedupeRecordEntry[];
  foldRenderedIds: Set<string>;
  findingsById: Map<string, Finding>;
};

function partitionUnanchored(
  ctx: Ctx,
  state: State,
  anchoredReview: AnchoredReview,
  reconciliation: ReturnType<typeof reconcileSummary>,
): NarratePartition {
  // BOOP-438: an unanchorable finding must not be rendered twice. It
  // was stripped from `inlineComments` above, so the reconciler could
  // only fall back to the canonical pin — a `path:line` the placement
  // check then strips, leaving an empty File : Line cell beside the
  // same finding in prose. Drop that row and render the finding once,
  // in the "Findings without a resolved anchor" section. The drop
  // count goes to the run log so a wrong drop is visible, not silent.
  //
  // BOOP-361: a folded comment whose path sits outside the changed-file
  // set renders under "Adjacent observations", not under the fold
  // section — the fold's presented table derives a tier badge from the
  // id prefix, and no tier applies to a file this PR does not change
  // (ADR-RETRO-C-03). Two exclusions keep the finding single-rendered:
  // a comment whose id the reconciler already moved (its finding is an
  // adjacent bullet carrying the canonical body — the narrator's inline
  // text is a paraphrase of it) and a comment the route promotes to an
  // adjacent bullet itself. The marker is only evidence when the set it
  // was measured against is populated — an empty set says nothing about
  // membership (the validator's rule: doubt reviews more) — and a
  // comment folded without a resolvable scope carries no marker at all.
  // Both keep today's fold. The routing is computed before the gate
  // below so the dedupe record's filter can read it.
  const scopeUsable = (ctx.scope?.changedFiles ?? []).length > 0;
  // Both sides normalize through the shared parser (BOOP-361 review
  // round 2, F2): a row spelled `b1` and an inline tagged `B-1` name
  // the same finding, the same resolution the record filter below
  // reads, so a spelling mismatch cannot double-render it.
  const adjacentIds = new Set(
    reconciliation.report.adjacentRows
      .map((r) => parseNarratorTag(r.narratorId))
      .filter((v): v is string => v != null),
  );
  const alreadyAdjacent = (c: { narratorId?: string }): boolean => {
    const tag = parseNarratorTag(c.narratorId);
    return tag != null && adjacentIds.has(tag);
  };
  const adjacentRouted = scopeUsable
    ? anchoredReview.unanchored.filter(
        (c) => c.pathInDiff === false && !alreadyAdjacent(c),
      )
    : [];
  const foldable = anchoredReview.unanchored.filter(
    (c) => !(scopeUsable && c.pathInDiff === false) && !alreadyAdjacent(c),
  );
  // BOOP-82: canonical findings the fold section renders. A foldable
  // comment's narrator tag names the finding whose row dropFindingsRows
  // removes and whose body the fold re-renders as prose — the finding
  // is visible, but as prose, so it belongs to the partition's folded
  // term (folded into prose, the record's existing semantic) and must
  // not render a second time in the overflow section. A comment whose
  // tag resolves to nothing (id-less, out of range) names no finding:
  // its row was never dropped on the tag (dropFindingsRows is
  // id-keyed), so the finding it may sit beside stays row-accounted.
  const findingsById = new Map((state.findings || []).map((f) => [f?.id ?? "", f]));
  const foldRenderedEntries: DedupeRecordEntry[] = [];
  const foldRenderedIds = new Set<string>();
  for (const c of foldable) {
    const canonicalId = narratorTagToCanonicalId(c.narratorId, state.findings || []);
    if (!canonicalId || foldRenderedIds.has(canonicalId)) continue;
    foldRenderedIds.add(canonicalId);
    const f = findingsById.get(canonicalId);
    foldRenderedEntries.push({
      id: canonicalId,
      path: f?.path ?? c.path,
      line: typeof f?.line === "number" ? f.line : 0,
      foldedInto: null,
      method: "anchorless-fold",
    });
  }
  return { adjacentRouted, foldable, foldRenderedEntries, foldRenderedIds, findingsById };
}

async function applyUnanchoredFolding(
  ctx: Ctx,
  deps: Deps,
  state: State,
  anchoredReview: AnchoredReview,
  partition: NarratePartition,
): Promise<void> {
  if (anchoredReview.unanchored.length === 0) return;
  // The anchored set is threaded from the resolver's own result, not
  // re-read off `state.review`: the ownership guard needs to know
  // exactly which ids the anchored comments claim, and a fallback to
  // an empty array would silently drop that guard.
  const dropped = dropFindingsRows(
    state.review?.summary || "",
    {
      unanchored: anchoredReview.unanchored,
      anchored: anchoredReview.review.inlineComments,
    },
  );
  let summary = dropped.summary;
  if (partition.adjacentRouted.length > 0) {
    summary = appendAdjacentObservations(
      summary,
      partition.adjacentRouted.map((c) => ({ path: c.path, body: c.body })),
    );
  }
  state.review = {
    ...state.review!,
    summary: foldUnanchoredIntoSummary(summary, partition.foldable),
  };
  deps.log("narrate", "unanchored inline findings folded into the summary", {
    count: partition.foldable.length,
    rowsDropped: dropped.rowsDropped,
    ...(partition.adjacentRouted.length > 0
      ? { adjacentRouted: partition.adjacentRouted.length }
      : {}),
  });
}

function routedCanonicalIds(state: State, partition: NarratePartition): Set<string> {
  return new Set(
    partition.adjacentRouted
      .map((c) => narratorTagToCanonicalId(c.narratorId, state.findings || []))
      .filter((v): v is string => v != null),
  );
}

function renderOverflowRows(state: State, partition: NarratePartition, reconciliation: ReturnType<typeof reconcileSummary>): OverflowRow[] {
  // BOOP-82: compute the invisible set and render it. A posted canonical
  // finding is visible when the comment shows it — as a posted inline
  // comment OR a kept table row ("inlined ∨ tabled"). The reconciler's
  // canonicalFolded names the no-row candidates; four exclusions keep a
  // finding from rendering twice or from misreporting its visibility:
  //   - routedCanonicalIds — the finding renders as an Adjacent
  //     observation (BOOP-361's route).
  //   - foldRenderedIds    — the finding renders in the "Findings
  //     without a resolved anchor" section (BOOP-438's fold).
  //   - inlineRenderedIds  — the finding's inline comment posts on the
  //     diff even though no row represents it (visible = inlined ∨
  //     tabled, so it is not invisible).
  // The first OVERFLOW_MAX_ROWS render under "Also flagged (not
  // inlined)", between Inline comments and Non-Issues; the rest stay
  // invisible (bundle only) and count as folded below.
  const routed = routedCanonicalIds(state, partition);
  const inlineRenderedIds = inlineRenderedCanonicalIds(
    state.findings || [],
    state.review?.inlineComments,
  );
  const candidates = (reconciliation.report.canonicalFolded || []).filter(
    (e) =>
      !routed.has(e.id) &&
      !partition.foldRenderedIds.has(e.id) &&
      !inlineRenderedIds.has(e.id),
  );
  const overflowList = candidates.slice(0, OVERFLOW_MAX_ROWS);
  return overflowList.map((e) => {
    const f = partition.findingsById.get(e.id);
    const bodyFirst = ((f?.body || "").split("\n")[0] ?? "").trim();
    return {
      id: e.id,
      severity: f?.severity ?? "info",
      path: e.path,
      line: e.line,
      title: (f?.title || bodyFirst || "").trim(),
    };
  });
}

async function renderOverflowAndRecord(
  ctx: Ctx,
  deps: Deps,
  state: State,
  partition: NarratePartition,
  reconciliation: ReturnType<typeof reconcileSummary>,
): Promise<OverflowRow[]> {
  // BOOP-361 (review, F4): routedCanonicalIds drops the entries the
  // adjacent route promoted, so the artifact says rendered-adjacent
  // instead of merged-into-prose. A routed comment whose tag resolves
  // to nothing (out of range, id-less) names no finding, drops no
  // entry, and keeps the record honest rather than guessing by path —
  // the same proximity-not-ownership rule the fold's drop applies.
  const overflowRows = renderOverflowRows(state, partition, reconciliation);
  const routed = routedCanonicalIds(state, partition);
  state.overflowRows = overflowRows;
  const overflowCandidates = reconciliation.report.canonicalFolded || [];
  if (overflowRows.length > 0 && state.review) {
    const hiddenCount = overflowCandidates.length - overflowRows.length;
    state.review = {
      ...state.review,
      summary: appendAlsoFlaggedSection(state.review.summary, overflowRows, hiddenCount),
    };
    deps.log("narrate", "findings beyond the table rendered under Also flagged", {
      overflow: overflowRows.length,
      ...(hiddenCount > 0 ? { hidden: hiddenCount } : {}),
    });
  }
  // Pin the folded-findings record — the invariant's hidden term
  // (2026-09-16 retro, action item 4 + BOOP-82's partition): posted
  // canonical findings the summary shows neither as a Findings-table
  // row nor in the Also-flagged section. Three kinds land here:
  // no-row entries the section does not render — narrator folds and
  // reconciler drops minus the overflow-rendered, adjacent-routed, and
  // fold-rendered ones (a no-row finding whose inline posts keeps its
  // entry: the record is the no-row accounting the invariant reads, so
  // the terms stay disjoint) —, findings the unanchored fold rendered
  // as prose (foldRenderedEntries — "folded into prose", the record's
  // existing semantic), and findings beyond the overflow cap. The
  // artifact's findings ledger lists every posted finding; this record
  // plus the overflow rows is the bridge to the comment the author
  // reads, and the run log line makes the merge visible without
  // opening the artifact. posted − unanchored == comment rows + folded
  // + overflow.
  state.dedupeRecord = [
    ...overflowCandidates.filter(
      (e) =>
        !routed.has(e.id) &&
        !overflowRows.some((row) => row.id === e.id) &&
        !partition.foldRenderedIds.has(e.id),
    ),
    ...partition.foldRenderedEntries,
  ];
  if (state.dedupeRecord.length > 0) {
    deps.log("narrate", "findings folded away from the posted comment", {
      folded: state.dedupeRecord.length,
      overflow: overflowRows.length,
      samples: state.dedupeRecord.slice(0, 3).map((d) => ({
        id: d.id,
        foldedInto: d.foldedInto,
      })),
    });
  }
  return overflowRows;
}

async function narrateSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const reapplied = reapplyAddressedSignal(state);
  if (reapplied > 0) {
    deps.log("narrate", "re-applied addressed signal after adversary", {
      deprioritized: reapplied,
    });
  }
  const plan = await prepareNarrateReview(ctx, deps, state);
  await produceNarrateReview(ctx, deps, state, plan, overrides);
  const anchoredReview = await anchorNarrateReview(ctx, deps, state);
  if (!anchoredReview) return;
  const reconciliation = await reconcileNarrateSummary(ctx, deps, state);
  const partition = partitionUnanchored(ctx, state, anchoredReview, reconciliation);
  await applyUnanchoredFolding(ctx, deps, state, anchoredReview, partition);
  await renderOverflowAndRecord(ctx, deps, state, partition, reconciliation);
  applyDegradedReviewPresentation(state, ctx, deps);
  const telemetry = state.review?.telemetry ?? null;
  deps.log("narrate", "narrator returned", {
    summaryBytes: state.review?.summary ? state.review.summary.length : 0,
    inlineCount: state.review?.inlineComments
      ? state.review.inlineComments.length
      : 0,
    confidence: state.review?.confidence,
    table_reconcile: reconciliation.report,
    ...(telemetry
      ? {
          cost_usd: telemetry.costUsd,
          tokens_in: telemetry.inputTokens,
          tokens_out: telemetry.outputTokens,
          step_count: telemetry.stepCount,
        }
      : {}),
  });
}

// computeInlineKeySet returns the set of (path, line)
// placement keys for the review's inline comments. The
// summary's path:line references are compared against
// this set to enforce the inline-only rule (a path:line
// in the summary with no matching inline is dropped).
//
// Lives here (not in comments.ts) because postReview is
// called before postInlineComments in the stage order —
// the runner pre-computes the keys from the same source
// the inlines stage uses.
function computeInlineKeySet(
  comments: Review["inlineComments"] | undefined,
): ReadonlySet<string> {
  const set = new Set<string>();
  if (!comments) return set;
  for (const c of comments) {
    if (!c || !c.path || !Number.isInteger(c.line) || c.line <= 0) continue;
    set.add(inlineLocationKey(c));
  }
  return set;
}

// attachFindingSnippets copies each anchored inline's `existingCode`
// onto the canonical finding it names. The match uses the same
// `B1` / `B-1` normalizer the reconciler uses. A finding with no
// inline keeps no snippet and falls back to the v1 fingerprint; the
// function never invents an anchor.
export function attachFindingSnippets(
  findings: Finding[],
  inlines: Review["inlineComments"],
): Finding[] {
  const snippetById = new Map<string, string>();
  for (const inline of inlines || []) {
    if (!inline?.existingCode) continue;
    const id = parseNarratorTag(inline.narratorId);
    if (id) snippetById.set(id, inline.existingCode);
  }
  if (snippetById.size === 0) return findings;
  return findings.map((f) => {
    const id = parseNarratorTag(f.id) ?? f.id;
    const snippet = snippetById.get(id);
    return snippet ? { ...f, snippet } : f;
  });
}

// attachFindingCommentIds copies each landed inline's GitHub
// review-comment id onto the canonical finding it names (BOOP-437).
// The match uses the same `B1` / `B-1` normalizer
// attachFindingSnippets uses; the map is keyed by canonical narrator
// id (postInlineComments normalizes at the source). A finding whose
// inline failed to post or never existed keeps no id — the receiver's
// thread map skips it instead of caching a wrong one.
export function attachFindingCommentIds(
  findings: Finding[],
  commentIds: ReadonlyMap<string, number>,
): Finding[] {
  if (!commentIds || commentIds.size === 0) return findings;
  return findings.map((f) => {
    const id = parseNarratorTag(f.id) ?? f.id;
    const cid = commentIds.get(id);
    return cid ? { ...f, postedCommentId: cid } : f;
  });
}

// FoldedInline is one comment the resolver folded to the line-0
// sentinel, plus the resolved path-in-diff marker when the resolver
// produced one (BOOP-356). The no-checkout / failed-scope folds happen
// without a resolvable scope, so those rows carry no marker — unknown,
// not "out of diff".
type FoldedInline = InlineComment & { pathInDiff?: boolean };

// foldSnippetComments folds every snippet-bearing comment to the
// line-0 sentinel and leaves snippet-less (legacy) comments in the
// review untouched. One owner for the fold policy: the no-checkout and
// failed-scope branches both use it, so a change to what "folded"
// means lands in one place.
function foldSnippetComments(
  review: Review,
  comments: Review["inlineComments"],
  stage: string,
  message: string,
  deps: Deps,
): { review: Review; unanchored: FoldedInline[] } {
  const unanchored: FoldedInline[] = comments
    .filter((c) => c && c.existingCode)
    .map((c) => ({ ...c, line: 0, endLine: 0 }));
  const rest = comments.filter((c) => !(c && c.existingCode));
  deps.errlog(stage, message, { unanchored: unanchored.length });
  return { review: { ...review, inlineComments: rest }, unanchored };
}

// anchorReviewInlines resolves the BOOP-438 snippet anchors for every
// inline comment, then splits the review into postable and folded
// (summary-only) comments. "Postable" is about the line, not the
// match: an in-scope guess is postable with anchored=false. Comments
// with no `existingCode` are left exactly as parsed — the legacy path.
//
// The diff is fetched once, only when at least one comment carries a
// snippet (so legacy reviews pay nothing). A failed fetch yields an
// empty diff list, which folds the snippet comments to the line-0
// sentinel rather than posting lines outside the diff.
async function anchorReviewInlines(
  review: Review,
  ctx: Ctx,
  deps: Deps,
): Promise<{ review: Review; unanchored: FoldedInline[] }> {
  const comments = review.inlineComments || [];
  if (!comments.some((c) => c && c.existingCode)) {
    return { review, unanchored: [] };
  }
  const repoDir = deps.paths?.repoDir;
  if (!repoDir) {
    // No checkout to resolve against. Every snippet comment is
    // unanchorable — never guessed.
    return foldSnippetComments(
      review,
      comments,
      "narrate",
      "no repo dir to resolve snippet anchors; folding them",
      deps,
    );
  }
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    // Scope resolution failed; fold snippet comments rather than guess.
    return foldSnippetComments(
      review,
      comments,
      "narrate",
      "scope resolution failed; folding snippet comments",
      deps,
    );
  }
  const range = scopeRange(ctx);
  const diffs =
    (await fetchDiffForAnchoring(deps.execFile, repoDir, range, { log: deps.log })) ||
    [];
  const readFile = (p: string): Promise<string | null> =>
    readRepoFileText(deps.fs, repoDir, p);
  const { postable, folded } = await resolveReviewAnchors(comments, {
    diffs,
    readFile,
    changedFiles: scope.changedFiles,
  });
  deps.log("narrate", "resolved inline snippet anchors", {
    inspected: comments.length,
    postable: postable.length,
    folded: folded.length,
    relocated: postable.filter((c) => c.relocated).length,
  });
  const postableComments: Review["inlineComments"] = postable.map((c) => ({
    path: c.path,
    line: c.line,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(c.existingCode ? { existingCode: c.existingCode } : {}),
    ...(Number.isInteger(c.endLine) ? { endLine: c.endLine } : {}),
  }));
  const foldedComments: FoldedInline[] = folded.map((c) => ({
    path: c.path,
    line: 0,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(c.existingCode ? { existingCode: c.existingCode } : {}),
    // BOOP-356: the resolver's path-in-diff marker rides the folded
    // row into State so the local artifact writer can expose it.
    pathInDiff: c.pathInDiff,
  }));
  return {
    review: { ...review, inlineComments: postableComments },
    unanchored: foldedComments,
  };
}

// foldUnanchoredIntoSummary appends the BOOP-438 unanchorable findings
// to the summary so they are visible without ever being pinned to a
// guessed line. Invariant `dropFindingsRows` relies on: every comment
// passed here must land in the summary. The drop deletes a row only
// because the caller folds that finding's body, so a body lost here is
// a finding lost from the posted review. The section is plain prose
// (no `path:line`), so postReview's placement check leaves it intact;
// the bodies are capped so a long comment cannot blow out the summary.
function foldUnanchoredIntoSummary(
  summary: string,
  unanchored: Review["inlineComments"],
): string {
  if (unanchored.length === 0) return summary;
  // unanchoredBullet (summary_format.ts) owns the bullet grammar; the
  // presented-form parser reads the same module, so a shape change
  // fails there instead of silently reverting the section to a list.
  const lines = unanchored.map((c) =>
    unanchoredBullet(
      c.narratorId,
      c.path || "",
      (c.body || "").split("\n")[0]!.trim().slice(0, 300),
    ),
  );
  return [
    summary.trimEnd(),
    "",
    "## Findings without a resolved anchor",
    "",
    "These findings could not be anchored to a line in the diff — the " +
      "code they describe did not match the reviewed lines. They are listed " +
      "here so they are not lost; no line was guessed.",
    "",
    ...lines,
  ].join("\n");
}

// --- ste-lint-mechanical sub-stage --------------------------------------

// ste-lint-mechanical runs the deterministic STE linter
// (apps/runner/src/lib/ste-lint.ts) against the narrator's
// review and records the report + drift count on state. The
// stage is the "drift telemetry" path — the polisher stage
// reads the count to decide whether to iterate.
//
// The stage is always safe to run when a review exists; it
// never throws and never mutates state.review. A failed
// review (parseError set) skips the stage so the dashboard
// does not see drift counts from a broken review.
async function steLintMechanicalGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    // No review = the narrate gate will reject; let the
    // run fall through to summary so the macro stage's
    // "summary parse failed" surface stays canonical.
    return { ok: false, reason: "no review to lint" };
  }
  // A parse-failed review is still passable here — the
  // mechanical lint produces a zero-length report and the
  // polisher loop is short-circuited (no point polishing
  // an empty summary). The macro summary stage remains
  // the surface that rejects parse failures, so the
  // dashboard reads a consistent "summary parse failed"
  // reason across runs.
  return { ok: true };
}

async function steLintMechanicalSubStage(
  _ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const review = state.review;
  if (!review) return;
  const report = lintReview(review, "narrate");
  const flat = summarizeLint(report);
  state.steDriftReport = report;
  state.steDriftCount = flat.length;
  deps.log("ste-lint-mechanical", "drift counted", {
    surfaces: report.length,
    drift: flat.length,
    sample: flat.slice(0, 5),
  });
}

// --- static-analysis sub-stage ------------------------------------------

// static-analysis runs the repo's own tsc / eslint / oxlint
// toolchain on the changed files (ctx.scope.changedFiles).
// Classifier-free, budget-bounded (200 findings cap), fail-soft.
// Silent no-op when no toolchain is detected.
// No LLM call; no skill catalog change (ADR-RETRO-C-02).
async function staticAnalysisSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  // The report is the stage's completion record: logged here, once,
  // from the value the pass returned. A ran:false report completes
  // the stage honestly — the silent no-op is not an error.
  const report = await runStaticAnalysis(ctx, deps, state);
  deps.log("static-analysis", "pass complete", { ...report });
}

// --- ste-lint-polisher sub-stage ----------------------------------------

// ste-lint-polisher drives the dedicated polisher agent
// (apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md)
// in an adaptive loop. The gate short-circuits when the
// mechanical pass already cleared the threshold or the
// operator disabled the loop (steLintEnabled=false). The
// loop itself lives in apps/runner/src/lib/ste-lint-runner.ts.
async function steLintPolisherGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    return { ok: false, reason: "no review to polish" };
  }
  // Parse-failed reviews fall through to the run, which
  // short-circuits (the polisher loop is a no-op when the
  // draft is empty / parse-failed; countDrift returns 0).
  // The macro summary stage remains the surface that
  // rejects parse failures, so the dashboard reads a
  // consistent "summary parse failed" reason across runs.
  //
  // Disabling the polisher (`BOOP_STE_LINT_ENABLED=0`) is
  // a no-op, not a failure: the operator is opting out of
  // the LLM loop. The mechanical pass still records
  // drift telemetry on state. Returning {ok: false} here
  // would route through onGateFailure and fail the run,
  // which is the wrong contract for "skip this stage
  // silently." runSteLint's disabled branch is the
  // canonical short-circuit; let it run.
  if (typeof state.steDriftCount !== "number") {
    return { ok: false, reason: "ste-lint-mechanical stage did not run" };
  }
  return { ok: true };
}

async function steLintPolisherSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const review = state.review;
  if (!review) return;
  const runSteLintFn =
    typeof overrides.runSteLint === "function"
      ? overrides.runSteLint
      : defaultRunSteLint;
  // BOOP-65: every polisher iteration's SDK call appends to
  // streams/<runId>/ste-polisher/ (the loop runs inside
  // ste-lint-runner; it inherits the sink through deps).
  const result = await runSteLintFn(review, ctx, withStreamSink(deps, "ste-polisher"));
  // Always replace state.review when the loop improved it.
  // The runner keeps the best version seen, so even on
  // budget exhaustion state.review may improve.
  if (result.finalDrift < (state.steDriftCount || Infinity)) {
    state.review = result.review;
  }
  state.stePolisherIterations = result.iterations;
  state.stePolisherFinalDrift = result.finalDrift;
  deps.log("ste-lint-polisher", "loop finished", {
    iterations: result.iterations,
    initialDrift: state.steDriftCount,
    finalDrift: result.finalDrift,
    threshold: ctx.steMaxDrift,
    telemetry: result.telemetry,
  });
}

// --- reflection sub-stage (BOOP-299) -------------------------------------

// reflectionGate is unconditional (see learningsGate): "nothing
// worth remembering", "the turn failed", and "the curation was
// empty" are all outcomes of a working run, and a gate reporting
// any of them would fail a review that has already been posted.

async function reflectionSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const doc = state.learnings;
  const filePath = ctx.learningsFile;
  if (!doc || !filePath) {
    deps.log("reflection", "no seeded document; skipping");
    return;
  }
  const runFn = overrides.runReflection || defaultRunReflection;
  const result = await runFn(
    {
      summary: state.review?.summary || "",
      findings: state.findings || [],
      toc: buildLearningsToc(doc.body),
      filePath,
    },
    doc,
    ctx,
    withStreamSink(deps, "reflection"),
  );
  state.reflectionTelemetry = result.telemetry;

  // A run that learned nothing writes nothing. This is the common
  // case — most PRs teach a repository nothing — and a POST that
  // re-sends identical bytes would bump the revision and make the
  // next run's optimistic write fail for no reason.
  if (!result.ran || !result.changed) {
    deps.log("reflection", result.ran ? "document unchanged; skipping the write" : "turn did not run; skipping the write", {
      lines: result.lines,
    });
    return;
  }
  const outcome = await postRepoLearnings(result.body, doc.revision, ctx, deps);
  if (outcome === "unconfigured") {
    // No receiver configured. Not a failed write: there is nothing
    // to write to, and the document still lives in the seeded
    // workspace file for this run. An error here would fire on every
    // edited document in a deployment running the flag without
    // dashboard credentials.
    deps.log("reflection", "no dashboard credentials; document not persisted", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
    });
    return;
  }
  if (outcome === "failed") {
    // The write failed, or was refused as oversize. Saying "written"
    // here is exactly the silent failure this log exists to prevent:
    // the run would read as successful while the document never
    // moved.
    (deps.errlog || deps.log)("reflection", "document write did not land; the stored document is unchanged", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
      baseRevision: doc.revision,
    });
    return;
  }
  if (outcome === "written") {
    deps.log("reflection", "document written", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
      baseRevision: doc.revision,
    });
    return;
  }
  // Unreachable while LearningsWriteOutcome has three members; the
  // `never` binding makes the compiler prove that. If a fourth is
  // added, this fails loudly instead of falling through and logging
  // success for a write that did not land.
  const unhandled: never = outcome;
  (deps.errlog || deps.log)("reflection", "unexpected learnings write outcome; not reported as written", {
    outcome: String(unhandled),
  });
}

// --- mined-rules sub-stage (BOOP-324) ------------------------------------


async function minedRulesSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_MINED_RULES)) {
    deps.log("mined-rules", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;

  const rules = await fetchApprovedMinedRules(ctx, deps);
  if (!rules || rules.length === 0) return;

  state.minedRules = rules;
  ctx.minedRulesBlock = buildMinedRulesBlock(rules);
  deps.log("mined-rules", "rules loaded", { count: rules.length });
}

// --- risk-areas sub-stage (BOOP-326) ------------------------------------

function touchingRiskAreas(
  areas: RiskAreaRecord[],
  ranges: Awaited<ReturnType<typeof changedLineRanges>>,
): RiskAreaRecord[] {
  // Collect the areas whose range overlaps a changed range. The
  // per-path overlap is the same rule the server-side find endpoint
  // applies, so the two answers agree.
  const touching: RiskAreaRecord[] = [];
  const seen = new Set<RiskAreaRecord>();
  for (const [path, spans] of ranges) {
    for (const span of spans) {
      for (const area of areasTouchingPath(areas, path, span.start, span.end)) {
        if (seen.has(area)) continue;
        seen.add(area);
        touching.push(area);
      }
    }
  }
  return touching;
}

async function riskAreasSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RISK_AREAS)) {
    deps.log("risk-areas", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!ctx.prOwner || !ctx.prRepo) return;

  const areas = await fetchRiskAreasForRepo(ctx, deps);
  if (!areas || areas.length === 0) return;

  // The overlap needs the CHANGED LINE RANGES, not just the changed
  // paths. A risk area recorded at lines 10-14 fires for an edit at
  // line 12 and not for an edit at line 200 of the same file; a
  // path-only comparison fires for both, which turns the signal into
  // noise on every change to a file that ever had a bug.
  //
  // The diff read is best-effort. With no ranges there is no overlap
  // to test, so the stage shows nothing — it fails closed rather
  // than showing every risk area in every changed file.
  const repoDir = repoDirFor(ctx, deps);
  // BOOP-358: the same scope every other consumer reads, resolved
  // through the same memoized resolver. A stage that derived a range
  // of its own would look at a different diff than the review.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!repoDir || !scope) {
    deps.log("risk-areas", "no review scope; skipping");
    return;
  }
  const range = scope.range;
  const ranges = await changedLineRanges(deps.execFile, repoDir, range);
  if (ranges.size === 0) {
    deps.log("risk-areas", "no changed line ranges; skipping");
    return;
  }

  const touching = touchingRiskAreas(areas, ranges);
  if (touching.length === 0) return;

  // The block is capped by its renderer (`buildRiskAreaBlock`), so
  // a stage that forgot the cap could not put an unbounded list in
  // front of every expert.
  const capped = capRiskAreas(touching);
  state.riskAreas = capped;
  ctx.riskAreasBlock = buildRiskAreaBlock(touching);
  deps.log("risk-areas", "risk areas found", {
    count: capped.length,
    total: touching.length,
    capped: touching.length > capped.length,
  });
}

// --- relevance-provenance sub-stage (BOOP-325) ----------------------------


async function relevanceProvenanceSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RELEVANCE_PROVENANCE)) {
    deps.log("relevance-provenance", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  const findings = state.findings || [];
  if (findings.length === 0) return;

  // One read per finding that has a semantic key. A finding without
  // one (no path, or no title) has no identity the table could
  // match, so it is skipped rather than read under a key that would
  // never hit.
  const byFindingId: Record<string, RelevanceProvenanceRecord> = {};
  let matched = 0;
  for (const f of findings) {
    const key = provenanceKey(f);
    if (!key) continue;
    const record = await fetchRelevanceProvenance(ctx, deps, key);
    if (!record) continue;
    byFindingId[f.id] = record;
    matched++;
  }
  if (matched === 0) {
    deps.log("relevance-provenance", "no prior verdicts matched", {
      findings: findings.length,
    });
    return;
  }
  state.provenanceByFindingId = byFindingId;
  deps.log("relevance-provenance", "prior verdicts loaded", {
    findings: findings.length,
    matched,
  });
}

// --- mined-rules-miner sub-stage (BOOP-324 end-of-run) --------------------


async function minedRulesMinerSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_MINED_RULES)) {
    deps.log("mined-rules-miner", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;

  const candidates = await runMinedRulesMiner(ctx, deps, state.findings);
  if (!candidates || candidates.length === 0) return;

  // Every candidate is proposed as a CANDIDATE. Approval is a
  // human decision (BOOP-324's decision: mined rules require
  // approval), so nothing here writes an approved rule.
  //
  // The counters are one axis — the write's OUTCOME — so a reader
  // cannot take one of them for another. `landed` is derived
  // (identified + unidentified): a write the receiver accepted is
  // a landed rule whether or not the answer carried its id.
  // Counting an unidentified write as failed would tell the
  // operator a rule was lost when it was written.
  let identified = 0;
  let unidentified = 0;
  let notAttempted = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const write = await postMinedRuleCandidate(ctx, deps, candidate);
    switch (write.outcome) {
      case "written":
        identified++;
        break;
      case "written-unidentified":
        unidentified++;
        break;
      case "not-attempted":
        notAttempted++;
        break;
      case "failed":
        failed++;
        break;
    }
  }
  deps.log("mined-rules-miner", "candidates proposed", {
    identified,
    unidentified,
    landed: identified + unidentified,
    notAttempted,
    failed,
    total: candidates.length,
  });
  if (failed > 0) {
    (deps.errlog || deps.log)("mined-rules-miner", "some candidates did not land", {
      failed,
    });
  }
}

// --- record-provenance sub-stage (BOOP-325 end-of-run) --------------------


async function recordProvenanceSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RELEVANCE_PROVENANCE)) {
    deps.log("record-provenance", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;

  const counts = await recordRunProvenance(ctx, deps, state.findings);
  // The counts are records WRITTEN, not findings seen. Logging the
  // findings count would read as "N records written" even when every
  // write failed.
  deps.log("record-provenance", "provenance recorded", {
    written: counts.written,
    skipped: counts.skipped,
    failed: counts.failed,
  });
  if (counts.failed > 0) {
    (deps.errlog || deps.log)("record-provenance", "some provenance records did not land", {
      failed: counts.failed,
    });
  }
}

// --- record-risk-areas sub-stage (BOOP-326 end-of-run) --------------------


async function recordRiskAreasSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RISK_AREAS)) {
    deps.log("record-risk-areas", "flag off; skipping");
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;
  if (!ctx.prOwner || !ctx.prRepo) return;

  const counts = await recordRunRiskAreas(ctx, deps, state.findings);
  deps.log("record-risk-areas", "risk areas recorded", {
    written: counts.written,
    skipped: counts.skipped,
    failed: counts.failed,
  });
  if (counts.failed > 0) {
    (deps.errlog || deps.log)("record-risk-areas", "some risk areas did not land", {
      failed: counts.failed,
    });
  }
}
