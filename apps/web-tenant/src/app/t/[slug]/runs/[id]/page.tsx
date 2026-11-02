import Link from "next/link";
import { notFound } from "next/navigation";
import {
  PageContainer,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type {
  FeedbackListResponse,
  TenantArtifactsResponse,
  TenantFindingsResponse,
  TenantRun,
  TenantRunTelemetry,
  TenantRunsResponse,
} from "@boop/api-client/tenant";
import {
  fmtDateTime,
  fmtDuration,
  fmtUSD,
  runDurationMs,
} from "@/lib/client-api";
import { SummaryTab } from "./summary-tab";
import { FindingsTab } from "./findings-tab";
import { TelemetryTab } from "./telemetry-tab";
import { ArtifactsTab } from "./artifacts-tab";
import { FeedbackTab } from "./feedback-tab";
import { HistoryTab } from "./history-tab";
import { StagesTab } from "./stages-tab";
import { RunTabsNav } from "./_run-tabs-nav";
import { decodeUrlSegment } from "@boop/ui/lib/url";

// Static page title. The page renders as "Run detail" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Run detail" };

/**
 * BOOP-38: the run-detail shell — header bar + tab
 * navigation. Reads are server components; the artifacts
 * (click-to-presign) and feedback (form) tabs are client
 * components. History derives from the runs list (D2) and
 * summary deep-links to GitHub (D3).
 */

const TABS = [
  "summary",
  "stages",
  "findings",
  "telemetry",
  "artifacts",
  "feedback",
  "history",
] as const;

type TabKey = (typeof TABS)[number];

export default async function RunDetailPage(props: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const runID = decodeUrlSegment(params.id);
  const tab: TabKey =
    TABS.find((t) => t === (searchParams.tab ?? "summary")) ?? "summary";

  let run: TenantRun;
  try {
    run = await serverGet<TenantRun>(
      `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}`,
    );
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    )
      notFound();
    throw err;
  }
  const [findings, telemetry, artifacts, feedback, recentRuns] =
    await Promise.all([
      serverGet<TenantFindingsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/findings`,
      ),
      serverGet<TenantRunTelemetry>(
        `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/telemetry`,
      ),
      serverGet<TenantArtifactsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/artifacts`,
      ),
      serverGet<FeedbackListResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/feedback`,
      ),
      serverGet<TenantRunsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs?owner=${encodeURIComponent(run.owner)}&repo=${encodeURIComponent(run.repo)}&limit=200`,
      ),
    ]);

  const prHistory = recentRuns.runs
    .filter((r) => r.pr_number === run.pr_number)
    .sort(
      (a, b) =>
        new Date(a.started_at).getTime() - new Date(b.started_at).getTime(),
    );
  const runDuration = runDurationMs(run);

  return (
    <PageContainer gap="gap-4">
      <Surface
        header={
          <SurfaceHeaderTitle
            title={`${run.owner}/${run.repo}#${run.pr_number}`}
            subtitle={`Review #${run.review_number}`}
          />
        }
        actions={
          <>
            <RunStatusBadge status={run.status} />
            <Link
              href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/${run.pr_number}`}
              className="inline-flex min-h-8 items-center rounded-sm border border-input px-2.5 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
            >
              View pull request
            </Link>
          </>
        }
      >
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-5">
          <RunFact label="Model" value={run.model || "Default model"} />
          <RunFact label="Cost" value={fmtUSD(run.cost_usd)} mono />
          <RunFact label="Started" value={fmtDateTime(run.started_at)} />
          <RunFact
            label="Duration"
            value={
              runDuration === null ? "In progress" : fmtDuration(runDuration)
            }
          />
          <RunFact label="Commit" value={run.commit_sha.slice(0, 7)} mono />
        </dl>
        {run.reason ? (
          <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">
            Triggered by {run.reason}
          </p>
        ) : null}
      </Surface>

      <RunTabsNav />

      <div className="pt-2">
        {tab === "summary" ? (
          <SummaryTab
            slug={slug}
            runID={runID}
            run={run}
            artifacts={artifacts}
            findings={findings.findings}
            telemetry={telemetry}
          />
        ) : null}
        {tab === "stages" ? (
          <StagesTab run={run} artifacts={artifacts} />
        ) : null}
        {tab === "findings" ? (
          <FindingsTab run={run} findings={findings.findings} />
        ) : null}
        {tab === "telemetry" ? <TelemetryTab telemetry={telemetry} /> : null}
        {tab === "artifacts" ? (
          <ArtifactsTab slug={slug} runID={runID} artifacts={artifacts} />
        ) : null}
        {tab === "feedback" ? (
          <FeedbackTab
            slug={slug}
            runID={runID}
            initial={feedback}
            findings={findings.findings}
          />
        ) : null}
        {tab === "history" ? (
          <HistoryTab slug={slug} runID={runID} history={prHistory} />
        ) : null}
      </div>
    </PageContainer>
  );
}

function RunFact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={
          mono
            ? "mt-1 truncate font-mono text-sm text-foreground"
            : "mt-1 truncate text-sm text-foreground"
        }
      >
        {value}
      </dd>
    </div>
  );
}
