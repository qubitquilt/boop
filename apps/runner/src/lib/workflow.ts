// Workflow stages.
//
// The runner today is one process that runs five macro steps in
// order (mint token, clone, sniff, summary, inlines, plus the
// re-review cleanup pass). This module is the public surface for
// those steps: the stage tables and their executor live here, and each
// pipeline phase lives in its own `workflow_*_stages.ts` module. The
// checklist and stage verdict live in `workflow_status.ts`.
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
//
// Where the code lives — the split's membership rule (PR #777
// review F5):
//   - this orchestrator owns the stage tables, the executors, the
//     retry/gate plumbing, and the one macro stage that hosts a
//     sub-workflow: `sniffStage` stays here because it calls
//     runSubWorkflow, and a phase module importing the executor
//     would point the dependency the wrong way;
//   - a phase module (`workflow_<phase>_stages.ts`) owns the run
//     bodies — and the gates of the stages it hosts — for one
//     contiguous slice of the pipeline;
//   - `workflow_status.ts` owns the cross-phase presentation
//     helpers (checklist rows, stage-completion verdicts) that more
//     than one phase reads;
//   - a helper one phase introduced stays in that phase's module,
//     and a second phase that needs it imports it — `repoDirFor`
//     lives with the context stages that introduced it and is
//     imported by the end stages. Gates sit with the stage they
//     guard.

import {
  cleanupGate,
  cleanupStage,
  fetchGate,
  fetchStage,
  fixStage,
  handshakeStage,
  inlinesGate,
  inlinesStage,
  openGate,
  summaryGate,
  summaryStage,
} from "./workflow_macro_stages.ts";
import {
  apiKeyGate,
  assignmentSubStage,
  checkpointSubStage,
  ciArtifactSubStage,
  contextGatheringSubStage,
  planSubStage,
  structuralContextSubStage,
  learningsSubStage,
  obligationsSubStage,
  prNarrativeSubStage,
  repoContextSubStage,
  rulesSubStage,
  scopeSubStage,
  selectSubStage,
  surveySubStage,
  walkthroughSubStage,
} from "./workflow_context_stages.ts";
import { reviewDispatchSubStage } from "./workflow_dispatch_stages.ts";
import {
  adversarySubStage,
  adversaryTrapsSubStage,
  gatherSubStage,
  killFilterSubStage,
  metaReviewSubStage,
  preExistingGateSubStage,
  priorAdjudicationsSubStage,
  priorFindingsSubStage,
  reviewOrchestratorSubStage,
} from "./workflow_findings_stages.ts";
import { narrateSubStage } from "./workflow_narrate_stages.ts";
import {
  minedRulesMinerSubStage,
  minedRulesSubStage,
  recordProvenanceSubStage,
  recordRiskAreasSubStage,
  reflectionSubStage,
  relevanceProvenanceSubStage,
  riskAreasSubStage,
  staticAnalysisSubStage,
  steLintMechanicalGate,
  steLintMechanicalSubStage,
  steLintPolisherGate,
  steLintPolisherSubStage,
} from "./workflow_end_stages.ts";
import {
  recordStageVerdict,
  updateChecklistForStage,
  updateChecklistStartForStage,
} from "./workflow_status.ts";
import { setTimeout as defaultSleep } from "node:timers/promises";
import { postStage as defaultPostStage } from "./dashboard.ts";
import {
  computeRunBudget,
  MIN_CALL_CEILING_MS,
  MODULE_LOAD_AT_MS,
  remainingBudgetMs,
  REVIEW_BUDGET_RESERVE_MS,
} from "./budget.ts";
import { RUNNER_CALL_TIMEOUT_MS } from "./config.ts";
import { stageKey, writeDurableStageState } from "./workflow_state.ts";
import { FREEZE_STAGE_ID } from "./prompt_inputs.ts";
import { ensureAttemptInputBound } from "./attempt.ts";
import {
  definitionStage,
  evaluateStageOutcome,
  evaluateWorkflowGoal,
  formatHaltReason,
  parseHaltReason,
  type WorkflowHaltReason,
} from "./workflow_definition.ts";
import { startEventSpan, withEventContext, type EventSpan } from "./run_events.ts";
import type {
  Ctx,
  Deps,
  Overrides,
  Stage,
  State,
} from "../types.ts";

