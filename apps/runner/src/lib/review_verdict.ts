// BOOP-534 (#1044): two-dimension PR review verdict evaluation and rendering.
//
// Every PR review is judged on two explicit dimensions:
//   - ticket-completion: whether the PR delivers what the linked ticket asked for;
//   - code-correctness: whether the change is correct and safe to merge.
//
// Deterministic evaluation runs first (blocking findings govern
// code-correctness; ticket-completion defaults to met with an explicit
// note when no linked issue is present). When BOOP_DECISION_WORKFLOW_OUTCOME
// is armed, Jev evaluates both criteria against the frozen linked issue and
// review summary through the same backstopMet gate used by stage outcomes.

import { backstopMet } from "./decisions/backstops.ts";
import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  answerProbability,
  DEFAULT_CRITERION_THRESHOLD,
  isDecisionEnabled,
} from "./decisions/policy.ts";
import type { DecisionQuestion, DecisionsResponse } from "./decisions/types.ts";
import { criterionThreshold } from "./definition.ts";
import { formatLinkedIssueRef } from "./context_gathering.ts";
import { signalBlockers } from "./summary_format.ts";
import type { Ctx, Deps, State } from "../types.ts";

export type ReviewVerdictOutcome = "met" | "not_met";

export type DimensionVerdict = {
  dimension: "ticket-completion" | "code-correctness";
  met: boolean;
  score: number;
  threshold: number;
  source: "deterministic" | "jev";
  reason: string;
  missing: string[];
};

export type TwoDimensionVerdict = {
  outcome: ReviewVerdictOutcome;
  ticketCompletion: DimensionVerdict;
  codeCorrectness: DimensionVerdict;
  missing: string[];
  linkedIssueRef: string;
  linkedIssueDigest: string;
};

export const REVIEW_VERDICT_HEADING = "## Review Verdict";
const MAX_MISSING_ITEMS = 8;

function resolveDimensionThreshold(
  state: Pick<State, "workflowDefinition">,
  dimension: "ticket-completion" | "code-correctness",
): number {
  const goal = state.workflowDefinition?.goal;
  const criterion = goal?.criteria?.find((c) => c.dimension === dimension);
  return criterionThreshold(
    criterion ?? {},
    goal?.threshold ?? DEFAULT_CRITERION_THRESHOLD,
  );
}

function resolveDimensionQuestion(
  state: Pick<State, "workflowDefinition">,
  dimension: "ticket-completion" | "code-correctness",
  fallback: string,
): string {
  const criterion = state.workflowDefinition?.goal?.criteria?.find(
    (c) => c.dimension === dimension,
  );
  return criterion?.question ?? fallback;
}

function sanitizeMissingItem(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}

/**
 * Evaluate both PR review dimensions (`ticket-completion` and
 * `code-correctness`) and produce the combined verdict (`met` or `not_met`
 * with explicit missing reasons).
 */
