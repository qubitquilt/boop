"use client";

import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  EmptyState,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { Goal, Initiative } from "@boop/api-client/tenant";
import {
  GOAL_STATE_LABELS,
  buildInitiativeTree,
  formatCriteriaProgress,
  goalStateBadgeVariant,
} from "@/lib/goals";

/**
 * The Initiatives view of the Knowledge page (#1065).
 *
 * It is the goal hierarchy the tenant built, with progress read only
 * from the goal's workspace-controlled state and its acceptance
 * criteria. No claim is generated: a goal with no measured results
 * shows its state and criteria count, never an inferred pass rate.
 */
export function InitiativesView({
  slug,
  initiatives,
  goals,
  loadError,
}: {
  slug: string;
  initiatives: Initiative[];
  goals: Goal[];
  loadError: string | null;
}) {
  const goalsBaseHref = `/t/${encodeURIComponent(slug)}/goals`;
  const { nodes, unassignedGoals } = buildInitiativeTree(initiatives, goals);
  const goalsByInitiative = new Map<string, Goal[]>();
  for (const goal of goals) {
    if (!goal.initiative_id) continue;
    const list = goalsByInitiative.get(goal.initiative_id) ?? [];
    list.push(goal);
    goalsByInitiative.set(goal.initiative_id, list);
  }

  if (loadError) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{loadError}</AlertDescription>
      </Alert>
    );
  }

  if (nodes.length === 0 && unassignedGoals.length === 0) {
    return (
      <Surface>
        <EmptyState
          title="No initiatives yet"
          description="Initiatives group the goals the workspace is working toward. Create one under Goals & Plans."
          action={
            <Link
              href={`${goalsBaseHref}?tab=initiatives`}
              className="text-sm font-medium text-link hover:underline"
            >
              Go to Goals &amp; Plans
            </Link>
          }
        />
      </Surface>
    );
  }

  return (
    <div data-testid="knowledge-initiatives" className="flex flex-col gap-4">
      <p className="m-0 text-xs text-muted-foreground">
        Progress comes from each goal&apos;s workspace state and its acceptance
        criteria.
      </p>
      {nodes.map((node) => (
        <Surface
          key={node.initiative.id}
          header={
            <SurfaceHeaderTitle
              title={node.initiative.title}
              subtitle={node.initiative.description || undefined}
            />
          }
        >
          <div className="flex min-w-0 flex-col gap-3">
            <GoalRows goals={node.goals} baseHref={goalsBaseHref} />
            {node.children.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-2 border-l border-border pl-3 p-0 sm:pl-4">
                {node.children.map((child) => (
                  <li
                    key={child.id}
                    data-testid={`knowledge-child-initiative-${child.id}`}
                    className="flex min-w-0 flex-col gap-2 rounded-sm bg-muted/50 p-2.5"
                  >
                    <div className="break-words text-sm font-medium text-foreground">
                      {child.title}
                    </div>
                    {child.description ? (
                      <p className="m-0 text-xs text-muted-foreground">
                        {child.description}
                      </p>
                    ) : null}
                    <GoalRows
                      goals={goalsByInitiative.get(child.id) ?? []}
                      baseHref={goalsBaseHref}
                    />
                  </li>
                ))}
              </ul>
            ) : null}
            {node.goals.length === 0 && node.children.length === 0 ? (
              <p className="m-0 text-xs text-muted-foreground">
                No goals or child initiatives yet.
              </p>
            ) : null}
          </div>
        </Surface>
      ))}
      {unassignedGoals.length > 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Unassigned goals"
              subtitle="Goals not grouped under an initiative"
            />
          }
        >
          <GoalRows goals={unassignedGoals} baseHref={goalsBaseHref} />
        </Surface>
      ) : null}
    </div>
  );
}

function GoalRows({
  goals,
  baseHref,
}: {
  goals: readonly Goal[];
  baseHref: string;
}) {
  if (goals.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
      {goals.map((goal) => {
        const total = goal.criteria.length;
        const met = goal.state === "met" ? total : 0;
        return (
          <li
            key={goal.id}
            data-testid={`knowledge-initiative-goal-${goal.id}`}
            className="flex min-w-0 flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
          >
            <Link
              href={`${baseHref}/${encodeURIComponent(goal.id)}`}
              className="min-w-0 break-words text-sm font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              {goal.title}
            </Link>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant={goalStateBadgeVariant(goal.state)}>
                {GOAL_STATE_LABELS[goal.state]}
              </Badge>
              <span
                data-testid={`knowledge-goal-progress-${goal.id}`}
                className="font-mono text-xs text-muted-foreground"
              >
                {formatCriteriaProgress(met, total)}
              </span>
              {total > 0 ? (
                <div
                  role="progressbar"
                  aria-label={`${goal.title} criteria progress`}
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={met}
                  className="h-1.5 w-24 overflow-hidden rounded-sm bg-muted"
                >
                  <div
                    className="h-full bg-primary"
                    style={{ width: `${total > 0 ? (met / total) * 100 : 0}%` }}
                  />
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
