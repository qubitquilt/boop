import Link from "next/link";
import { notFound } from "next/navigation";
import {
  Bleed,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  KpiCard,
  PageContainer,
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
import { fmtDateTime, fmtDuration, runDurationMs } from "@/lib/client-api";
import type {
  PRsResponse,
  TenantConfig,
  TenantKpi,
  TenantRunsResponse,
  TenantSummary,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";

export const metadata = { title: "Home" };

/**
 * BOOP-37 / D5: the tenant home. "Is Boop working, and what happened
 * lately." The recent reviews lead with the PR title (joined from the
 * PRs feed) so a reader sees the change, not a repo coordinate.
 */

function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

export default async function TenantHome(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  let summary, config, kpis, runs, prs;
  try {
    [summary, config, kpis, runs, prs] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantConfig>(`/api/tenants/${encodeURIComponent(slug)}/config`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantRunsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs?limit=10`,
      ),
      serverGet<PRsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/prs?limit=200`,
      ).catch(() => ({ prs: [] }) as PRsResponse),
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const prTitles: Record<string, string> = {};
  for (const pr of prs.prs) {
    if (pr.title) prTitles[`${pr.owner}/${pr.repo}#${pr.pr_number}`] = pr.title;
  }

  const personaName =
    config.persona && typeof config.persona === "object" && !Array.isArray(config.persona)
      ? String((config.persona as Record<string, unknown>)["name"] ?? "")
      : "";
  const monthlyBudget = kpis.monthly_budget_usd;
  const budgetConfig =
    config.budget && typeof config.budget === "object" && !Array.isArray(config.budget)
      ? (config.budget as Record<string, unknown>)
      : {};
  const configuredAlert = budgetConfig["alert_threshold_pct"];
  const alertThresholdPct =
    typeof configuredAlert === "number" && Number.isFinite(configuredAlert)
      ? configuredAlert
      : 80;
  const usage = budgetUsage(kpis.cost_this_month, monthlyBudget, alertThresholdPct);

  return (
    <PageContainer gap="gap-6">
      <header>
        {/* The topbar's page title ("Home") is the page's h1; the
            workspace entity renders under it as an h2. */}
        <h2 className="text-[length:var(--boop-font-size-2xl)] font-[570] leading-tight tracking-[-0.025em] text-foreground">
          {personaName ? personaName : summary.display_name}
        </h2>
        {personaName ? (
          <p className="mt-1 text-sm text-muted-foreground">{summary.display_name}</p>
        ) : null}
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

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Recent reviews"
            subtitle="The last 10 review jobs"
          />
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
                        <span>{ms != null ? fmtDuration(ms) : "—"}</span>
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
                              {ms != null ? fmtDuration(ms) : "—"}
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
    </PageContainer>
  );
}
