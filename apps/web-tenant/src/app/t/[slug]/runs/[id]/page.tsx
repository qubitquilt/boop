import Link from "next/link";
import { notFound } from "next/navigation";
import { PageContainer, RunStatusBadge } from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type {
  FeedbackListResponse,
  TenantArtifactsResponse,
  TenantFindingsResponse,
  TenantRun,
  TenantRunTelemetry,
  TenantRunsResponse,
} from "@boop/api-client/tenant";
import { fmtUSD } from "@/lib/client-api";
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

export default async function RunDetailPage(
  props: {
    params: Promise<{ slug: string; id: string }>;
    searchParams: Promise<{ tab?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const runID = decodeUrlSegment(params.id);
  const tab: TabKey = TABS.find((t) => t === (searchParams.tab ?? "summary")) ?? "summary";

  let run: TenantRun;
  try {
    run = await serverGet<TenantRun>(
      `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}`,
    );
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }
  const [findings, telemetry, artifacts, feedback, recentRuns] = await Promise.all([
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
    .sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime());

  // prURL computed but unused

  return (
    <PageContainer gap="gap-4">
      <header
        style={{
          display: "flex",
          gap: "var(--boop-spacing-md)",
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <h2
          style={{
            margin: 0,
            color: "var(--boop-fg-strong)",
            fontSize: "var(--boop-font-size-2xl)",
            fontWeight: 570,
            letterSpacing: "-0.025em",
          }}
        >
          {/* BOOP-129: the PR is the entity — the header lands on
              the PR detail view; GitHub stays one click away. The
              page's h1 is the topbar's title ("Run detail"). */}
          <Link
            href={`/t/${encodeURIComponent(slug)}/prs/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/${run.pr_number}`}
            style={{ color: "inherit" }}
          >
            {run.owner}/{run.repo}#{run.pr_number}
          </Link>
        </h2>
        <RunStatusBadge status={run.status} />
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {run.model || "no model"} · {fmtUSD(run.cost_usd)} · started{" "}
          {new Date(run.started_at).toLocaleString()}
          {run.ended_at
            ? ` · ended ${new Date(run.ended_at).toLocaleString()}`
            : ""}
        </span>
      </header>
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
          margin: 0,
        }}
      >
        commit {run.commit_sha.slice(0, 7)} · review #{run.review_number}
        {run.reason ? ` · ${run.reason}` : ""}
      </p>

      <RunTabsNav />

      <div style={{ paddingTop: "var(--boop-spacing-md)" }}>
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
