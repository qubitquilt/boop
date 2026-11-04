import Link from "next/link";
import { notFound } from "next/navigation";
import {
  Alert,
  AlertDescription,
  Bleed,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  KpiCard,
  PageContainer,
  PrStatusBadge,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  budgetUsage,
} from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { budgetAlertThreshold } from "@/lib/budget";
import {
  fmtDateTime,
  fmtDuration,
  fmtUSD,
  runDurationMs,
} from "@/lib/client-api";
import { prTitleMap } from "@/lib/pr-titles";
import type {
  PRsResponse,
  TenantConfig,
  TenantKpi,
  TenantRunsResponse,
  TenantSummary,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";

export const metadata = { title: "Overview" };

/**
 * BOOP-37 / D5: the tenant home. "Is Boop working, and what happened
 * lately." The recent reviews lead with the PR title (joined from the
 * PRs feed) so a reader sees the change, not a repo coordinate.
 */

export default async function TenantHome(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  let summary: TenantSummary;
  let config: TenantConfig;
  let kpis: TenantKpi;
  let runs: TenantRunsResponse;
  let prsResult: { body: PRsResponse; unavailable: boolean };
  // The review queue depends on this feed. A failed request must not be
  // rendered as an empty queue; the recent-runs section can still render.
  const prsPromise = serverGet<PRsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/prs?limit=200`,
  )
    .then((body) => ({ body, unavailable: false }))
    .catch(() => ({ body: { prs: [] } as PRsResponse, unavailable: true }));
  try {
    [summary, config, kpis, runs, prsResult] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantConfig>(
        `/api/tenants/${encodeURIComponent(slug)}/config`,
      ),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantRunsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs?limit=10`,
      ),
      prsPromise,
    ]);
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    )
      notFound();
    throw err;
  }

  const { body: prs, unavailable: prsFeedUnavailable } = prsResult;
  const prTitles = prTitleMap(prs.prs);

  const personaName =
    config.persona &&
    typeof config.persona === "object" &&
    !Array.isArray(config.persona)
      ? String((config.persona as Record<string, unknown>)["name"] ?? "")
      : "";
  const monthlyBudget = kpis.monthly_budget_usd;
  const usage = budgetUsage(
    kpis.cost_this_month,
    monthlyBudget,
    budgetAlertThreshold(config),
  );

  return (
    <PageContainer gap="gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
            {personaName ? personaName : summary.display_name}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {personaName ? `${summary.display_name} · ` : ""}Your workspace at a
            glance.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href={`/t/${encodeURIComponent(slug)}/prs`}
            className="inline-flex min-h-9 items-center rounded-sm bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            Open pull requests
          </Link>
          <Link
            href={`/t/${encodeURIComponent(slug)}/reports`}
            className="inline-flex min-h-9 items-center rounded-sm border border-input px-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
          >
            View reports
          </Link>
        </div>
      </header>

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
              href={`/t/${encodeURIComponent(slug)}/prs`}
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
                  href={`/t/${encodeURIComponent(slug)}/prs`}
                  className="font-medium underline underline-offset-4"
                >
                  Open the PR queue
                </Link>
              </AlertDescription>
            </Alert>
          ) : (
            (() => {
              const needsReview = prs.prs.filter(
                (pr) =>
                  pr.state === "open" &&
                  (pr.review_status === "none" ||
                    pr.review_status === "failed"),
              );
              return needsReview.length === 0 ? (
                <EmptyState
                  title="Nothing needs a review right now."
                  description="New and failed reviews will show here while the PR is open."
                  action={
                    <Link
                      href={`/t/${encodeURIComponent(slug)}/prs`}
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
                          href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.pr_number}`}
                          className="flex min-w-0 flex-col gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
              );
            })()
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
              href={`/t/${encodeURIComponent(slug)}/runs`}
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
                    href={`/t/${encodeURIComponent(slug)}/prs`}
                    className="text-sm font-medium text-primary hover:underline"
                  >
                    Open the PRs feed
                  </Link>
                }
              />
            ) : (
              <>
                <div className="flex flex-col gap-2 min-[900px]:hidden">
                  {runs.runs.map((run) => {
                    const key = `${run.owner}/${run.repo}#${run.pr_number}`;
                    const ms = runDurationMs(run);
                    return (
                      <Card key={run.id}>
                        <CardHeader>
                          <CardTitle className="text-sm leading-snug">
                            <Link
                              href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                              className="hover:underline"
                            >
                              {prTitles[key] || key}
                            </Link>
                          </CardTitle>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <RunStatusBadge status={run.status} />
                            <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                              {key}
                            </span>
                          </div>
                        </CardHeader>
                        <CardContent className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
                          <span>{fmtUSD(run.cost_usd)}</span>
                          <span>{ms != null ? fmtDuration(ms) : "-"}</span>
                          <span>{fmtDateTime(run.started_at)}</span>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>

                <div className="hidden min-[900px]:block">
                  <Bleed>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>PR</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right">Cost</TableHead>
                          <TableHead className="text-right">Duration</TableHead>
                          <TableHead>Started</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {runs.runs.map((run) => {
                          const key = `${run.owner}/${run.repo}#${run.pr_number}`;
                          const ms = runDurationMs(run);
                          return (
                            <TableRow key={run.id}>
                              <TableCell className="min-w-[260px]">
                                <Link
                                  href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                                  className="block max-w-[420px] truncate font-medium text-foreground hover:underline"
                                >
                                  {prTitles[key] || key}
                                </Link>
                                <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                                  {key}
                                </span>
                              </TableCell>
                              <TableCell>
                                <RunStatusBadge status={run.status} />
                              </TableCell>
                              <TableCell className="text-right font-mono">
                                {fmtUSD(run.cost_usd)}
                              </TableCell>
                              <TableCell className="text-right font-mono">
                                {ms != null ? fmtDuration(ms) : "-"}
                              </TableCell>
                              <TableCell className="whitespace-nowrap">
                                {fmtDateTime(run.started_at)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </Bleed>
                </div>
              </>
            )}
          </div>
        </Surface>
      </div>
    </PageContainer>
  );
}
