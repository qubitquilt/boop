import {
  ACCEPTANCE_DIMENSION_LABELS,
  CRITERION_THRESHOLD_BOUNDS,
  formatCriterionThresholdRange,
  validateCriterionThreshold,
} from "@boop/ui";
import type {
  CriterionDimension,
  Goal,
  GoalCriterionInput,
  GoalState,
  Initiative,
} from "@boop/api-client/tenant";

/**
 * Pure domain helpers and copy constants for goals, initiatives, and
 * acceptance criteria (BOOP-551, #1061).
 */

export const GOAL_STATES: readonly GoalState[] = [
  "draft",
  "active",
  "blocked",
  "met",
  "abandoned",
] as const;

export const GOAL_STATE_LABELS: Readonly<Record<GoalState, string>> = {
  draft: "Draft",
  active: "Active",
  blocked: "Blocked",
  met: "Met",
  abandoned: "Abandoned",
};

export const GOAL_STATE_DESCRIPTIONS: Readonly<Record<GoalState, string>> = {
  draft: "Written, not started",
  active: "Work is in flight",
  blocked: "A criterion failed and nothing is moving",
  met: "Every criterion passed",
  abandoned: "Stopped by the workspace",
};

export function goalStateBadgeVariant(
  state: GoalState,
): "default" | "secondary" | "destructive" | "outline" {
  switch (state) {
    case "met":
      return "default";
    case "active":
      return "secondary";
    case "blocked":
      return "destructive";
    case "draft":
    case "abandoned":
      return "outline";
  }
}

export type CriterionDimensionSpec = {
  dimension: CriterionDimension;
  label: string;
  defaultQuestion: string;
  metMeaning: string;
};

/**
 * Closed 6-dimension platform catalog matching
 * apps/runner/src/lib/decisions/criteria.ts and docs/design/styleguide.md §7.4.
 */
export const CRITERION_DIMENSION_SPECS: readonly CriterionDimensionSpec[] = [
  {
    dimension: "ticket-completion",
    label:
      ACCEPTANCE_DIMENSION_LABELS["ticket-completion"] ?? "Ticket completion",
    defaultQuestion: "Does the change deliver what the ticket asked for?",
    metMeaning: "the change delivers what the ticket asked for",
  },
  {
    dimension: "code-correctness",
    label:
      ACCEPTANCE_DIMENSION_LABELS["code-correctness"] ?? "Code correctness",
    defaultQuestion: "Is the change correct and safe to merge?",
    metMeaning: "the change is correct and safe to merge",
  },
  {
    dimension: "change-clarity",
    label: ACCEPTANCE_DIMENSION_LABELS["change-clarity"] ?? "Change clarity",
    defaultQuestion:
      "Can a reader follow the change without asking what it does?",
    metMeaning: "a reader can follow the change without asking what it does",
  },
  {
    dimension: "context-readiness",
    label:
      ACCEPTANCE_DIMENSION_LABELS["context-readiness"] ?? "Context readiness",
    defaultQuestion:
      "Are the inputs the stage needs in the agent's context?",
    metMeaning: "the inputs the stage needs are in the agent's context",
  },
  {
    dimension: "review-coverage",
    label: ACCEPTANCE_DIMENSION_LABELS["review-coverage"] ?? "Review coverage",
    defaultQuestion: "Did the review read everything it had to read?",
    metMeaning: "the review read everything it had to read",
  },
  {
    dimension: "finding-severity",
    label:
      ACCEPTANCE_DIMENSION_LABELS["finding-severity"] ?? "Finding severity",
    defaultQuestion:
      "Does the severity assigned to each finding fit what it points at?",
    metMeaning: "the severity assigned to the finding fits what it points at",
  },
] as const;

export type CriterionDraft = {
  dimension: CriterionDimension;
  question: string;
  thresholdText: string;
};

/**
 * The goal form starts from the platform's two default criteria:
 * ticket completion and code correctness.
 */
export function defaultGoalCriterionDrafts(): CriterionDraft[] {
  return [
    {
      dimension: "ticket-completion",
      question: "Does the change deliver what the ticket asked for?",
      thresholdText: String(CRITERION_THRESHOLD_BOUNDS.default),
    },
    {
      dimension: "code-correctness",
      question: "Is the change correct and safe to merge?",
      thresholdText: String(CRITERION_THRESHOLD_BOUNDS.default),
    },
  ];
}

export function criterionDimensionLabel(dimension: CriterionDimension): string {
  return (
    ACCEPTANCE_DIMENSION_LABELS[dimension] ??
    CRITERION_DIMENSION_SPECS.find((s) => s.dimension === dimension)?.label ??
    dimension
  );
}

