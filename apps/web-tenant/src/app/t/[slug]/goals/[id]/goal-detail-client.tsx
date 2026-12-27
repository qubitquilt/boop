"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  EmptyState,
  FormField,
  PageContainer,
  PlanBoard,
  Surface,
  SurfaceHeaderTitle,
  Tabs,
  formatConfidence,
} from "@boop/ui";
import {
  BoopApiError,
  type Goal,
  type GoalState,
  type Initiative,
  type Plan,
  type PlanItem,
  type Ticket,
} from "@boop/api-client/tenant";
import { tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import {
  CRITERION_EDIT_HISTORY_COPY,
  GOAL_STATES,
  GOAL_STATE_CONTROL_COPY,
  GOAL_STATE_DESCRIPTIONS,
  GOAL_STATE_LABELS,
  criterionDimensionLabel,
  formatCriteriaProgress,
  goalStateBadgeVariant,
  validateCriterionDrafts,
  type CriterionDraft,
  type CriterionFieldErrors,
} from "@/lib/goals";
import {
  ticketCoordinate,
  ticketDisplayTitle,
  ticketStateBadgeVariant,
  ticketStateLabel,
} from "@/lib/tickets";
import { LocalTime } from "@/app/_components/local-time";
import { CriteriaEditor } from "../criteria-editor";

type DetailTab = "progress" | "plan" | "tickets" | "prs" | "knowledge";

function criteriaToDrafts(goal: Goal): CriterionDraft[] {
  return goal.criteria.map((c) => ({
    dimension: c.dimension,
    question: c.question,
    thresholdText: String(c.threshold),
  }));
}

function deriveBranchHref(
  item: PlanItem,
  ticket?: Ticket,
): string | undefined {
  const branch = item.branch.trim();
  if (!branch) return undefined;
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  if (ticket?.owner && ticket?.repo) {
    return `https://github.com/${encodeURIComponent(ticket.owner)}/${encodeURIComponent(ticket.repo)}/tree/${encodedBranch}`;
  }
  if (item.pr_url) {
    try {
      const parsed = new URL(item.pr_url);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        parsed.hostname === "github.com"
      ) {
        const parts = parsed.pathname.split("/").filter(Boolean);
        if (parts.length >= 4 && parts[2] === "pull") {
          const owner = parts[0]!;
          const repo = parts[1]!;
          return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/${encodedBranch}`;
        }
      }
    } catch {
      // Ignore invalid URLs; PlanBoard still displays the branch name.
    }
  }
  return undefined;
}

export function GoalDetailClient({
  slug,
  initialGoal,
  initiatives,
  tickets,
  initialPlan = null,
  initialPlanError = null,
}: {
  slug: string;
  initialGoal: Goal;
  initiatives: Initiative[];
  tickets: Ticket[];
  initialPlan?: Plan | null;
  initialPlanError?: string | null;
}) {
  const [goal, setGoal] = useState<Goal>(initialGoal);
  const [activeTab, setActiveTab] = useState<DetailTab>("progress");
  const [plan, setPlan] = useState<Plan | null>(initialPlan);
  const [planError, setPlanError] = useState<string | null>(initialPlanError);
  const [planBusy, setPlanBusy] = useState(false);
  const [kickoffBusy, setKickoffBusy] = useState(false);
  const [kickoffNotice, setKickoffNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [stateBusy, setStateBusy] = useState(false);
  const [editingCriteria, setEditingCriteria] = useState(false);
  const [drafts, setDrafts] = useState<CriterionDraft[]>(() =>
    criteriaToDrafts(initialGoal),
  );
  const [criteriaBusy, setCriteriaBusy] = useState(false);
  const [criteriaErrors, setCriteriaErrors] = useState<
    Record<string, CriterionFieldErrors>
  >({});
  const [criteriaFormError, setCriteriaFormError] = useState<string | null>(
    null,
  );
  const [notice, setNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);

  const goalsHref = `/t/${encodeURIComponent(slug)}/goals`;
  const initiativesHref = `${goalsHref}?tab=initiatives`;
  const ticketsHref = `/t/${encodeURIComponent(slug)}/tickets`;
  const knowledgeHref = `/t/${encodeURIComponent(slug)}/knowledge`;
  const ticketById = useMemo(
    () => new Map(tickets.map((t) => [t.id, t])),
    [tickets],
  );
  const parentInitiative = goal.initiative_id
    ? initiatives.find((i) => i.id === goal.initiative_id)
    : undefined;

  const totalCriteria = goal.criteria.length;
  const progressLabel = formatCriteriaProgress(0, totalCriteria);

  async function handleKickoffPlan() {
    setKickoffBusy(true);
    setKickoffNotice(null);
    try {
      const res = await tenantApi().kickoffTenantGoalPlan(slug, goal.id);
      setKickoffNotice({
        kind: "ok",
        text: `Planning queued (workflow ${res.workflow_id}). Refresh shortly to see the plan board.`,
      });
    } catch (err) {
      setKickoffNotice({
        kind: "err",
        text: tenantActionError(err, "start planning for this goal"),
      });
    } finally {
      setKickoffBusy(false);
    }
  }

  async function handleRefreshPlan() {
    setPlanBusy(true);
    setPlanError(null);
    try {
      const res = await tenantApi().getTenantGoalPlan(slug, goal.id);
      setPlan(res.plan ?? null);
    } catch (err) {
      setPlanError(tenantActionError(err, "load the goal plan"));
    } finally {
      setPlanBusy(false);
    }
  }

  async function handleStateChange(nextState: GoalState) {
    if (nextState === goal.state) return;
    setStateBusy(true);
    setNotice(null);
    try {
      const updated = await tenantApi().updateTenantGoal(slug, goal.id, {
        state: nextState,
      });
      setGoal(updated);
      setNotice({
        kind: "ok",
        text: `Goal state set to ${GOAL_STATE_LABELS[updated.state]}.`,
      });
    } catch (err) {
      setNotice({
        kind: "err",
        text: tenantActionError(err, "update goal state"),
      });
    } finally {
      setStateBusy(false);
    }
  }

  async function handleSaveCriteria(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setCriteriaErrors({});
    setCriteriaFormError(null);

    const { criteria, errors, hasErrors } = validateCriterionDrafts(drafts);
    if (hasErrors) {
      setCriteriaErrors(errors);
      setCriteriaFormError("Check the highlighted criteria fields and try again.");
      return;
    }

    setCriteriaBusy(true);
    try {
      const updated = await tenantApi().updateTenantGoal(slug, goal.id, {
        criteria,
      });
      setGoal(updated);
      setDrafts(criteriaToDrafts(updated));
      setEditingCriteria(false);
      setNotice({
        kind: "ok",
        text: "Acceptance criteria saved. Already-recorded results stay untouched.",
      });
    } catch (err) {
      const message = tenantActionError(err, "save acceptance criteria");
      setCriteriaFormError(message);
      if (err instanceof BoopApiError && err.param?.message && drafts[0]) {
        setCriteriaErrors({
          [drafts[0].dimension]: { threshold: err.param.message },
        });
      }
    } finally {
      setCriteriaBusy(false);
    }
  }

  return (
    <PageContainer gap="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href={goalsHref}
          className="inline-flex min-h-7 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
        >
          Back to goals
        </Link>
      </div>

      {notice ? (
        <Alert
          variant={notice.kind === "err" ? "destructive" : "default"}
          role={notice.kind === "err" ? "alert" : "status"}
        >
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      ) : null}

      <Surface>
        <div className="flex min-w-0 flex-col gap-3">
          {parentInitiative ? (
            <div>
              <Link
                href={initiativesHref}
                data-testid="goal-parent-initiative-link"
                className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                Initiative: {parentInitiative.title}
              </Link>
            </div>
          ) : null}

          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-[240px]">
              <h2 className="m-0 break-words text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
                {goal.title}
              </h2>
              {goal.why ? (
                <p className="mt-1.5 mb-0 break-words text-sm text-muted-foreground">
                  {goal.why}
                </p>
              ) : null}
            </div>

            <div className="w-full max-w-[220px]">
              <FormField
                id="goal-detail-state"
                label="Goal state"
                description={GOAL_STATE_DESCRIPTIONS[goal.state]}
              >
                <select
                  value={goal.state}
                  onChange={(e) =>
                    void handleStateChange(e.target.value as GoalState)
                  }
                  disabled={stateBusy}
                  className="flex h-9 w-full rounded-sm border border-input bg-muted px-2.5 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {GOAL_STATES.map((st) => (
                    <option key={st} value={st}>
                      {GOAL_STATE_LABELS[st]}
                    </option>
                  ))}
                </select>
              </FormField>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-3">
              <Badge variant={goalStateBadgeVariant(goal.state)}>
                {GOAL_STATE_LABELS[goal.state]}
              </Badge>
              <span
                data-testid="goal-detail-progress"
                className="font-mono text-foreground"
              >
                {progressLabel}
              </span>
              {totalCriteria > 0 ? (
                <div
                  role="progressbar"
                  aria-label="Goal criteria progress"
                  aria-valuemin={0}
                  aria-valuemax={totalCriteria}
                  aria-valuenow={0}
                  className="h-1.5 w-28 overflow-hidden rounded-sm bg-muted"
                >
                  <div className="h-full w-0 bg-primary" />
                </div>
              ) : null}
              {goal.deadline ? (
                <span>
                  Deadline: <LocalTime iso={goal.deadline} />
                </span>
              ) : null}
            </div>
            <span>{GOAL_STATE_CONTROL_COPY}</span>
          </div>
        </div>
      </Surface>

      <div className="-mx-[var(--boop-gutter)] overflow-x-auto">
        <Tabs
          tabs={[
            { key: "progress", label: "Progress", badge: totalCriteria },
            {
              key: "plan",
              label: "Plan",
              ...(plan ? { badge: plan.items.length } : {}),
            },
            { key: "tickets", label: "Tickets", badge: tickets.length },
            { key: "prs", label: "Pull requests" },
            { key: "knowledge", label: "Knowledge" },
          ]}
          activeKey={activeTab}
          onChange={(key) => setActiveTab(key as DetailTab)}
        />
      </div>

      {activeTab === "progress" ? (
        <div
          id="boop-tabpanel-progress"
          role="tabpanel"
          aria-labelledby="boop-tab-progress"
          className="flex flex-col gap-4"
        >
          <Surface
            header={
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SurfaceHeaderTitle
                  title="Acceptance criteria"
                  subtitle={CRITERION_EDIT_HISTORY_COPY}
                />
                {!editingCriteria ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setDrafts(criteriaToDrafts(goal));
                      setCriteriaErrors({});
                      setCriteriaFormError(null);
                      setEditingCriteria(true);
                    }}
                  >
                    Edit criteria
                  </Button>
                ) : null}
              </div>
            }
          >
            {editingCriteria ? (
              <form
                data-testid="edit-criteria-form"
                className="flex flex-col gap-4"
                onSubmit={(e) => void handleSaveCriteria(e)}
                noValidate
              >
                {criteriaFormError ? (
                  <Alert variant="destructive" role="alert">
                    <AlertDescription>{criteriaFormError}</AlertDescription>
                  </Alert>
                ) : null}

                <CriteriaEditor
                  idPrefix="edit-goal"
                  drafts={drafts}
                  onChange={(next) => {
                    setDrafts(next);
                    setCriteriaErrors({});
                  }}
                  fieldErrors={criteriaErrors}
                  disabled={criteriaBusy}
                />

                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={criteriaBusy}
                    aria-busy={criteriaBusy}
                  >
                    {criteriaBusy ? "Saving..." : "Save criteria"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={criteriaBusy}
                    onClick={() => {
                      setDrafts(criteriaToDrafts(goal));
                      setCriteriaErrors({});
                      setCriteriaFormError(null);
                      setEditingCriteria(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : totalCriteria === 0 ? (
              <div
                data-testid="goal-detail-zero-criteria"
                className="text-sm text-muted-foreground"
              >
                <p className="m-0 font-medium text-foreground">
                  0 of 0 criteria
                </p>
                <p className="mt-1 mb-0 text-xs text-muted-foreground">
                  This goal currently has no acceptance criteria. Edit criteria
                  to add one of the platform dimensions.
                </p>
              </div>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {goal.criteria.map((c) => (
                  <li
                    key={c.id}
                    data-testid={`goal-criterion-${c.dimension}`}
                    className="flex min-w-0 flex-col gap-1 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {criterionDimensionLabel(c.dimension)}
                      </span>
                      <Badge variant="outline" className="font-mono text-xs">
                        {c.dimension}
                      </Badge>
                      <Badge variant="outline">Not measured</Badge>
                    </div>
                    <p className="m-0 break-words text-sm text-muted-foreground">
                      {c.question}
                    </p>
                    <p className="m-0 font-mono text-xs text-muted-foreground">
                      Threshold: {formatConfidence(c.threshold)} ({c.threshold})
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </div>
      ) : null}

      {activeTab === "plan" ? (
        <div
          id="boop-tabpanel-plan"
          role="tabpanel"
          aria-labelledby="boop-tab-plan"
          className="flex min-w-0 flex-col gap-4"
        >
          {planError ? (
            <Alert
              variant="destructive"
              role="alert"
              data-testid="goal-plan-error"
            >
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{planError}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={planBusy}
                  aria-busy={planBusy}
                  onClick={() => void handleRefreshPlan()}
                >
                  {planBusy ? "Retrying..." : "Retry"}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {kickoffNotice ? (
            <Alert
              variant={kickoffNotice.kind === "err" ? "destructive" : "default"}
              role={kickoffNotice.kind === "err" ? "alert" : "status"}
            >
              <AlertDescription>{kickoffNotice.text}</AlertDescription>
            </Alert>
          ) : null}

          {!planError && plan === null ? (
            <div className="flex flex-col gap-4">
              <Surface>
                <EmptyState
                  title="No plan recorded yet"
                  description="When the planning runner or coding foreman writes a plan for this goal, its theme groups and items appear here."
                  action={
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={kickoffBusy}
                        aria-busy={kickoffBusy}
                        onClick={() => void handleKickoffPlan()}
                      >
                        {kickoffBusy ? "Starting…" : "Generate plan"}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={planBusy}
                        aria-busy={planBusy}
                        onClick={() => void handleRefreshPlan()}
                      >
                        {planBusy ? "Refreshing…" : "Refresh"}
                      </Button>
                    </div>
                  }
                />
              </Surface>
              <Surface
                header={
                  <SurfaceHeaderTitle
                    title="Plan readiness checklist"
                    subtitle="Check these prerequisites before kicking off planning"
                  />
                }
              >
                <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
                  <li className="flex items-center justify-between gap-2">
                    <span className="text-foreground">
                      1. Acceptance criteria defined ({totalCriteria})
                    </span>
                    <Badge variant={totalCriteria > 0 ? "default" : "outline"}>
                      {totalCriteria > 0 ? "Ready" : "Optional"}
                    </Badge>
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span className="text-foreground">
                      2. Tickets linked to this goal ({tickets.length})
                    </span>
                    {tickets.length > 0 ? (
                      <Badge variant="default">Ready</Badge>
                    ) : (
                      <Link href={ticketsHref} className="text-xs font-medium text-link hover:underline">
                        Link a ticket →
                      </Link>
                    )}
                  </li>
                  <li className="flex items-center justify-between gap-2">
                    <span className="text-foreground">
                      3. Confirmed product themes in Knowledge
                    </span>
                    <Link href={`${knowledgeHref}?tab=themes`} className="text-xs font-medium text-link hover:underline">
                      Review themes →
                    </Link>
                  </li>
                </ul>
              </Surface>
            </div>
          ) : null}

          {plan !== null ? (
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={planBusy}
                  aria-busy={planBusy}
                  onClick={() => void handleRefreshPlan()}
                >
                  {planBusy ? "Refreshing..." : "Refresh"}
                </Button>
              </div>
              <PlanBoard
                plan={plan}
                ticketHref={(ticketId) =>
                  `/t/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}`
                }
                ticketLabel={(ticketId) => {
                  const ticket = ticketById.get(ticketId);
                  return ticket ? ticketCoordinate(ticket) : ticketId;
                }}
                branchHref={(item) =>
                  deriveBranchHref(item, ticketById.get(item.ticket_id))
                }
                runHref={(runId) =>
                  `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runId)}`
                }
                themesHref={knowledgeHref}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTab === "tickets" ? (
        <div
          id="boop-tabpanel-tickets"
          role="tabpanel"
          aria-labelledby="boop-tab-tickets"
        >
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Tickets"
                subtitle="Tickets adopted onto this goal"
              />
            }
          >
            {tickets.length === 0 ? (
              <div className="flex flex-col gap-2 text-sm text-muted-foreground">
                <p className="m-0">No tickets adopted onto this goal yet.</p>
                <div>
                  <Link
                    href={ticketsHref}
                    className="font-medium text-primary hover:underline"
                  >
                    Browse tickets to adopt one
                  </Link>
                </div>
              </div>
            ) : (
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {tickets.map((ticket) => (
                  <li
                    key={ticket.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0 text-sm"
                  >
                    <div className="min-w-0">
                      <Link
                        href={`${ticketsHref}/${encodeURIComponent(ticket.id)}`}
                        className="font-medium text-foreground hover:text-primary hover:underline"
                      >
                        {ticketDisplayTitle(ticket)}
                      </Link>
                      <div className="font-mono text-xs text-muted-foreground">
                        {ticketCoordinate(ticket)}
                      </div>
                    </div>
                    <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                      {ticketStateLabel(ticket.state)}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </div>
      ) : null}

      {activeTab === "prs" ? (
        <div
          id="boop-tabpanel-prs"
          role="tabpanel"
          aria-labelledby="boop-tab-prs"
        >
          <Surface header={<SurfaceHeaderTitle title="Pull requests" subtitle="PRs produced by this goal's plan items" />}>
            {plan && plan.items.some((item) => Boolean(item.pr_url)) ? (
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0 text-sm">
                {plan.items
                  .filter((item) => Boolean(item.pr_url))
                  .map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                      <span className="font-medium text-foreground">{item.title}</span>
                      <a
                        href={item.pr_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-xs text-link hover:underline"
                      >
                        PR #{item.pr_number || ""} ↗
                      </a>
                    </li>
                  ))}
              </ul>
            ) : (
              <div className="flex flex-col gap-2 text-sm text-muted-foreground">
                <p className="m-0">No pull requests linked to this goal yet.</p>
                <p className="m-0 text-xs">
                  Pull requests appear here once plan items open branches and PRs.
                </p>
              </div>
            )}
          </Surface>
        </div>
      ) : null}

      {activeTab === "knowledge" ? (
        <div
          id="boop-tabpanel-knowledge"
          role="tabpanel"
          aria-labelledby="boop-tab-knowledge"
        >
          <Surface
            header={<SurfaceHeaderTitle title="Knowledge" subtitle="Product themes referenced by this goal's plan and tickets" />}
            actions={
              <Link href={`${knowledgeHref}?tab=themes`} className="text-sm font-medium text-link hover:underline">
                Open Knowledge hub
              </Link>
            }
          >
            {plan && (plan.theme_groups.length > 0 || plan.proposed_themes.length > 0) ? (
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0 text-sm">
                {plan.theme_groups.map((group) => (
                  <li key={group.theme_id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                    <span className="font-medium text-foreground">{group.title}</span>
                    <Badge variant="outline">Confirmed</Badge>
                  </li>
                ))}
                {plan.proposed_themes.map((pt) => (
                  <li key={pt.title} className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                    <span className="font-medium text-foreground">{pt.title}</span>
                    <Badge variant="secondary">Proposed</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 text-sm text-muted-foreground">
                No themes linked to this goal yet. Confirm themes in the Knowledge hub to group plans and learnings.
              </p>
            )}
          </Surface>
        </div>
      ) : null}
    </PageContainer>
  );
}
