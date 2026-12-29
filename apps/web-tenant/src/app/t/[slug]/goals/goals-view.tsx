"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  EmptyState,
  FormField,
  GuideCallout,
  Input,
  PageContainer,
  PageHeader,
  Surface,
  SurfaceHeaderTitle,
  Tabs,
} from "@boop/ui";
import {
  BoopApiError,
  type AcceptanceResult,
  type Goal,
  type Initiative,
} from "@boop/api-client/tenant";
import {
  displayGoalState,
  goalAcceptanceProgress,
} from "@/lib/acceptance";
import { tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import {
  GOAL_COST_CONSEQUENCE_COPY,
  GOAL_STATE_CONTROL_COPY,
  GOAL_STATE_LABELS,
  buildInitiativeTree,
  dateInputToIso,
  defaultGoalCriterionDrafts,
  formatCriteriaProgress,
  goalStateBadgeVariant,
  topLevelInitiatives,
  validateCriterionDrafts,
  type CriterionDraft,
  type CriterionFieldErrors,
} from "@/lib/goals";
import { LocalTime } from "@/app/_components/local-time";
import { CriteriaEditor } from "./criteria-editor";

const SELECT_CLASSES =
  "flex h-9 w-full rounded-sm border border-input bg-muted px-2.5 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

const TEXTAREA_CLASSES =
  "flex min-h-20 w-full rounded-sm border border-input bg-muted px-2.5 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export function GoalsView({
  slug,
  initialGoals,
  initialInitiatives,
  initialAcceptanceResults,
  initialError,
  initialTab = "goals",
}: {
  slug: string;
  initialGoals: Goal[];
  initialInitiatives: Initiative[];
  initialAcceptanceResults?: Record<string, AcceptanceResult[]>;
  initialError: string | null;
  initialTab?: "goals" | "initiatives";
}) {
  const [activeTab, setActiveTab] = useState<"goals" | "initiatives">(
    initialTab,
  );
  const [goals, setGoals] = useState<Goal[]>(initialGoals);
  const [initiatives, setInitiatives] =
    useState<Initiative[]>(initialInitiatives);
  const [notice, setNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);

  // Authoring form visibility
  const [showGoalForm, setShowGoalForm] = useState(false);
  const [showInitiativeForm, setShowInitiativeForm] = useState(false);

  // New Goal form state
  const [goalTitle, setGoalTitle] = useState("");
  const [goalInitiativeId, setGoalInitiativeId] = useState("");
  const [goalWhy, setGoalWhy] = useState("");
  const [goalDeadline, setGoalDeadline] = useState("");
  const [goalCriteria, setGoalCriteria] = useState<CriterionDraft[]>(() =>
    defaultGoalCriterionDrafts(),
  );
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalTitleError, setGoalTitleError] = useState<string | undefined>();
  const [goalInitiativeError, setGoalInitiativeError] = useState<
    string | undefined
  >();
  const [goalWhyError, setGoalWhyError] = useState<string | undefined>();
  const [goalCriteriaErrors, setGoalCriteriaErrors] = useState<
    Record<string, CriterionFieldErrors>
  >({});
  const [goalFormError, setGoalFormError] = useState<string | null>(null);

  // New Initiative form state
  const [initiativeTitle, setInitiativeTitle] = useState("");
  const [initiativeParentId, setInitiativeParentId] = useState("");
  const [initiativeDescription, setInitiativeDescription] = useState("");
  const [initiativeBusy, setInitiativeBusy] = useState(false);
  const [initiativeTitleError, setInitiativeTitleError] = useState<
    string | undefined
  >();
  const [initiativeParentError, setInitiativeParentError] = useState<
    string | undefined
  >();
  const [initiativeDescError, setInitiativeDescError] = useState<
    string | undefined
  >();
  const [initiativeFormError, setInitiativeFormError] = useState<string | null>(
    null,
  );

  const progressByGoal = new Map(
    initialGoals.map((g) => [
      g.id,
      goalAcceptanceProgress(initialAcceptanceResults?.[g.id] ?? []),
    ]),
  );
  const displayedState = (goal: Goal) =>
    displayGoalState(goal.state, progressByGoal.get(goal.id) ?? { blocked: false });

  const initiativeById = new Map(initiatives.map((i) => [i.id, i]));
  const eligibleParents = topLevelInitiatives(initiatives);
  const { nodes: initiativeTree, unassignedGoals } = buildInitiativeTree(
    initiatives,
    goals,
  );

  function resetGoalForm() {
    setGoalTitle("");
    setGoalInitiativeId("");
    setGoalWhy("");
    setGoalDeadline("");
    setGoalCriteria(defaultGoalCriterionDrafts());
    setGoalTitleError(undefined);
    setGoalInitiativeError(undefined);
    setGoalWhyError(undefined);
    setGoalCriteriaErrors({});
    setGoalFormError(null);
  }

  function resetInitiativeForm() {
    setInitiativeTitle("");
    setInitiativeParentId("");
    setInitiativeDescription("");
    setInitiativeTitleError(undefined);
    setInitiativeParentError(undefined);
    setInitiativeDescError(undefined);
    setInitiativeFormError(null);
  }

  async function handleCreateGoal(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setGoalTitleError(undefined);
    setGoalInitiativeError(undefined);
    setGoalWhyError(undefined);
    setGoalCriteriaErrors({});
    setGoalFormError(null);

    const trimmedTitle = goalTitle.trim();
    const {
      criteria,
      errors: critErrors,
      hasErrors: hasCritErrors,
    } = validateCriterionDrafts(goalCriteria);

    let failed = false;
    if (!trimmedTitle) {
      setGoalTitleError("Title is required.");
      failed = true;
    }
    if (hasCritErrors) {
      setGoalCriteriaErrors(critErrors);
      failed = true;
    }
    if (failed) {
      setGoalFormError("Check the highlighted fields and try again.");
      return;
    }

    setGoalBusy(true);
    try {
      const deadlineIso = dateInputToIso(goalDeadline);
      const created = await tenantApi().createTenantGoal(slug, {
        title: trimmedTitle,
        ...(goalInitiativeId ? { initiative_id: goalInitiativeId } : {}),
        ...(goalWhy.trim() ? { why: goalWhy.trim() } : {}),
        ...(deadlineIso ? { deadline: deadlineIso } : {}),
        criteria,
      });
      setGoals((prev) => [created, ...prev]);
      resetGoalForm();
      setShowGoalForm(false);
      setActiveTab("goals");
      setNotice({ kind: "ok", text: `Goal "${created.title}" created.` });
    } catch (err) {
      const message = tenantActionError(err, "create goal");
      setGoalFormError(message);
      if (err instanceof BoopApiError && err.param?.field) {
        switch (err.param.field) {
          case "title":
            setGoalTitleError(err.param.message);
            break;
          case "initiative_id":
            setGoalInitiativeError(err.param.message);
            break;
          case "why":
            setGoalWhyError(err.param.message);
            break;
          default:
            setGoalTitleError(message);
            break;
        }
      } else {
        setGoalTitleError(message);
      }
    } finally {
      setGoalBusy(false);
    }
  }

  async function handleCreateInitiative(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setInitiativeTitleError(undefined);
    setInitiativeParentError(undefined);
    setInitiativeDescError(undefined);
    setInitiativeFormError(null);

    const trimmedTitle = initiativeTitle.trim();
    if (!trimmedTitle) {
      setInitiativeTitleError("Title is required.");
      setInitiativeFormError("Check the highlighted fields and try again.");
      return;
    }

    setInitiativeBusy(true);
    try {
      const created = await tenantApi().createTenantInitiative(slug, {
        title: trimmedTitle,
        ...(initiativeParentId ? { parent_id: initiativeParentId } : {}),
        ...(initiativeDescription.trim()
          ? { description: initiativeDescription.trim() }
          : {}),
      });
      setInitiatives((prev) => [created, ...prev]);
      resetInitiativeForm();
      setShowInitiativeForm(false);
      setActiveTab("initiatives");
      setNotice({
        kind: "ok",
        text: `Initiative "${created.title}" created.`,
      });
    } catch (err) {
      const message = tenantActionError(err, "create initiative");
      setInitiativeFormError(message);
      if (err instanceof BoopApiError && err.param?.field) {
        switch (err.param.field) {
          case "title":
            setInitiativeTitleError(err.param.message);
            break;
          case "parent_id":
            setInitiativeParentError(err.param.message);
            break;
          case "description":
            setInitiativeDescError(err.param.message);
            break;
          default:
            setInitiativeTitleError(message);
            break;
        }
      } else {
        setInitiativeTitleError(message);
      }
    } finally {
      setInitiativeBusy(false);
    }
  }

  const goalsBaseHref = `/t/${encodeURIComponent(slug)}/goals`;

  return (
    <PageContainer gap="gap-4">
      <PageHeader
        title="Goals & Plans"
        subtitle={`Define what this workspace wants built and the acceptance criteria reviews measure against. ${GOAL_STATE_CONTROL_COPY}`}
        actions={
          <>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setShowGoalForm((prev) => !prev);
                setShowInitiativeForm(false);
              }}
              aria-expanded={showGoalForm}
            >
              {showGoalForm ? "Close goal form" : "New goal"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setShowInitiativeForm((prev) => !prev);
                setShowGoalForm(false);
              }}
              aria-expanded={showInitiativeForm}
            >
              {showInitiativeForm ? "Close initiative form" : "New initiative"}
            </Button>
          </>
        }
      />

      <GuideCallout
        id="goals-guide"
        title="How to kick off a plan"
        badge={{ label: "Factory workflow", tone: "preview" }}
        description="Plans turn a goal and its linked tickets into theme-grouped work items with scope and definition of done."
        steps={[
          { label: "Write a Goal & Criteria", detail: "Set what success looks like for reviews." },
          { label: "Link Tickets", detail: "Attach GitHub issues or authored tickets to the goal.", href: `/t/${encodeURIComponent(slug)}/tickets` },
          { label: "Confirm Themes & Generate Plan", detail: "Open a goal's Plan tab and click Generate plan.", href: `/t/${encodeURIComponent(slug)}/knowledge?tab=themes` },
        ]}
      />

      {initialError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{initialError}</AlertDescription>
        </Alert>
      ) : null}

      {notice ? (
        <Alert
          variant={notice.kind === "err" ? "destructive" : "default"}
          role={notice.kind === "err" ? "alert" : "status"}
        >
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      ) : null}

      {showGoalForm ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="New goal"
              subtitle="Write the target and the acceptance criteria reviews check."
            />
          }
        >
          <form
            data-testid="new-goal-form"
            className="flex min-w-0 flex-col gap-4"
            onSubmit={(e) => void handleCreateGoal(e)}
            noValidate
          >
            {goalFormError ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{goalFormError}</AlertDescription>
              </Alert>
            ) : null}

            {/* Title is always the first line, usable at 390px with zero horizontal overflow. */}
            <FormField
              id="new-goal-title"
              label="Title"
              error={goalTitleError}
            >
              <Input
                value={goalTitle}
                onChange={(e) => {
                  setGoalTitle(e.target.value);
                  if (goalTitleError) setGoalTitleError(undefined);
                }}
                placeholder="Support SSO login"
                disabled={goalBusy}
                required
              />
            </FormField>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField
                id="new-goal-initiative"
                label="Initiative (optional)"
                description="Group this goal under an initiative."
                error={goalInitiativeError}
              >
                <select
                  value={goalInitiativeId}
                  onChange={(e) => {
                    setGoalInitiativeId(e.target.value);
                    if (goalInitiativeError) setGoalInitiativeError(undefined);
                  }}
                  disabled={goalBusy}
                  className={SELECT_CLASSES}
                >
                  <option value="">None</option>
                  {initiatives.map((init) => (
                    <option key={init.id} value={init.id}>
                      {init.parent_id && initiativeById.has(init.parent_id)
                        ? `${initiativeById.get(init.parent_id)!.title} / ${init.title}`
                        : init.title}
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField
                id="new-goal-deadline"
                label="Deadline (optional)"
                description="Target completion date."
              >
                <Input
                  type="date"
                  value={goalDeadline}
                  onChange={(e) => setGoalDeadline(e.target.value)}
                  disabled={goalBusy}
                />
              </FormField>
            </div>

            <FormField
              id="new-goal-why"
              label="Why it matters (optional)"
              description="One or two sentences explaining the outcome this goal unlocks."
              error={goalWhyError}
            >
              <textarea
                value={goalWhy}
                onChange={(e) => {
                  setGoalWhy(e.target.value);
                  if (goalWhyError) setGoalWhyError(undefined);
                }}
                placeholder="Enterprise workspaces require SAML sign-in."
                disabled={goalBusy}
                className={TEXTAREA_CLASSES}
              />
            </FormField>

            <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-4">
              <div>
                <h2 className="m-0 text-sm font-medium text-foreground">
                  Acceptance criteria
                </h2>
                <p className="mt-1 mb-0 text-xs text-muted-foreground">
                  This is what Boop checks the work against. Two defaults are
                  included; their dimensions are platform-fixed while their
                  questions and thresholds are yours to edit.
                </p>
              </div>
              <CriteriaEditor
                idPrefix="new-goal"
                drafts={goalCriteria}
                onChange={(next) => {
                  setGoalCriteria(next);
                  setGoalCriteriaErrors({});
                }}
                fieldErrors={goalCriteriaErrors}
                disabled={goalBusy}
              />
            </div>

            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p
                data-testid="goal-cost-consequence"
                className="m-0 text-xs text-muted-foreground"
              >
                {GOAL_COST_CONSEQUENCE_COPY}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={goalBusy}
                  aria-busy={goalBusy}
                >
                  {goalBusy ? "Creating..." : "Create goal"}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={goalBusy}
                  onClick={() => {
                    resetGoalForm();
                    setShowGoalForm(false);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          </form>
        </Surface>
      ) : null}

      {showInitiativeForm ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="New initiative"
              subtitle="Group related goals into a one-level initiative tree."
            />
          }
        >
          <form
            data-testid="new-initiative-form"
            className="flex min-w-0 flex-col gap-4"
            onSubmit={(e) => void handleCreateInitiative(e)}
            noValidate
          >
            {initiativeFormError ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{initiativeFormError}</AlertDescription>
              </Alert>
            ) : null}

            <FormField
              id="new-initiative-title"
              label="Title"
              error={initiativeTitleError}
            >
              <Input
                value={initiativeTitle}
                onChange={(e) => {
                  setInitiativeTitle(e.target.value);
                  if (initiativeTitleError) setInitiativeTitleError(undefined);
                }}
                placeholder="Acme Platform"
                disabled={initiativeBusy}
                required
              />
            </FormField>

            <FormField
              id="new-initiative-parent"
              label="Parent initiative (optional)"
              description="One level of nesting is supported. Only top-level initiatives can be chosen as a parent."
              error={initiativeParentError}
            >
              <select
                value={initiativeParentId}
                onChange={(e) => {
                  setInitiativeParentId(e.target.value);
                  if (initiativeParentError)
                    setInitiativeParentError(undefined);
                }}
                disabled={initiativeBusy}
                className={SELECT_CLASSES}
              >
                <option value="">None (top-level initiative)</option>
                {eligibleParents.map((parent) => (
                  <option key={parent.id} value={parent.id}>
                    {parent.title}
                  </option>
                ))}
              </select>
            </FormField>

            <FormField
              id="new-initiative-description"
              label="Description (optional)"
              error={initiativeDescError}
            >
              <textarea
                value={initiativeDescription}
                onChange={(e) => {
                  setInitiativeDescription(e.target.value);
                  if (initiativeDescError) setInitiativeDescError(undefined);
                }}
                placeholder="Core identity and workspace foundation."
                disabled={initiativeBusy}
                className={TEXTAREA_CLASSES}
              />
            </FormField>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                disabled={initiativeBusy}
                aria-busy={initiativeBusy}
              >
                {initiativeBusy ? "Creating..." : "Create initiative"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={initiativeBusy}
                onClick={() => {
                  resetInitiativeForm();
                  setShowInitiativeForm(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Surface>
      ) : null}

      <div className="-mx-[var(--boop-gutter)] overflow-x-auto">
        <Tabs
          tabs={[
            { key: "goals", label: "Goals", badge: goals.length },
            {
              key: "initiatives",
              label: "Initiatives",
              badge: initiatives.length,
            },
          ]}
          activeKey={activeTab}
          onChange={(key) =>
            setActiveTab(key === "initiatives" ? "initiatives" : "goals")
          }
        />
      </div>

      {activeTab === "goals" ? (
        <div
          id="boop-tabpanel-goals"
          role="tabpanel"
          aria-labelledby="boop-tab-goals"
        >
          {goals.length === 0 ? (
            <Surface>
              <EmptyState
                title="No goals yet"
                description="Write a goal to set the acceptance criteria reviews measure work against."
                action={
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() => setShowGoalForm(true)}
                  >
                    New goal
                  </Button>
                }
              />
            </Surface>
          ) : (
            <Surface>
              <ul
                data-testid="goals-list"
                className="m-0 flex list-none flex-col divide-y divide-border p-0"
              >
                {goals.map((goal) => {
                  const init = goal.initiative_id
                    ? initiativeById.get(goal.initiative_id)
                    : undefined;
                  const total = goal.criteria.length;
                  const progress = progressByGoal.get(goal.id) ?? {
                    met: 0,
                    total,
                    blocked: false,
                  };
                  const progressLabel = formatCriteriaProgress(
                    progress.met,
                    total,
                  );
                  const state = displayedState(goal);
                  return (
                    <li
                      key={goal.id}
                      data-testid={`goal-row-${goal.id}`}
                      className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            href={`${goalsBaseHref}/${encodeURIComponent(goal.id)}`}
                            className="break-words text-sm font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                          >
                            {goal.title}
                          </Link>
                          <Badge variant={goalStateBadgeVariant(state)}>
                            {GOAL_STATE_LABELS[state]}
                          </Badge>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          {init ? (
                            <span>Initiative: {init.title}</span>
                          ) : (
                            <span>No initiative</span>
                          )}
                          <span>
                            Updated <LocalTime iso={goal.updated_at} />
                          </span>
                        </div>
                      </div>

                      <div className="flex min-w-0 shrink-0 flex-col items-start gap-1 sm:items-end">
                        <span
                          data-testid={`goal-progress-label-${goal.id}`}
                          className="font-mono text-xs text-muted-foreground"
                        >
                          {progressLabel}
                        </span>
                        {total > 0 ? (
                          <div
                            role="progressbar"
                            aria-label={`${goal.title} criteria progress`}
                            aria-valuemin={0}
                            aria-valuemax={total}
                            aria-valuenow={progress.met}
                            className="h-1.5 w-28 overflow-hidden rounded-sm bg-muted"
                          >
                            <div
                              className="h-full bg-primary"
                              style={{
                                width: `${total > 0 ? Math.round((progress.met / total) * 100) : 0}%`,
                              }}
                            />
                          </div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Surface>
          )}
        </div>
      ) : (
        <div
          id="boop-tabpanel-initiatives"
          role="tabpanel"
          aria-labelledby="boop-tab-initiatives"
          className="flex flex-col gap-4"
        >
          {initiativeTree.length === 0 ? (
            <Surface>
              <EmptyState
                title="No initiatives yet"
                description="Create an initiative to organize related goals into a one-level tree."
                action={
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() => setShowInitiativeForm(true)}
                  >
                    New initiative
                  </Button>
                }
              />
            </Surface>
          ) : (
            <div data-testid="initiatives-tree" className="flex flex-col gap-3">
              {initiativeTree.map((node) => (
                <Surface
                  key={node.initiative.id}
                  header={
                    <SurfaceHeaderTitle
                      title={node.initiative.title}
                      subtitle={node.initiative.description || undefined}
                    />
                  }
                >
                  <div className="flex flex-col gap-3">
                    {node.goals.length > 0 ? (
                      <ul className="m-0 flex list-none flex-col gap-2 p-0">
                        {node.goals.map((goal) => (
                          <li
                            key={goal.id}
                            className="flex flex-wrap items-center justify-between gap-2 text-sm"
                          >
                            <Link
                              href={`${goalsBaseHref}/${encodeURIComponent(goal.id)}`}
                              className="font-medium text-foreground hover:text-primary hover:underline"
                            >
                              {goal.title}
                            </Link>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-xs text-muted-foreground">
                                {formatCriteriaProgress(
                                  progressByGoal.get(goal.id)?.met ?? 0,
                                  goal.criteria.length,
                                )}
                              </span>
                              <Badge
                                variant={goalStateBadgeVariant(
                                  displayedState(goal),
                                )}
                              >
                                {GOAL_STATE_LABELS[displayedState(goal)]}
                              </Badge>
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    {node.children.length > 0 ? (
                      <ul className="m-0 flex list-none flex-col gap-2 border-l border-border pl-4">
                        {node.children.map((child) => {
                          const childGoals = goals.filter(
                            (g) => g.initiative_id === child.id,
                          );
                          return (
                            <li
                              key={child.id}
                              data-testid={`child-initiative-${child.id}`}
                              className="flex flex-col gap-1.5 rounded-sm bg-muted/50 p-2.5"
                            >
                              <div className="text-sm font-medium text-foreground">
                                {child.title}
                              </div>
                              {child.description ? (
                                <p className="m-0 text-xs text-muted-foreground">
                                  {child.description}
                                </p>
                              ) : null}
                              {childGoals.length > 0 ? (
                                <ul className="m-0 flex list-none flex-col gap-1 p-0 pt-1">
                                  {childGoals.map((goal) => (
                                    <li
                                      key={goal.id}
                                      className="flex flex-wrap items-center justify-between gap-2 text-xs"
                                    >
                                      <Link
                                        href={`${goalsBaseHref}/${encodeURIComponent(goal.id)}`}
                                        className="font-medium text-foreground hover:text-primary hover:underline"
                                      >
                                        {goal.title}
                                      </Link>
                                      <Badge
                                        variant={goalStateBadgeVariant(
                                          displayedState(goal),
                                        )}
                                      >
                                        {GOAL_STATE_LABELS[displayedState(goal)]}
                                      </Badge>
                                    </li>
                                  ))}
                                </ul>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  No goals attached yet.
                                </span>
                              )}
                            </li>
                          );
                        })}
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
            </div>
          )}

          {unassignedGoals.length > 0 ? (
            <Surface
              header={
                <SurfaceHeaderTitle
                  title="Unassigned goals"
                  subtitle="Goals not grouped under an initiative"
                />
              }
            >
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {unassignedGoals.map((goal) => (
                  <li
                    key={goal.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-sm"
                  >
                    <Link
                      href={`${goalsBaseHref}/${encodeURIComponent(goal.id)}`}
                      className="font-medium text-foreground hover:text-primary hover:underline"
                    >
                      {goal.title}
                    </Link>
                    <Badge variant={goalStateBadgeVariant(displayedState(goal))}>
                      {GOAL_STATE_LABELS[displayedState(goal)]}
                    </Badge>
                  </li>
                ))}
              </ul>
            </Surface>
          ) : null}
        </div>
      )}
    </PageContainer>
  );
}