export function criterionDimensionDefaultDraft(
  dimension: CriterionDimension,
): CriterionDraft {
  const spec = CRITERION_DIMENSION_SPECS.find((s) => s.dimension === dimension);
  return {
    dimension,
    question: spec?.defaultQuestion ?? "",
    thresholdText: String(CRITERION_THRESHOLD_BOUNDS.default),
  };
}

export function availableDimensionsForDrafts(
  drafts: readonly CriterionDraft[],
): CriterionDimensionSpec[] {
  const used = new Set(drafts.map((d) => d.dimension));
  return CRITERION_DIMENSION_SPECS.filter((s) => !used.has(s.dimension));
}

export const GOAL_COST_CONSEQUENCE_COPY =
  "A goal runs one review per pull request it produces, plus the planning and coding steps.";

export const CRITERION_THRESHOLD_EXPLANATION_COPY =
  "The minimum confidence score a review must reach to count this criterion as met.";

export const CRITERION_REMOVE_CONFIRM_COPY =
  "Results already recorded stay on past runs; future reviews will no longer measure this criterion.";

export const CRITERION_EDIT_HISTORY_COPY =
  "Editing a criterion's wording or threshold does not rewrite results already recorded. The next review measures against the new wording.";

export const GOAL_STATE_CONTROL_COPY =
  "State is workspace-controlled. The console never sets Met or Abandoned on its own.";

export function criterionThresholdHelpText(): string {
  return `${CRITERION_THRESHOLD_EXPLANATION_COPY} Allowed range: ${formatCriterionThresholdRange()}.`;
}

/**
 * Formats criteria progress. A goal with zero criteria always reads
 * "0 of 0 criteria" and renders no progress bar.
 */
export function formatCriteriaProgress(met: number, total: number): string {
  if (total <= 0) return "0 of 0 criteria";
  return `${met} of ${total} criteria`;
}

/**
 * Only top-level initiatives (no parent_id) may be selected as a parent.
 * One level of nesting is supported today; the form never offers a third.
 */
export function topLevelInitiatives(
  initiatives: readonly Initiative[],
): Initiative[] {
  return initiatives.filter((init) => !init.parent_id);
}

export type InitiativeTreeNode = {
  initiative: Initiative;
  children: Initiative[];
  goals: Goal[];
};

export function buildInitiativeTree(
  initiatives: readonly Initiative[],
  goals: readonly Goal[],
): { nodes: InitiativeTreeNode[]; unassignedGoals: Goal[] } {
  const topLevel = topLevelInitiatives(initiatives);
  const childrenByParent = new Map<string, Initiative[]>();
  for (const init of initiatives) {
    if (!init.parent_id) continue;
    const list = childrenByParent.get(init.parent_id) ?? [];
    list.push(init);
    childrenByParent.set(init.parent_id, list);
  }

  const goalsByInit = new Map<string, Goal[]>();
  const unassignedGoals: Goal[] = [];
  const initIds = new Set(initiatives.map((i) => i.id));
  for (const goal of goals) {
    if (goal.initiative_id && initIds.has(goal.initiative_id)) {
      const list = goalsByInit.get(goal.initiative_id) ?? [];
      list.push(goal);
      goalsByInit.set(goal.initiative_id, list);
    } else {
      unassignedGoals.push(goal);
    }
  }

  const nodes: InitiativeTreeNode[] = topLevel.map((initiative) => ({
    initiative,
    children: childrenByParent.get(initiative.id) ?? [],
    goals: goalsByInit.get(initiative.id) ?? [],
  }));

  return { nodes, unassignedGoals };
}

export type CriterionFieldErrors = {
  question?: string;
  threshold?: string;
};

export function validateCriterionDrafts(drafts: readonly CriterionDraft[]): {
  criteria: GoalCriterionInput[];
  errors: Record<string, CriterionFieldErrors>;
  hasErrors: boolean;
} {
  const criteria: GoalCriterionInput[] = [];
  const errors: Record<string, CriterionFieldErrors> = {};
  let hasErrors = false;

  for (const draft of drafts) {
    const fieldErr: CriterionFieldErrors = {};
    const question = draft.question.trim();
    if (!question) {
      fieldErr.question = "Question is required.";
      hasErrors = true;
    }
    const rawThreshold = draft.thresholdText.trim();
    const parsed = rawThreshold === "" ? Number.NaN : Number(rawThreshold);
    const thresholdErr = validateCriterionThreshold(parsed);
    if (thresholdErr) {
      fieldErr.threshold = thresholdErr;
      hasErrors = true;
    }
    if (fieldErr.question || fieldErr.threshold) {
      errors[draft.dimension] = fieldErr;
    } else {
      criteria.push({
        dimension: draft.dimension,
        question,
        threshold: parsed,
      });
    }
  }

  return { criteria, errors, hasErrors };
}

export function dateInputToIso(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T23:59:59Z`;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

export function isoToDateInput(iso?: string): string {
  if (!iso) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match?.[1] ?? "";
}