export async function evaluateReviewVerdict(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<TwoDimensionVerdict> {
  const ticketThreshold = resolveDimensionThreshold(state, "ticket-completion");
  const codeThreshold = resolveDimensionThreshold(state, "code-correctness");

  const linkedIssue = state.prContext?.linkedIssue ?? null;
  const linkedIssueRef = linkedIssue
    ? formatLinkedIssueRef(linkedIssue)
    : state.prContext?.linkedIssueRef
      ? formatLinkedIssueRef(state.prContext.linkedIssueRef)
      : "";
  const linkedIssueDigest = state.prContext?.linkedIssueDigest ?? "";

  // 1. Deterministic baseline for code-correctness: open blocking findings
  //    (excluding pre-existing and ancestor-attributed findings) plus any
  //    carried-over blocking findings from prior reviews.
  const { excludeIds, carried } = signalBlockers(state);
  const openBlocking = (state.findings ?? []).filter(
    (f) => f.severity === "blocking" && !excludeIds.has(f.id),
  );
  const blockerCount = openBlocking.length + carried.length;
  const codeDetMet = blockerCount === 0;
  const codeMissing = [
    ...openBlocking.map((f) => sanitizeMissingItem(f.title || f.body || "Blocking finding")),
    ...carried.map((c) => sanitizeMissingItem(c.title || "Carried blocking finding")),
  ]
    .filter(Boolean)
    .slice(0, MAX_MISSING_ITEMS);

  // 2. Deterministic baseline for ticket-completion:
  //    PRs without a linked GitHub issue are handled gracefully.
  const ticketDetMet = true;
  const ticketDetReason = linkedIssue
    ? `Evaluated against linked issue ${linkedIssueRef}.`
    : state.prContext?.linkedIssueStatus === "unavailable"
      ? `Linked issue ${linkedIssueRef} could not be fetched; evaluated against PR description.`
      : "No linked GitHub issue; evaluated against PR description.";

  let response: DecisionsResponse | null = null;
  if (isDecisionEnabled("workflow_outcome", deps.env ?? {})) {
    const ticketQuestion = resolveDimensionQuestion(
      state,
      "ticket-completion",
      "Does the pull request deliver what the linked ticket asked for?",
    );
    const codeQuestion = resolveDimensionQuestion(
      state,
      "code-correctness",
      "Is the pull request correct and safe to merge?",
    );
    const questions: Record<string, DecisionQuestion> = {
      ticket_completion: {
        type: "noul",
        instructions: linkedIssue
          ? `${ticketQuestion} Linked issue ${linkedIssueRef}: "${linkedIssue.title}".`
          : `${ticketQuestion} No linked GitHub issue was referenced; evaluate against the PR description.`,
      },
      code_correctness: {
        type: "noul",
        instructions: `${codeQuestion} Open blocking findings: ${blockerCount}.`,
      },
    };
    try {
      const call = await resolveDecider(
        deps,
        {
          model: ctx.decisionModel ?? null,
          sessionId: ctx.jobName ?? null,
        },
        deps.fetch,
      );
      response = await call(
        {
          state: {
            stage: "review-verdict",
            pr_title: ctx.prTitle ?? "",
            linked_issue_ref: linkedIssueRef || null,
            linked_issue_title: linkedIssue?.title ?? null,
            linked_issue_digest: linkedIssueDigest || null,
            open_blocking_count: blockerCount,
          },
          questions,
        },
        { env: deps.env ?? {}, log: deps.log, decisionName: "workflow_outcome" },
      );
      deps.decideLensTelemetry?.push(
        decisionLensRow("workflow_outcome", response),
      );
    } catch (err) {
      (deps.errlog ?? deps.log)?.(
        "decisions",
        "review verdict decision failed; keeping deterministic verdict",
        { err: String(err instanceof Error ? err.message : err) },
      );
      response = null;
    }
  }

  const ticketAnswer = response?.answers?.ticket_completion;
  const ticketProb = ticketAnswer ? answerProbability(ticketAnswer) : null;
  const ticketGate = backstopMet(ticketDetMet, ticketProb, ticketThreshold);
  const ticketMissing = ticketGate.met
    ? []
    : [
        linkedIssue
          ? `Linked issue ${linkedIssueRef} ("${sanitizeMissingItem(linkedIssue.title)}") is not fully delivered (score ${(ticketProb ?? 0).toFixed(2)} < ${ticketThreshold.toFixed(2)}).`
          : `Ticket completion threshold not met (score ${(ticketProb ?? 0).toFixed(2)} < ${ticketThreshold.toFixed(2)}).`,
      ];
  const ticketVerdict: DimensionVerdict = {
    dimension: "ticket-completion",
    met: ticketGate.met,
    score: ticketProb ?? (ticketGate.met ? 1 : 0),
    threshold: ticketThreshold,
    source: ticketGate.source,
    reason: ticketGate.met
      ? ticketDetReason
      : ticketMissing[0] ?? "Ticket completion criterion not met.",
    missing: ticketMissing,
  };

  const codeAnswer = response?.answers?.code_correctness;
  const codeProb = codeAnswer ? answerProbability(codeAnswer) : null;
  const codeGate = backstopMet(codeDetMet, codeProb, codeThreshold);
  const finalCodeMissing = codeGate.met
    ? []
    : codeMissing.length > 0
      ? codeMissing
      : [
          `Code correctness threshold not met (score ${(codeProb ?? 0).toFixed(2)} < ${codeThreshold.toFixed(2)}).`,
        ];
  const codeVerdict: DimensionVerdict = {
    dimension: "code-correctness",
    met: codeGate.met,
    score: codeProb ?? (codeGate.met ? 1 : 0),
    threshold: codeThreshold,
    source: codeGate.source,
    reason: codeGate.met
      ? "No blocking code-correctness findings."
      : blockerCount > 0
        ? `${blockerCount} blocking finding${blockerCount === 1 ? "" : "s"} must be resolved.`
        : finalCodeMissing[0] ?? "Code correctness criterion not met.",
    missing: finalCodeMissing,
  };

  const combinedMet = ticketVerdict.met && codeVerdict.met;
  const missing = [...ticketVerdict.missing, ...codeVerdict.missing].slice(
    0,
    MAX_MISSING_ITEMS,
  );

  return {
    outcome: combinedMet ? "met" : "not_met",
    ticketCompletion: ticketVerdict,
    codeCorrectness: codeVerdict,
    missing,
    linkedIssueRef,
    linkedIssueDigest,
  };
}

/**
 * Render the two-dimension verdict section for inclusion in the single
 * PR review summary comment. Uses plain Markdown with no emoji and no
 * bare path:line tokens so it satisfies summary lint and inline-only rules.
 */
export function renderReviewVerdictBlock(verdict: TwoDimensionVerdict): string {
  const outcomeLabel = verdict.outcome === "met" ? "Met" : "Not met";
  const tcLabel = verdict.ticketCompletion.met ? "Met" : "Not met";
  const ccLabel = verdict.codeCorrectness.met ? "Met" : "Not met";
  const lines = [
    REVIEW_VERDICT_HEADING,
    "",
    `**Outcome:** ${outcomeLabel}`,
    "",
    "| Dimension | Status | Detail |",
    "| --------- | ------ | ------ |",
    `| \`ticket-completion\` | ${tcLabel} | ${verdict.ticketCompletion.reason.replace(/\|/g, "\\|")} |`,
    `| \`code-correctness\` | ${ccLabel} | ${verdict.codeCorrectness.reason.replace(/\|/g, "\\|")} |`,
  ];
  if (verdict.outcome === "not_met" && verdict.missing.length > 0) {
    lines.push("", "**Missing:**");
    for (const item of verdict.missing) {
      lines.push(`- ${item}`);
    }
  }
  return lines.join("\n");
}
