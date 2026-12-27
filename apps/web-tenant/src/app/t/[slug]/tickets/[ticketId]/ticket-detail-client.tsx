"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ExternalLinkIcon,
  Input,
  Label,
  PageContainer,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  Goal,
  Theme,
  Ticket,
  TicketAdoption,
  TicketLineageSummary,
} from "@boop/api-client/tenant";
import { tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import {
  LINKED_PRS_EMPTY_LABEL,
  safeTicketUrl,
  ticketCoordinate,
  ticketDisplayTitle,
  ticketSourceLabel,
  ticketStateBadgeVariant,
  ticketStateLabel,
  ticketStateReason,
} from "@/lib/tickets";
import { LocalTime } from "@/app/_components/local-time";

const NO_THEME_VALUE = "__none__";
const NO_GOAL_VALUE = "__none__";

export function TicketDetailClient({
  slug,
  initialTicket,
  initialAdoptions,
  initialLineage,
  themes,
  themesUnavailable,
  goals = [],
  goalsUnavailable = false,
}: {
  slug: string;
  initialTicket: Ticket;
  initialAdoptions: TicketAdoption[];
  initialLineage?: TicketLineageSummary;
  themes: Theme[];
  themesUnavailable: boolean;
  goals?: Goal[];
  goalsUnavailable?: boolean;
}) {
  const [ticket, setTicket] = useState<Ticket>(initialTicket);
  const [adoptions, setAdoptions] =
    useState<TicketAdoption[]>(initialAdoptions);
  const [goalId, setGoalId] = useState(initialTicket.goal_id ?? "");
  const [themeId, setThemeId] = useState(initialTicket.theme_id ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [goalError, setGoalError] = useState<string | null>(null);

  const ticketsHref = `/t/${encodeURIComponent(slug)}/tickets`;
  const goalsHref = `/t/${encodeURIComponent(slug)}/goals`;
  const knowledgeHref = `/t/${encodeURIComponent(slug)}/knowledge`;
  const runsHref = `/t/${encodeURIComponent(slug)}/runs`;
  const title = ticketDisplayTitle(ticket);
  const coord = ticketCoordinate(ticket);
  const verdict = ticket.triage_verdict;
  const reason =
    ticket.state === "not_run" && verdict?.reason
      ? verdict.reason
      : ticketStateReason(ticket.state);
  const externalUrl = safeTicketUrl(ticket.url);
  const useGoalSelect = !goalsUnavailable && goals.length > 0;
  const legacyGoalId =
    initialTicket.goal_id && !goals.some((g) => g.id === initialTicket.goal_id)
      ? initialTicket.goal_id
      : null;
  const knownGoalMatch =
    goals.some((g) => g.id === goalId) || goalId === legacyGoalId;
  const matchedGoal = ticket.goal_id
    ? goals.find((g) => g.id === ticket.goal_id)
    : undefined;
  const matchedTheme = ticket.theme_id
    ? themes.find((t) => t.id === ticket.theme_id)
    : undefined;
  const useThemeSelect = !themesUnavailable && themes.length > 0;
  const legacyThemeId =
    initialTicket.theme_id &&
    !themes.some((t) => t.id === initialTicket.theme_id)
      ? initialTicket.theme_id
      : null;
  const knownThemeMatch =
    themes.some((t) => t.id === themeId) || themeId === legacyThemeId;

  async function handleAdopt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedGoal = goalId.trim();
    if (!trimmedGoal) {
      setGoalError("Goal ID is required.");
      setNotice(null);
      return;
    }
    setGoalError(null);
    setBusy(true);
    setNotice(null);

    const trimmedTheme = themeId.trim();
    try {
      const result = await tenantApi().adoptTenantTicket(slug, ticket.id, {
        goal_id: trimmedGoal,
        ...(trimmedTheme ? { theme_id: trimmedTheme } : {}),
      });
      setTicket(result.ticket);
      setAdoptions((prev) => [result.adoption, ...prev]);
      setGoalId(result.ticket.goal_id ?? trimmedGoal);
      setThemeId(result.ticket.theme_id ?? "");
      const resolvedGoalTitle =
        goals.find((g) => g.id === result.adoption.goal_id)?.title ?? "the selected goal";
      setNotice({
        kind: "ok",
        text: `Ticket linked to ${resolvedGoalTitle}.`,
      });
    } catch (err) {
      setNotice({
        kind: "err",
        text: tenantActionError(err, "adopt ticket"),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageContainer gap="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href={ticketsHref}
          className="inline-flex min-h-7 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
        >
          Back to tickets
        </Link>
        {externalUrl ? (
          <a
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-7 items-center gap-1.5 text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            Open source
            <ExternalLinkIcon size={14} aria-hidden />
          </a>
        ) : null}
      </div>

      <Surface>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-[240px]">
              <h2 className="break-words text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
                {title}
              </h2>
              <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                {coord}
              </p>
            </div>
            <div className="flex flex-col items-start gap-1 sm:items-end">
              <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                {ticketStateLabel(ticket.state)}
              </Badge>
              {reason ? (
                <span className="text-xs text-muted-foreground">{reason}</span>
              ) : null}
            </div>
          </div>

          <dl className="grid grid-cols-1 gap-3 border-t border-border pt-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">Source</dt>
              <dd className="mt-0.5 text-foreground">
                {ticketSourceLabel(ticket.source)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">Goal</dt>
              <dd className="mt-0.5 break-all">
                {ticket.goal_id ? (
                  matchedGoal ? (
                    <Link
                      href={`${goalsHref}/${encodeURIComponent(matchedGoal.id)}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {matchedGoal.title}
                    </Link>
                  ) : (
                    <span className="font-mono text-foreground">
                      {ticket.goal_id}
                    </span>
                  )
                ) : (
                  <Badge variant="outline">Not adopted</Badge>
                )}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">Theme</dt>
              <dd className="mt-0.5 break-all text-foreground">
                {ticket.theme_id ? (
                  <Link
                    href={`${knowledgeHref}?tab=themes`}
                    className="font-medium text-link hover:underline"
                  >
                    {matchedTheme ? matchedTheme.title : "View theme"}
                  </Link>
                ) : (
                  <span className="text-muted-foreground">None</span>
                )}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">Created</dt>
              <dd className="mt-0.5 text-xs text-muted-foreground">
                <LocalTime iso={ticket.created_at} />
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">Updated</dt>
              <dd className="mt-0.5 text-xs text-muted-foreground">
                <LocalTime iso={ticket.updated_at} />
              </dd>
            </div>
          </dl>
          <Collapsible>
            <CollapsibleTrigger className="cursor-pointer border-0 bg-transparent p-0 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground">
              Technical details
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 rounded-sm border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Body digest: </span>
              <span className="break-all font-mono">{ticket.body_digest}</span>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Body" subtitle="Frozen work item text" />}>
        {ticket.body.trim() ? (
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
            {ticket.body}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">No body provided.</p>
        )}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Triage verdict"
            subtitle="Machine-readable validation and routing decision"
          />
        }
      >
        {verdict ? (
          <div className="flex min-w-0 flex-col gap-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={ticketStateBadgeVariant(verdict.outcome)}>
                {ticketStateLabel(verdict.outcome)}
              </Badge>
              <Badge variant={verdict.reproducible ? "default" : "outline"}>
                {verdict.reproducible ? "Reproducible" : "Not reproduced"}
              </Badge>
              <Badge variant={verdict.is_bug ? "secondary" : "outline"}>
                {verdict.is_bug ? "Bug" : "Non-bug"}
              </Badge>
              <Badge variant={verdict.is_actionable ? "default" : "outline"}>
                {verdict.is_actionable ? "Actionable" : "Not actionable"}
              </Badge>
              {verdict.next_profile ? (
                <Badge variant="secondary">Next: {verdict.next_profile}</Badge>
              ) : null}
            </div>

            <p className="break-words text-foreground">{verdict.reason}</p>

            {verdict.evidence.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  Evidence
                </span>
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {verdict.evidence.map((item, idx) => (
                    <li key={`${idx}-${item}`} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
              <Link
                href={`${runsHref}/${encodeURIComponent(verdict.run_id)}`}
                className="break-all font-mono text-link hover:underline"
              >
                View triage run ({verdict.run_id})
              </Link>
              <LocalTime iso={verdict.recorded_at} />
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No triage verdict recorded yet.
          </p>
        )}
      </Surface>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Surface header={<SurfaceHeaderTitle title="Linked pull requests" />}>
          {initialLineage && initialLineage.prs.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
              {initialLineage.prs.map((prRef) => {
                const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(prRef);
                return (
                  <li key={prRef} className="font-mono text-xs">
                    {match ? (
                      <Link
                        href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(match[1]!)}/${encodeURIComponent(match[2]!)}/${match[3]!}`}
                        className="text-link hover:underline"
                      >
                        {prRef}
                      </Link>
                    ) : (
                      prRef
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="m-0 text-sm text-muted-foreground">
              {LINKED_PRS_EMPTY_LABEL}.
            </p>
          )}
        </Surface>
        <Surface header={<SurfaceHeaderTitle title="Linked runs" />}>
          {initialLineage && initialLineage.runs.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
              {initialLineage.runs.map((runId) => (
                <li key={runId} className="font-mono text-xs">
                  <Link
                    href={`${runsHref}/${encodeURIComponent(runId)}`}
                    className="text-link hover:underline"
                  >
                    {runId}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-sm text-muted-foreground">
              No runs linked to this ticket yet.
            </p>
          )}
        </Surface>
      </div>

      <Surface
        header={
          <SurfaceHeaderTitle
            title={ticket.goal_id ? "Update goal link" : "Link to goal"}
            subtitle="Attach this ticket to a goal and optional product theme"
          />
        }
      >
        <form className="flex flex-col gap-4" onSubmit={(e) => void handleAdopt(e)} noValidate>
          {notice ? (
            <Alert
              variant={notice.kind === "err" ? "destructive" : "default"}
              role={notice.kind === "err" ? "alert" : "status"}
            >
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="adopt-goal-id">Goal</Label>
                <Link
                  href={goalsHref}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  Create a goal
                </Link>
              </div>
              {useGoalSelect ? (
                <Select
                  value={goalId && knownGoalMatch ? goalId : NO_GOAL_VALUE}
                  onValueChange={(value) => {
                    setGoalId(value === NO_GOAL_VALUE ? "" : value);
                    if (goalError) setGoalError(null);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger
                    id="adopt-goal-id"
                    aria-label="Goal"
                    aria-invalid={goalError ? true : undefined}
                    aria-describedby={goalError ? "adopt-goal-error" : undefined}
                  >
                    <SelectValue placeholder="Choose a goal" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_GOAL_VALUE}>
                        Choose a goal
                      </SelectItem>
                      {legacyGoalId ? (
                        <SelectItem value={legacyGoalId}>
                          {legacyGoalId}
                        </SelectItem>
                      ) : null}
                      {goals.map((goal) => (
                        <SelectItem key={goal.id} value={goal.id}>
                          {goal.title}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : (
                <>
                  <Input
                    id="adopt-goal-id"
                    value={goalId}
                    onChange={(e) => {
                      setGoalId(e.target.value);
                      if (goalError) setGoalError(null);
                    }}
                    placeholder="goal-id"
                    aria-invalid={goalError ? true : undefined}
                    aria-describedby={
                      [
                        goalError ? "adopt-goal-error" : undefined,
                        goalsUnavailable ? "adopt-goal-hint" : undefined,
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                    disabled={busy}
                    required
                  />
                  {goalsUnavailable ? (
                    <p
                      id="adopt-goal-hint"
                      className="text-xs text-muted-foreground"
                    >
                      Goals could not be loaded. You can still enter a goal ID
                      manually.
                    </p>
                  ) : null}
                </>
              )}
              {goalError ? (
                <p
                  id="adopt-goal-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {goalError}
                </p>
              ) : null}
            </div>

            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="adopt-theme-id">Theme (optional)</Label>
                <Link
                  href={`${knowledgeHref}?tab=themes`}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  Manage themes
                </Link>
              </div>
              {useThemeSelect ? (
                <Select
                  value={
                    themeId && knownThemeMatch ? themeId : NO_THEME_VALUE
                  }
                  onValueChange={(value) =>
                    setThemeId(value === NO_THEME_VALUE ? "" : value)
                  }
                  disabled={busy}
                >
                  <SelectTrigger id="adopt-theme-id" aria-label="Theme">
                    <SelectValue placeholder="No theme" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_THEME_VALUE}>None</SelectItem>
                      {legacyThemeId ? (
                        <SelectItem value={legacyThemeId}>
                          {legacyThemeId}
                        </SelectItem>
                      ) : null}
                      {themes.map((theme) => (
                        <SelectItem key={theme.id} value={theme.id}>
                          {theme.title}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : (
                <>
                  <Input
                    id="adopt-theme-id"
                    value={themeId}
                    onChange={(e) => setThemeId(e.target.value)}
                    placeholder="theme-id"
                    aria-describedby={
                      themesUnavailable ? "adopt-theme-hint" : undefined
                    }
                    disabled={busy}
                  />
                  {themesUnavailable ? (
                    <p
                      id="adopt-theme-hint"
                      className="text-xs text-muted-foreground"
                    >
                      Themes could not be loaded. You can still enter a theme ID
                      manually.
                    </p>
                  ) : null}
                </>
              )}
            </div>
          </div>

          <div>
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
              aria-busy={busy}
            >
              {busy
                ? "Adopting..."
                : ticket.goal_id
                  ? "Update goal"
                  : "Adopt ticket"}
            </Button>
          </div>
        </form>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Adoption history"
            subtitle="Append-only record of goal attachments"
          />
        }
      >
        {adoptions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No adoptions recorded yet.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {adoptions.map((adoption) => {
              const goalTitle =
                goals.find((g) => g.id === adoption.goal_id)?.title ?? adoption.goal_id;
              const themeTitle = adoption.theme_id
                ? (themes.find((t) => t.id === adoption.theme_id)?.title ?? adoption.theme_id)
                : null;
              return (
                <li
                  key={adoption.id}
                  className="flex min-w-0 flex-col gap-1 py-3 first:pt-0 last:pb-0 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Link
                      href={`${goalsHref}/${encodeURIComponent(adoption.goal_id)}`}
                      className="break-words font-medium text-link hover:underline"
                    >
                      {goalTitle}
                    </Link>
                    {themeTitle ? (
                      <span className="break-words text-xs text-muted-foreground">
                        Theme: {themeTitle}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span>Linked by {adoption.adopted_by}</span>
                    <LocalTime iso={adoption.adopted_at} />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Surface>
    </PageContainer>
  );
}
