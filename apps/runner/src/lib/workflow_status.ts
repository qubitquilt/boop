import { decideStageVerdict } from "./decisions/new.ts";
import { verdictKey } from "./workflow_state.ts";
import { updateStatusChecklist } from "./github.ts";
import { shortSha } from "./security.ts";
import type { ChecklistUpdates } from "./checklist.ts";
import { lensContributed } from "./lens_telemetry.ts";
import { realFailedExperts } from "./empty_panel.ts";
import type { Ctx, Deps, Stage, State } from "../types.ts";

export async function recordStageVerdict(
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

/**
 * describePlan names the coverage the plan produced.
 *
 * The plan's coverage is the set equality over the changed ranges, so
 * the outcome states the two counts and the verdict: every changed
 * range in exactly one packet, or the reason the plan was not usable.
 * The stage's outcome criterion asks about that coverage, and this
 * line is what the criterion is judged against.
 */
function describePlan(state: State): string {
  const plan = state.plan;
  if (!plan) {
    const reason = state.planFallback?.reason || "the plan could not be produced";
    return `no plan was produced (${reason}); the review fell back to the chunk partition and the skill dispatch`;
  }
  return (
    `the plan gave ${plan.coverage.assignedRanges} of ${plan.coverage.changedRanges} ` +
    `changed range${plan.coverage.changedRanges === 1 ? "" : "s"} to ` +
    `${plan.packets.length} packet${plan.packets.length === 1 ? "" : "s"}`
  );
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
  "packet-dispatch": describeDispatch,
  plan: describePlan,
  gather: (state) => `${findingsCount(state)} findings after de-duplication`,
  "kill-filter": (state) =>
    `${findingsCount(state)} findings kept, ${state.rejectedFindings?.length ?? 0} rejected`,
  "pre-existing-gate": (state) => {
    const s = state.preExistingSummary;
    if (!s || !s.ran) return "no findings were checked for pre-existing code";
    return `${s.checked} checked, ${s.demoted} demoted as pre-existing`;
  },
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
    case "survey":
      return { plan: { state: "in_progress" } };
    case "packet-dispatch":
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

/**
 * planChecklistUpdate is the plan row's completion.
 *
 * The row states the coverage the plan produced, because that is the
 * review's claim: every changed range in exactly one packet. A run
 * that fell back says so, with the reason, so the row never reads as
 * a planned review that was not one.
 */
function planChecklistUpdate(state: State): ChecklistUpdates {
  const plan = state.plan;
  if (!plan) {
    const reason = state.planFallback?.reason;
    return {
      plan: {
        state: "done",
        detail: reason
          ? `no plan (${reason}); the fallback ran`
          : "no plan; the fallback ran",
      },
    };
  }
  return {
    plan: {
      state: "done",
      detail:
        `${plan.packets.length} packet${plan.packets.length === 1 ? "" : "s"} cover ` +
        `${plan.coverage.assignedRanges} of ${plan.coverage.changedRanges} changed ranges`,
    },
  };
}

function dispatchChecklistUpdate(state: State): ChecklistUpdates {
  // BOOP-1671: the partial mechanical-gate reason is a coverage marker,
  // not a failed lens — the security-capable lenses that ran are in `ran`.
  const failedCount = realFailedExperts(state.failedExperts).length;
  const ran = (state.lensTelemetry || [])
    // A failed attempt's spend row is on this list too; the lens
    // did not run, and the failed count below says so.
    .filter(lensContributed)
    .map((l) => l.lens)
    .filter(Boolean);
  if (ran.length === 0) {
    return {
      lenses: {
        state: "skipped",
        detail: failedCount > 0 ? "every expert failed" : "no expert dispatched",
      },
    };
  }
  // A lens that completed and returned no findings reads the same
  // as one that contributed — silence. Name the silent ones so the
  // author can tell "ran, found nothing" from "never contributed"
  // (the 2026-11-30 retro: an expert spent 102s, returned
  // {"findings":[]}, and no surface said so).
  const withFindings = new Set(
    (state.findings || []).map((f) => f?.expert).filter(Boolean),
  );
  const silent = ran.filter((l) => !withFindings.has(l));
  const parts = [ran.join(", ")];
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (silent.length > 0) parts.push(`${silent.join(", ")} returned no findings`);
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

// The write row's transition is owned by two stages, so each gets a
// helper named for its stage rather than one helper toggled by a
// boolean (PR #777 review F4): narrate opens the row while the review
// is being written, and the ste-lint pair closes it with the landed
// confidence.
function narrateChecklistUpdate(): ChecklistUpdates {
  return { write: { state: "in_progress" } };
}

function steLintChecklistUpdate(state: State): ChecklistUpdates {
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
    case "plan":
      return planChecklistUpdate(state);
    case "packet-dispatch":
      return dispatchChecklistUpdate(state);
    case "kill-filter":
    case "meta-review":
    case "adversary":
    case "adversary-traps":
    case "static-analysis":
      // These stages can change the kept/rejected counts after the
      // kill filter ran; refresh the counts, never regress the row.
      // BOOP-455: a budget-skipped stage never fires onPass, so the
      // row keeps the detail of whichever stage counted last —
      // honest, not stale. The skip is visible in the stage's
      // summary + the runner-budget log lines, not here.
      return { verify: { state: "done", detail: findingCounts(state) } };
    case "prior-findings":
      return priorFindingsChecklistUpdate(ctx, state);
    case "narrate":
      return narrateChecklistUpdate();
    case "ste-lint-mechanical":
    case "ste-lint-polisher":
      return steLintChecklistUpdate(state);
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
export function updateChecklistForStage(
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
export function updateChecklistStartForStage(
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