// Compat surface for the suites (PR #777 review, re-export block):
// the split suites import the moved helpers through this module so a
// phase-module rename stays a one-file diff. The phase modules remain
// the source of truth; this block is kept to the names the suites
// actually consume. Bindings the orchestrator already imports (the
// stage tables need them) re-export locally; the rest re-export
// straight from their module.
export {
  adversarySubStage,
  adversaryTrapsSubStage,
  checkpointSubStage,
  priorAdjudicationsSubStage,
  priorFindingsSubStage,
};
export { ctxWithAdjudications } from "./workflow_dispatch_stages.ts";
export {
  attachFindingCommentIds,
  attachFindingSnippets,
  reapplyAddressedSignal,
} from "./workflow_narrate_stages.ts";
export {
  checklistStartUpdatesForStage,
  checklistUpdatesForStage,
} from "./workflow_status.ts";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BACKOFF_BASE_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 30000;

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
  | "context-gathering"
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
  | "prior-adjudications"
  | "survey"
  | "assignment"
  | "plan"
  | "packet-dispatch"
  | "orchestrator"
  | "gather"
  | "obligations"
  | "static-analysis"
  | "kill-filter"
  | "pre-existing-gate"
  | "prior-findings"
  | "relevance-provenance"
  | "meta-review"
  | "adversary"
  | "adversary-traps"
  | "narrate"
  | "ste-lint-mechanical"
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
      "state.installationToken, state.providerApiKey, state.octokit",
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
      "Run the review sub-workflow. The review is a plan: the survey names the contracts the change touches, the assignment picks a concern bundle per contract, the plan gives every changed range to exactly one packet, the packets answer their own questions, and the orchestrator adjudicates the answers. A plan that cannot be produced falls back to the chunk partition and the skill dispatch.",
    input: "ctx, state.providerApiKey, /work/repo",
    output: "state.review (and state.findings, state.plan as the sub-stages land)",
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
    id: "context-gathering",
    statusStage: null,
    description:
      "BOOP-534 (#1044): collect the PR description, non-bot PR comments, and any linked GitHub issue before the freeze boundary so the linked issue's bytes and SHA-256 digest are frozen into the input manifest and available to ticket-completion evaluation. Fail-soft: PRs with no linked issue or unavailable GitHub API degrade cleanly.",
    input: "ctx.prTitle, ctx.prBody, ctx.prOwner, ctx.prRepo, ctx.prNumber, state.octokit",
    output: "state.prContext",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: contextGatheringSubStage,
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
    input: "ctx.prMetaDir | dashboardUrl, ctx.prHeadSha, state.providerApiKey, /work/repo",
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
    input: "ctx (diff range, paths, head SHA), state.providerApiKey",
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
      "Render the structural context for the changed symbols (callers and blast radius) from the Tokenade index into ctx.tokenadeIndexBlock. Decides in `run`, never in the gate — a gate failure marks the whole run parseFailed, so the `code_graph` flag and the index the fetch stage built are both checked in the run body: flag-off runs are silent and a missing index logs its skip. Counts and paths only — no source — because the block is prepended to three expert prompts plus the narrator's.",
    input: "ctx.featureFlags, repoDirFor(ctx, deps), ctx.scope, deps.execFile, deps.fs",
    output:
      "state.tokenadeIndexBriefing; ctx.tokenadeIndexBlock; ctx.coChangeBlock; state.affectedTests; state.tokenadeIndexStats",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: structuralContextSubStage,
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
    id: "prior-adjudications",
    statusStage: null,
    description:
      "BOOP-68: classify the prior run's findings (fixed / still-open / not-verifiable) BEFORE the review runs — seeded from the local run index on a first review with a meta dir, fetched from the receiver's prior-findings endpoint on a re-review. The narrate stage's triage block reads the same state fields, so classifying once here feeds both consumers and the classification runs exactly once per run. The expert-facing block (priorAdjudicationsBlock) carries the prior run's original verdict text plus verified non-issue rows (kind: \"non-issue\") as \"already verified\"; the defect rows keep the narrator's triage and the classification POST unchanged. The fallback's expert panel reads the block (a packet reads its own scope, not the prior run's ledger). Fail-open: a failed lookup degrades to no prior context, never a failed review.",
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
    id: "survey",
    statusStage: null,
    description:
      "BOOP-1371: the contract survey. One tool-enabled model call reads the diff and names the contracts the change touches: the contract, its kind, the files it lives in, its callers, the workflow it belongs to, and one line on what changed. The changed line ranges are the runner's, read from git, so a model cannot put a hallucinated line number in every packet's scope, and a card naming a file or symbol that is not in the clone is rejected before the review sees it. Fail-open: a survey that cannot be made leaves no cards, and the caller falls back.",
    input:
      "ctx, deps.execFile, repoDirFor(ctx, deps), state.providerApiKey, the run's review scope",
    output: "state.contractCards, state.contractSurveyTelemetry",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: apiKeyGate,
    run: surveySubStage,
  },
  {
    id: "assignment",
    statusStage: null,
    description:
      "BOOP-1372: the concern-bundle assignment. One Decisions request carries one choice question per contract, over the bundles the catalog declares for that contract's kind. The always-on bundle for the kind is added on top of the model's answer, so the category the catalog marked mandatory cannot go unrun because the model was silent. Fail-open: a failed request, a missing answer, and an answer naming a bundle outside the catalog all leave every contract with its always-on bundle.",
    input: "state.contractCards, ctx.decisionModel, deps.env",
    output: "state.contractAssignments",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: assignmentSubStage,
  },
  {
    id: "plan",
    statusStage: null,
    description:
      "BOOP-1373: the plan. A mechanical stage that gives every changed range to exactly one packet and groups the contracts by their concern bundle, so the coverage is set equality over the ranges rather than a judgment. A range no card owns, and a plan that needs more packets than the tier's ceiling buys, both reject the plan rather than dispatch a partial review. Fail-open: the run falls back to the chunk partition and the skill dispatch, and the summary says the fallback ran.",
    input:
      "ctx (scope, skill quota, tier), repoDirFor(ctx, deps), state.contractCards, state.contractAssignments",
    output: "state.plan (and state.planFallback when there is no plan)",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: planSubStage,
  },
  {
    id: "packet-dispatch",
    statusStage: null,
    description:
      "BOOP-1374: the packet dispatch. Each packet reads its own changed ranges and answers its own concern bundle's question, with the diff tool scoped to those ranges so a packet cannot read the rest of the change set. The dispatch reuses the expert pool unchanged: the bounded pool, the crash-resume snapshot, the budget-aware per-call ceiling and the telemetry all carry over, and there is no second pool. A packet that cannot be parsed leaves one less contribution and an explicit reason. Without a plan this stage runs the fail-open path instead: the chunk partition and today's skill dispatch.",
    input: "state.plan, state.contractCards, ctx (walkthrough, rule bindings)",
    output:
      "state.findings, state.lensTelemetry, state.failedExperts, state.packetResults",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: reviewDispatchSubStage,
  },
  {
    id: "orchestrator",
    statusStage: null,
    description:
      "BOOP-1375: the answer orchestrator. One call takes the plan and every packet's answer and returns the review's decisions: the deduped findings, the inline set, the summary set, the dropped set (each drop with a reason), the bounded follow-up packets, and the contracts no packet answered. The asymmetry governs: a finding the orchestrator could not judge is kept, and every drop carries a reason. The mechanical kill filter still runs afterwards and gates the findings exactly as it gates the expert panel's.",
    input: "state.plan, state.packetResults",
    output: "state.orchestrator, state.findings",
    idempotent: false,
    retryable: true,
    failureMode: "forward",
    gate: openGate,
    run: reviewOrchestratorSubStage,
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
    id: "pre-existing-gate",
    statusStage: null,
    description:
      "BOOP-471: the mechanical pre-existing gate. For each kept finding with a path and line, compare the flagged lines' content (the window around the anchor in the file at HEAD, whitespace- and diff-marker-normalized) against the file at the review's base commit. A finding whose flagged code is present at base is STAMPED pre-existing and STAYS a kept finding — the summary stage moves its row into the labeled pre-existing section and the inlines stage does not post it, while the narrator still sees it so the benchmark's serialization-as-usual carries it (the maintainer's 2026-11-03 decision; PR #832 counts pre-existing findings among the golden TPs). Fail-soft: a read failure, a file new at base, or an unevaluable window leaves the finding untouched. No LLM call (ADR-RETRO-C-02's mechanical sub-stage shape).",
    input: "state.findings (post-kill-filter), ctx.scope, repoDirFor(ctx, deps), deps.fs, deps.execFile",
    output:
      "state.findings (stamped in place), state.preExistingSummary",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: openGate,
    run: preExistingGateSubStage,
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
      "BOOP-380: the adversary pass's additive half. One bounded LLM call looks for a hidden trap the first pass missed and may emit at most TRAPS_MAX_FINDINGS findings. Candidates are deduped against the kept findings without model calls (same path AND overlapping normalized snippet OR equal normalized title — the maintainer-settled rule) and re-enter the pipeline through the mechanical kill filter re-gate, so a trap meets the same gates every finding meets. Survivors carry their recorded source (the adversary-trap lens, an in-run stamp, and a body note). Fail-open: a failed, disabled, or empty pass changes nothing. Shares the adversary pass's switches (BOOP_ADVERSARY_ENABLED, BOOP_DECISION_ADVERSARY, BOOP_DECISIONS_ENABLED). Skipped when the run's wall-clock budget is spent (BOOP-455).",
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
      "Produce the cohesive summary + inline-comment set from the (possibly re-reviewed) findings. The output shape is identical to the single-LLM-call path so the downstream summary + inlines stages are unaffected. BOOP-361: the reconciliation pass receives the scope's changed-file set (ctx.scope.changedFiles) and moves any finding whose path sits outside it out of the Findings table into the tier-less Adjacent observations section, so tiering never outranks relevance. BOOP-1379: the stage also computes the run's coverage report once (the units that ran, the changed ranges no unit read, the concerns no unit could settle) and rides it on the prompt as a coverage gap; the summary stage publishes it as the runner-owned Review coverage section.",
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
      "Drive the dedicated STE polisher agent (apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md) in an adaptive loop until the drift count is at or below ctx.steMaxDrift, the loop plateaus (no improvement across two iterations), or the iteration budget is exhausted. On budget exhaustion the runner keeps the best draft seen so far. Skipped entirely when steLintEnabled=false, the mechanical report is already under the threshold, or the run's wall-clock budget is spent (BOOP-455).",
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
  /**
   * What a stage that passed asks the walk to do next.
   *
   * A definition outcome that was not met either rewinds to its named
   * checkpoint or, when its budget is spent, halts. Both are returned
   * from `onPass` so the walk owns the index change and the terminal
   * reason, not the stage's outcome evaluator.
   */
  onPass?: (
    stage: Stage,
    stageDeps: Deps,
  ) => void | Promise<void | { rewindTo?: string; halt?: WorkflowHaltReason }>;
  /** A stage the interpreter rewound past, so its passed marker can go. */
  onRewind?: (rewound: readonly Stage[]) => void;
  /**
   * A definition's numeric retry budget for a stage. The compiled
   * `retryable` flag only says whether a stage has a budget; the
   * definition carries how many attempts and which backoff curve.
   * Returning undefined keeps the compiled runner-wide policy.
   */
  retryBudget?: (
    stage: Stage,
  ) => { attempts: number; backoff: "none" | "exponential" } | undefined;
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

/**
 * tightenCallCeiling lowers the shared per-call SDK ceiling to what
 * the budget can still cover.
 *
 * The narrator (and the validator, adversary, and meta-review calls)
 * spread deps into their SDK call and inherit `deps.timeoutMs` —
 * pinned at boot to ctx.runnerCallTimeoutMs, 25 min. A stage that
 * starts late with a 25-min ceiling gets killed by the kubelet
 * mid-call with nothing posted (run 777-8dda045 died mid-narrate);
 * with the ceiling tightened to the remaining budget the runner's
 * OWN timeout fires first, the narrate stage's failure path
 * synthesizes the partial-failure review from the experts' findings,
 * and the summary still posts before the deadline.
 *
 * Never raises an operator's tighter setting, and leaves the budget's
 * remaining value as the bound: the reserve is already excluded by
 * computeRunBudget, so a ceiling-terminated call leaves the reserve
 * for the POST work.
 */
export function tightenCallCeiling(state: State, ctx: Ctx, deps: Deps): void {
  const budget = state.runBudget;
  if (!budget) return;
  const remaining = remainingBudgetMs(budget);
  const defaultCeiling = ctx.runnerCallTimeoutMs ?? RUNNER_CALL_TIMEOUT_MS;
  const ceiling = Math.max(
    MIN_CALL_CEILING_MS,
    Math.min(remaining, defaultCeiling),
  );
  if (deps.timeoutMs === undefined || deps.timeoutMs > ceiling) {
    deps.timeoutMs = ceiling;
  }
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
    onRewind = () => {},
    retryBudget,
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
  while (index < stages.length) {
    const i = index;
    const stage = stages[i]!;
    index += 1;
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
    // BOOP-455: before the stage starts, tighten the shared per-call
    // SDK ceiling to what the budget can still cover — the narrator
    // inherits it and a budget-pressured narrate times out on our
    // clock instead of dying to the kubelet mid-call.
    tightenCallCeiling(state, ctx, deps);
    await onStart(stage);
    const stageSpan = startEventSpan(deps.runEvents, "stage", stage.id, {
      scope: attemptScope,
      stage: stage.id,
    });
    const stageDeps = withEventContext(deps, stageSpan?.context);
    // The run's parseFailed flag is sticky: it stays set for the rest
    // of the run. The stage's own outcome is whether THIS stage
    // failed, so the flag is sampled before and after the stage.
    const failedBefore = state.parseFailed === true;
    let stageOk = true;
    let stageErr: unknown;
    try {
      await withRetry(stage, ctx, stageDeps, overrides, state, {
        attemptScope,
        eventSpan: stageSpan,
        budget: retryBudget?.(stage),
      });
    } catch (err) {
      stageOk = false;
      stageErr = err;
      throw err;
    } finally {
      // "This stage turned the flag on" — not a snapshot of the
      // flag, which stays on for the rest of the run.
      const newlyFailed = state.parseFailed === true && !failedBefore;
      stageSpan?.transition(stageOk && !newlyFailed ? "passed" : "failed");
      await onEnd(stage, stageOk && !newlyFailed, stageErr);
    }
    if (state.parseFailed) return { parseFailed: true };
    const outcome = await onPass(stage, stageDeps);
    if (outcome?.halt) {
      return { aborted: true, reason: formatHaltReason(outcome.halt) };
    }
    if (outcome?.rewindTo) {
      // A checkpoint that names a stage rewinds to that stage. The
      // frozen-input checkpoint is the position before the first
      // stage, so it rewinds to the top of the list. A checkpoint
      // that names neither is a malformed definition: fail closed
      // rather than silently running on from the wrong place.
      const target =
        outcome.rewindTo === "frozen-inputs"
          ? 0
          : stages.findIndex((candidate) => candidate.id === outcome.rewindTo);
      if (target < 0) {
        return {
          aborted: true,
          reason: formatHaltReason({
            code: "unknown_definition_stage",
            stage: outcome.rewindTo,
          }),
        };
      }
      onRewind(stages.slice(target, i + 1));
      index = target;
    }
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
  // BOOP-455: the review's wall-clock budget, when the receiver
  // forwarded the Job's activeDeadlineSeconds. Optional stages
  // (adversary-traps, the STE polisher loop) read state.runBudget
  // and skip when the remaining time falls into the end-of-run
  // reserve, so a budget-pressured re-review still reaches narrate
  // and the summary POST before the Job's deadline kills the pod.
  state.runBudget = computeRunBudget(ctx.jobDeadlineSecs ?? 0) ?? undefined;
  if (state.runBudget) {
    deps.log("runner-budget", "review wall-clock budget", {
      deadlineSecs: ctx.jobDeadlineSecs,
      // The budget clock starts at module load, not here — the
      // Job's deadline counts from pod start and the boot work
      // (scheduling, image pull, clone) spends the same budget.
      // moduleLoadAtMs is logged so a retrospective can reconcile
      // this clock against the Job's own start.
      moduleLoadAtMs: MODULE_LOAD_AT_MS,
      budgetMs: state.runBudget.budgetMs,
      reserveMs: REVIEW_BUDGET_RESERVE_MS,
    });
  }
  // The same budget on deps, so the dispatch pool can bound its own
  // calls by the time the Job has left. The expert calls set their
  // own per-call timeout (the 15-min expert ceiling) and so never
  // inherit the budget-tightened `deps.timeoutMs` that
  // tightenCallCeiling lowers for the other stages — without this
  // the pool had no deadline signal at all and could run past the
  // Job's deadline with nothing posted.
  deps.runBudget = state.runBudget;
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
  const macroWalk = await walkStages(STAGES, ctx, deps, overrides, state, {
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
    onPass: async (stage, stageDeps) => {
      state.passed = state.passed || [];
      if (!state.passed.includes(stage.id)) state.passed.push(stage.id);
      // BOOP-371: the stage's completion is a verdict. The gate's
      // answer is the default; the decisions API can record a
      // different one when the switch is on. With the switch off no
      // request is issued and nothing changes.
      await recordStageVerdict(stage, ctx, stageDeps, state, null);
      // Fire-and-forget checklist update — the status comment's
      // task list moves as stages pass (see checklistUpdatesForStage).
      updateChecklistForStage(ctx, deps, state, stage.id);
      await onStagePassed(stage.id, state);
    },
  });
  // BOOP-533: the definition's goal is judged at the workflow's
  // completion point, after the macro stages that deliver it. The
  // local verdict is "every defined stage passed"; Jev can override
  // it through the same backstop the stage criteria use.
  if (
    state.workflowDefinition &&
    "ok" in macroWalk &&
    !state.parseFailed
  ) {
    const goal = await evaluateWorkflowGoal(state.workflowDefinition, ctx, deps);
    if (!goal.met) {
      const unmet = goal.verdicts.find((verdict) => !verdict.met);
      const halt: WorkflowHaltReason = {
        code: "workflow_goal_unmet",
        dimension: unmet?.dimension ?? "unknown",
        met: goal.verdicts.filter((verdict) => verdict.met).length,
        total: goal.verdicts.length,
      };
      state.haltReason = halt;
      state.failureReason = formatHaltReason(halt);
      state.parseFailed = true;
      deps.errlog("workflow", "the workflow goal was not met", {
        reason: state.failureReason,
      });
      await deps.postStatus("failed", state.failureReason);
    }
  }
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
  // BOOP-533: the definition owns the stage list when one reached this
  // Job. The compiled table is the executor registry: it still owns
  // every gate and run body, and the definition picks only the order,
  // the retry budget and the rewind target. With no definition the
  // walk is the compiled list, which is what the existing suites pin.
  const definition = state.workflowDefinition;
  let walkList: readonly Stage[] = stages;
  if (definition) {
    const missing = definition.stages.find(
      (candidate) => !stages.some((stage) => stage.id === candidate.id),
    );
    if (missing) {
      // A definition naming a stage this runner cannot execute is a
      // refusal, not a reason to run the stages it did recognize.
      const halt: WorkflowHaltReason = {
        code: "unknown_definition_stage",
        stage: missing.id,
      };
      state.haltReason = halt;
      state.failureReason = formatHaltReason(halt);
      state.parseFailed = true;
      await deps.postStatus("failed", state.failureReason);
      return;
    }
    // Order comes from the definition; the compiled stage keeps its
    // own gate, body and retryable flag. The definition's numeric
    // budget is passed to the retry policy below, not flattened into
    // a boolean here — `attempts: 2` and `attempts: 3` must differ.
    walkList = definition.stages.map(
      (candidate) => stages.find((stage) => stage.id === candidate.id)!,
    );
  }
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
  const walkResult = await walkStages(walkList, ctx, deps, overrides, state, {
    // BOOP-533: a rewind un-passes the stages it repeats. The passed
    // list is the durable resume state, so a pod death after the
    // rewind must not skip the work that has to run again.
    onRewind: (rewound) => {
      if (!macroId || !state.sub?.[macroId]) return;
      const ids = new Set(rewound.map((stage) => stage.id));
      state.sub[macroId] = (state.sub[macroId] as string[]).filter(
        (id) => !ids.has(id),
      );
    },
    // BOOP-533: carry the definition's exact count and backoff into
    // the compiled retry policy. Compiled stages without a definition
    // keep the runner-wide limit and exponential curve.
    retryBudget: definition
      ? (stage) => {
          const retry = definitionStage(definition, stage.id)?.retry;
          if (!retry?.attempts && !retry?.backoff) return undefined;
          return {
            attempts:
              retry?.attempts ??
              (stage.retryable ? DEFAULT_MAX_ATTEMPTS : 1),
            backoff: retry?.backoff ?? "exponential",
          };
        }
      : undefined,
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
    onSkip: async (stage, sub) => {
      deps.log("resume", `sub-stage ${stage.id} already passed; skipping`, {
        sub,
      });
      // #1005: a resumed pod (or a retrigger at `select` or later) skips
      // `scope`, which is where the input digest is normally bound. Do
      // not honor that skip until the attempt's inputs are compared.
      if (macroId === "sniff" && stage.id === FREEZE_STAGE_ID) {
        const ok = await ensureAttemptInputBound(ctx, deps, state);
        if (!ok) {
          return {
            aborted: true,
            reason: state.failureReason || "review attempt input digest could not be verified",
          };
        }
      }
      return { aborted: false };
    },
    onPass: async (stage, stageDeps) => {
      if (macroId) {
        state.sub = state.sub || {};
        state.sub[macroId] = state.sub[macroId] || [];
        if (!(state.sub[macroId] as string[]).includes(stage.id)) {
          (state.sub[macroId] as string[]).push(stage.id);
        }
      }
      // BOOP-371: the stage's completion is a verdict, for the
      // sub-stages too.
      await recordStageVerdict(stage, ctx, stageDeps, state, macroId ?? null);
      // Fire-and-forget checklist update for the sniff
      // sub-workflow stages (dispatch, kill-filter, narrate, …).
      updateChecklistForStage(ctx, deps, state, stage.id);

      // BOOP-533: the definition's outcome criteria are judged here,
      // after the compiled gate accepted the stage and its body
      // returned. Deterministic first, Jev second; with the switch
      // off the compiled verdict stands and no request is issued.
      if (!definition) return;
      const definitionStageFields = definitionStage(definition, stage.id);
      if (!definitionStageFields) return;
      const verdict = await evaluateStageOutcome(
        definitionStageFields,
        definition.goal?.threshold,
        {
          stageId: stage.id,
          intent: stage.description,
          outcome: stage.output,
          // The local verdict IS the compiled gate's acceptance:
          // onPass runs only after the gate passed and the body
          // returned, so a stage that reached this point is met
          // locally. The semantic question is Jev's job, and Jev
          // is off by default to keep parity with the compiled
          // walk. `backstopMet` lets a Jev answer override either
          // way when the switch is on.
          deterministicMet: true,
        },
        ctx,
        stageDeps,
      );
      deps.log("workflow", `stage ${stage.id} outcome criteria evaluated`, {
        met: verdict.met,
        criteria: verdict.verdicts.map(
          (item) => `${item.dimension}=${item.met ? "met" : "unmet"}:${item.source}`,
        ),
      });
      if (verdict.met) return;

      // The body passed its gate, but the definition's criteria did
      // not. Un-pass the stage BEFORE the durable write and the
      // backoff wait: a pod that dies during either must resume with
      // this stage still pending, not skip it as already passed.
      if (macroId && Array.isArray(state.sub?.[macroId])) {
        state.sub[macroId] = (state.sub[macroId] as string[]).filter(
          (id) => id !== stage.id,
        );
      }

      // An unmet criterion spends one attempt of this stage's budget
      // and rewinds to the checkpoint, not to the stage start. The
      // count is durable, so a pod that dies between the two attempts
      // does not get a fresh budget.
      const key = stageKey(hostScope, stage.id);
      const spent = (state.stageAttempts?.[key] ?? 0) + 1;
      const max =
        definitionStageFields.retry?.attempts ??
        (stage.retryable ? DEFAULT_MAX_ATTEMPTS : 1);
      await spendAttempt(key, spent, ctx, deps, state);
      const checkpoint = definitionStageFields.rewind_to ?? "frozen-inputs";
      if (spent >= max) {
        return {
          halt: {
            code: "retry_budget_exhausted",
            stage: stage.id,
            spent,
            max,
            checkpoint,
          },
        };
      }
      // An outcome retry is a retry too: wait the definition's
      // declared curve before re-running from the checkpoint, the
      // same way a gate or run failure waits before its next attempt.
      const backoff = definitionStageFields.retry?.backoff ?? "exponential";
      const baseMs =
        typeof deps.stageBackoffBaseMs === "number"
          ? deps.stageBackoffBaseMs
          : DEFAULT_BACKOFF_BASE_MS;
      const capMs =
        typeof deps.stageBackoffMaxMs === "number"
          ? deps.stageBackoffMaxMs
          : DEFAULT_BACKOFF_MAX_MS;
      await (deps.sleep || defaultSleep)(
        backoff === "none" ? 0 : backoffMs(spent, baseMs, capMs),
      );
      return { rewindTo: checkpoint };
    },
  });
  // BOOP-533: an interpreter halt is the sub-workflow's terminal
  // outcome. The walk returned it as a reason string; parse it back
  // into the structured halt the terminal status carries. Non-halt
  // aborts keep their existing behavior untouched.
  if ("aborted" in walkResult && walkResult.reason) {
    const halt = parseHaltReason(walkResult.reason);
    if (halt) {
      state.haltReason = halt;
      state.failureReason = walkResult.reason;
      state.parseFailed = true;
    }
  }
}

type RetryPolicy = {
  attempts: number;
  key: string;
  spent: number;
  sleep: (ms: number) => Promise<unknown>;
  /** The wait before the next attempt: the definition's curve, or the runner's. */
  delay: (attempt: number) => number;
};

type StageRetryBudget = { attempts: number; backoff: "none" | "exponential" };

/** The per-stage retry context, grouped so the call list stays short. */
type RetryContext = {
  attemptScope: string;
  eventSpan?: EventSpan;
  budget?: StageRetryBudget;
};

function retryPolicy(
  stage: Stage,
  deps: Deps,
  state: State,
  retry: Pick<RetryContext, "attemptScope" | "budget">,
): RetryPolicy {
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
  const key = stageKey(retry.attemptScope, stage.id);
  const backoff = retry.budget?.backoff ?? "exponential";
  // A definition's count is the ceiling, not a boolean. An injected
  // runner-wide ceiling (the test seam) still caps it, so the existing
  // suites keep their one-attempt failure paths.
  const definitionAttempts =
    retry.budget && typeof deps.stageMaxAttempts === "number"
      ? Math.min(retry.budget.attempts, deps.stageMaxAttempts)
      : retry.budget?.attempts;
  return {
    attempts: definitionAttempts ?? (stage.retryable ? maxAttempts : 1),
    key,
    spent: state.stageAttempts?.[key] ?? 0,
    sleep: deps.sleep || defaultSleep,
    delay: (attempt) =>
      backoff === "none" ? 0 : backoffMs(attempt, baseMs, capMs),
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
  await spendAttempt(policy.key, attempt, ctx, deps, state);
  if (attempt === policy.attempts) {
    await onStageFailure(stage.id, reason, state, deps, "gate");
    return false;
  }
  deps.log("retry", `${stage.id} gate failed, retrying`, {
    attempt,
    max: policy.attempts,
    reason,
  });
  await policy.sleep(policy.delay(attempt));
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
  await spendAttempt(policy.key, attempt, ctx, deps, state);
  if (attempt === policy.attempts) throw err;
  deps.log("retry", `${stage.id} run threw, retrying`, {
    attempt,
    max: policy.attempts,
    err: String(err instanceof Error ? err.message : err),
  });
  await policy.sleep(policy.delay(attempt));
}

async function withRetry(
  stage: Stage,
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
  // BOOP-373: the scope the attempt count is keyed by is threaded in
  // rather than read off a marker, so the key and the scope cannot
  // disagree. A sub-workflow without its host passes `UNSCOPED`, and
  // its counts land under that key where the next pod looks.
  retry: RetryContext,
): Promise<void> {
  const policy = retryPolicy(stage, deps, state, retry);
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
      if (attempt < policy.attempts) retry.eventSpan?.transition("retrying");
      const shouldContinue = await handleGateRejection(
        stage,
        pre.reason,
        attempt,
        ctx,
        deps,
        state,
        policy,
      );
      if (!shouldContinue) return;
      continue;
    }

    try {
      await stage.run(ctx, deps, overrides, state);
      return;
    } catch (err) {
      if (attempt < policy.attempts && !isNonRetryable(err)) retry.eventSpan?.transition("retrying");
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
    attempt: state.reviewAttempt?.attempt,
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

function backoffMs(attempt: number, baseMs: number, capMs: number): number {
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
