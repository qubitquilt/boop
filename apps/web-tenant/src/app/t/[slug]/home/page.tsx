import Link from "next/link";
import { notFound } from "next/navigation";
import {
  Alert,
  AlertDescription,
  Badge,
  EmptyState,
  GuideCallout,
  KpiCard,
  PageContainer,
  PageHeader,
  PrStatusBadge,
  Surface,
  SurfaceHeaderTitle,
  budgetUsage,
} from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { budgetAlertThreshold } from "@/lib/budget";
import { fmtUSD } from "@/lib/client-api";
import { GOAL_STATE_LABELS, formatCriteriaProgress, goalStateBadgeVariant } from "@/lib/goals";
import { prTitleMap } from "@/lib/pr-titles";
import type {
  PRsResponse,
  TenantConfig,
  TenantGoalsResponse,
  TenantKpi,
  TenantProviderProfilesResponse,
  TenantReposResponse,
  TenantRunsResponse,
  TenantSummary,
  TenantThemesResponse,
  TenantTicketsResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { HomeRecentRuns } from "@/app/_components/home-recent-runs";
import { NotAdoptedBand } from "@/app/_components/not-adopted-band";

export const metadata = { title: "Overview" };

export default async function TenantHome(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const base = `/t/${encodeURIComponent(slug)}`;

  let summary: TenantSummary;
  let config: TenantConfig;
  let kpis: TenantKpi;
  let runs: TenantRunsResponse;
  let prsResult: { body: PRsResponse; unavailable: boolean };
  let unadoptedResult: { body: TenantTicketsResponse; unavailable: boolean };
  let goalsResult: { items: TenantGoalsResponse["goals"]; unavailable: boolean };
  let themesResult: { items: TenantThemesResponse["themes"]; unavailable: boolean };
  let reposResult: { count: number; unavailable: boolean };
  let providerResult: { configured: boolean; unavailable: boolean };

  const prsPromise = serverGet<PRsResponse>(`/api/tenants/${encodeURIComponent(slug)}/prs?limit=200`)
    .then((body) => ({ body, unavailable: false }))
    .catch(() => ({ body: { prs: [] } as PRsResponse, unavailable: true }));

  const unadoptedPromise = serverGet<TenantTicketsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/tickets?adopted=false&limit=10`,
  )
    .then((body) => ({ body, unavailable: false }))
    .catch(() => ({ body: { tickets: [] } as TenantTicketsResponse, unavailable: true }));

  // Secondary orientation cards degrade gracefully with explicit unavailable flags.
  const goalsPromise = serverGet<TenantGoalsResponse>(`/api/tenants/${encodeURIComponent(slug)}/goals`)
    .then((r) => ({ items: r.goals ?? [], unavailable: false }))
    .catch(() => ({ items: [] as TenantGoalsResponse["goals"], unavailable: true }));
  const themesPromise = serverGet<TenantThemesResponse>(`/api/tenants/${encodeURIComponent(slug)}/themes`)
    .then((r) => ({ items: r.themes ?? [], unavailable: false }))
    .catch(() => ({ items: [] as TenantThemesResponse["themes"], unavailable: true }));
  const reposPromise = serverGet<TenantReposResponse>(`/api/tenants/${encodeURIComponent(slug)}/repos`)
    .then((r) => ({ count: (r.repos ?? []).length, unavailable: false }))
    .catch(() => ({ count: 0, unavailable: true }));
  const providersPromise = serverGet<TenantProviderProfilesResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/providers`,
  )
    .then((r) => ({
      configured: (r.profiles ?? []).some((p) => p.slot === "review"),
      unavailable: false,
    }))
    .catch(() => ({ configured: false, unavailable: true }));

  try {
    [
      summary,
      config,
      kpis,
      runs,
      prsResult,
      unadoptedResult,
      goalsResult,
      themesResult,
      reposResult,
      providerResult,
    ] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantConfig>(`/api/tenants/${encodeURIComponent(slug)}/config`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantRunsResponse>(`/api/tenants/${encodeURIComponent(slug)}/runs?limit=10`),
      prsPromise,
      unadoptedPromise,
      goalsPromise,
      themesPromise,
      reposPromise,
      providersPromise,
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403)) {
      notFound();
    }
    throw err;
  }

  const { body: prs, unavailable: prsFeedUnavailable } = prsResult;
  const { body: unadopted, unavailable: unadoptedUnavailable } = unadoptedResult;
  const { items: goals, unavailable: goalsUnavailable } = goalsResult;
  const { items: themes, unavailable: themesUnavailable } = themesResult;
  const { count: reposCount, unavailable: reposUnavailable } = reposResult;
  const { configured: hasProvider, unavailable: providersUnavailable } = providerResult;
  const prTitles = prTitleMap(prs.prs);

  const unavailableSections = [
    ...(goalsUnavailable ? ["goals"] : []),
    ...(themesUnavailable ? ["themes"] : []),
    ...(reposUnavailable ? ["repositories"] : []),
    ...(providersUnavailable ? ["AI providers"] : []),
  ];

  const personaName =
    config.persona && typeof config.persona === "object" && !Array.isArray(config.persona)
      ? String((config.persona as Record<string, unknown>)["name"] ?? "")
      : "";
  const monthlyBudget = kpis.monthly_budget_usd;
  const usage = budgetUsage(kpis.cost_this_month, monthlyBudget, budgetAlertThreshold(config));

  const proposedThemes = themes.filter((t) => t.state === "proposed");
  const needsReview = prs.prs.filter(
    (pr) => pr.state === "open" && (pr.review_status === "none" || pr.review_status === "failed"),
  );
  const failedOpenPrs = needsReview.filter((pr) => pr.review_status === "failed");
  const showOnboarding = runs.runs.length === 0 || (!reposUnavailable && reposCount === 0);
  const goalsInFlight = goals.filter((g) => g.state === "active" || g.state === "draft" || g.state === "blocked");

  const waitingItems: { label: string; count: number; href: string }[] = [
    ...(proposedThemes.length > 0
      ? [{ label: "proposed theme(s) to confirm", count: proposedThemes.length, href: `${base}/knowledge?tab=themes` }]
      : []),
    ...(unadopted.tickets.length > 0
      ? [{ label: "unlinked ticket(s)", count: unadopted.tickets.length, href: `${base}/tickets` }]
      : []),
    ...(failedOpenPrs.length > 0
      ? [{ label: "failed open PR review(s)", count: failedOpenPrs.length, href: `${base}/prs` }]
      : []),
  ];

  return (
    <PageContainer gap="gap-6">
      <PageHeader
        title={summary.display_name}
        subtitle={
          personaName
            ? `Active voice: ${personaName} · Your workspace at a glance.`
            : "Your workspace at a glance."
        }
        actions={
          <>
            <Link
              href={`${base}/prs`}
              className="inline-flex min-h-9 items-center rounded-sm bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              Open pull requests
            </Link>
            <Link
              href={`${base}/goals`}
              className="inline-flex min-h-9 items-center rounded-sm border border-input px-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
            >
              Goals &amp; Plans
            </Link>
          </>
        }
      />

      {summary.paused ? (
        <Alert>
          <AlertDescription>
            This workspace is paused or awaiting activation. New reviews will
            not run until an administrator resumes it.
          </AlertDescription>
        </Alert>
      ) : null}

      {unavailableSections.length > 0 ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            Some workspace sections could not be loaded ({unavailableSections.join(", ")}).
            Reload to retry; missing items below are unavailable rather than empty.
          </AlertDescription>
        </Alert>
      ) : null}

      {showOnboarding ? (
        <GuideCallout
          id={`tenant-onboarding-${slug}`}
          title="Getting started with Boop"
          badge={{ label: "Setup checklist", tone: "setup" }}
          description="Follow these steps to wire your workspace for automated PR reviews, knowledge capture, and goal-based planning."
          steps={[
            {
              label: "Connect a repository",
              detail: reposUnavailable
                ? "Could not verify connected repositories — check Repositories settings."
                : "Install & sync repos under Settings → Repositories.",
              href: `${base}/settings/repos`,
              done: !reposUnavailable && reposCount > 0,
            },
            {
              label: "Verify AI provider & budget",
              detail: providersUnavailable
                ? "Could not verify AI provider configuration — check Providers settings."
                : "Use platform defaults or bring your own key.",
              href: `${base}/settings/providers`,
              done: !providersUnavailable && (hasProvider || runs.runs.length > 0),
            },
            {
              label: "Run your first PR review",
              detail: "Open a PR or trigger Review now from Pull requests.",
              href: `${base}/prs`,
              done: runs.runs.length > 0,
            },
          ]}
        />
      ) : null}

      {waitingItems.length > 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Waiting on you"
              subtitle="Items needing confirmation, linking, or retry"
            />
          }
        >
          <div className="flex flex-wrap gap-2">
            {waitingItems.map((item) => (
              <Link
                key={item.label}
                href={item.href}
                className="inline-flex items-center gap-2 rounded-sm border border-border bg-muted/50 px-3 py-1.5 text-sm text-foreground no-underline transition-colors hover:border-input hover:bg-accent"
              >
                <Badge variant="secondary">{item.count}</Badge>
                <span>{item.label}</span>
              </Link>
            ))}
          </div>
        </Surface>
      ) : null}

      <section
        className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-2 min-[900px]:grid-cols-3"
        aria-label="Key metrics"
      >
        <KpiCard label="Reviews today" value={kpis.reviews_today} />
        <KpiCard
          label="Cost this month"
          value={fmtUSD(kpis.cost_this_month)}
          delta={
            usage.displayPct != null
              ? {
                  pct: usage.displayPct,
                  direction: "flat",
                  tone:
                    usage.state === "over"
                      ? "bad"
                      : usage.state === "warning"
                        ? "warn"
                        : "default",
                  caption: `of ${fmtUSD(monthlyBudget)} budget`,
                }
              : undefined
          }
          accent={
            usage.state === "over"
              ? "bad"
              : usage.state === "warning"
                ? "warn"
                : "default"
          }
        />
        <KpiCard label="Active members" value={kpis.active_members} />
      </section>

      {goalsInFlight.length > 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Goals in flight"
              subtitle="Active, draft, and blocked workspace goals"
            />
          }
          actions={
            <Link
              href={`${base}/goals`}
              className="text-sm font-medium text-primary hover:underline"
            >
              View all goals
            </Link>
          }
        >
          <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
            {goalsInFlight.slice(0, 4).map((goal) => (
              <li
                key={goal.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Link
                    href={`${base}/goals/${encodeURIComponent(goal.id)}`}
                    className="text-sm font-medium text-foreground hover:text-primary hover:underline"
                  >
                    {goal.title}
                  </Link>
                  <Badge variant={goalStateBadgeVariant(goal.state)}>
                    {GOAL_STATE_LABELS[goal.state]}
                  </Badge>
                </div>
                <span className="font-mono text-xs text-muted-foreground">
                  {formatCriteriaProgress(0, goal.criteria.length)}
                </span>
              </li>
            ))}
          </ul>
        </Surface>
      ) : null}

      <NotAdoptedBand
        slug={slug}
        tickets={unadopted.tickets}
        unavailable={unadoptedUnavailable}
      />

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(260px,0.8fr)_minmax(0,2fr)]">
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Pull requests to check"
              subtitle="Recent open PRs that have not been reviewed or need another look"
            />
          }
          actions={
            <Link
              href={`${base}/prs`}
              className="text-sm font-medium text-primary hover:underline"
            >
              View queue
            </Link>
          }
        >
          {prsFeedUnavailable ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                We could not load the pull request queue.
                <Link
                  href={`${base}/prs`}
                  className="font-medium underline underline-offset-4"
                >
                  Open the PR queue
                </Link>
              </AlertDescription>
            </Alert>
          ) : needsReview.length === 0 ? (
            <EmptyState
              title="Nothing needs a review right now."
              description="New and failed reviews will show here while the PR is open."
              action={
                <Link
                  href={`${base}/prs`}
                  className="text-sm font-medium text-primary hover:underline"
                >
                  Browse all pull requests
                </Link>
              }
            />
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {needsReview.slice(0, 4).map((pr) => {
                const key = `${pr.owner}/${pr.repo}#${pr.pr_number}`;
                return (
                  <li key={key} className="py-3 first:pt-0 last:pb-0">
                    <Link
                      href={`${base}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                      className="flex min-w-0 flex-col gap-2 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                    >
                      <span className="line-clamp-2 text-sm font-medium text-foreground hover:text-primary">
                        {pr.title || key}
                      </span>
                      <span className="flex flex-wrap items-center gap-2">
                        <PrStatusBadge status={pr.review_status} />
                        <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                          {key}
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </Surface>

        <Surface
          header={
            <SurfaceHeaderTitle
              title="Recent reviews"
              subtitle="The latest review jobs across this workspace"
            />
          }
          actions={
            <Link
              href={`${base}/runs`}
              className="text-sm font-medium text-primary hover:underline"
            >
              View all runs
            </Link>
          }
        >
          <div data-testid="home-recent-runs">
            {runs.runs.length === 0 ? (
              <EmptyState
                title="No reviews yet."
                description="Open a PR with the BoopPr GitHub App installed, or trigger one from the PRs feed."
                action={
                  <Link
                    href={`${base}/prs`}
                    className="text-sm font-medium text-primary hover:underline"
                  >
                    Open the PRs feed
                  </Link>
                }
              />
            ) : (
              <HomeRecentRuns slug={slug} runs={runs.runs} prTitles={prTitles} />
            )}
          </div>
        </Surface>
      </div>
    </PageContainer>
  );
}
