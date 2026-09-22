import Link from "next/link";
import { notFound } from "next/navigation";
import { RunStatusBadge } from "@boop/ui";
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

/**
 * BOOP-281: the run-detail shell — header bar + tab
 * navigation. Reads are server components; the artifacts
 * (click-to-presign) and feedback (form) tabs are client
 * components. History derives from the runs list (D2) and
 * summary deep-links to GitHub (D3).
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem" };
const headerBar: React.CSSProperties = { display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "baseline" };
const tabs: React.CSSProperties = { display: "flex", gap: "0.25rem", borderBottom: "1px solid var(--boop-color-border)" };
const tabLink = (active: boolean): React.CSSProperties => ({
  padding: "0.4rem 0.8rem",
  textDecoration: "none",
  color: "var(--boop-color-fg)",
  borderBottom: active ? "2px solid var(--boop-color-fg)" : "2px solid transparent",
  fontWeight: active ? 600 : 400,
  fontSize: "0.9rem",
});
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.85rem" };

const TABS = ["summary", "findings", "telemetry", "artifacts", "feedback", "history"] as const;

export default async function RunDetailPage(
  props: {
    params: Promise<{ slug: string; id: string }>;
    searchParams: Promise<{ tab?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const slug = decodeURIComponent(params.slug);
  const runID = decodeURIComponent(params.id);
  const tab = TABS.includes((searchParams.tab ?? "summary") as (typeof TABS)[number])
    ? (searchParams.tab ?? "summary")
    : "summary";

  // Review F4: a 404 run id (or a 403 membership miss the
  // middleware fallback somehow passed) folds to the branded
  // not-found; other failures bubble to the error boundary.
  let run: TenantRun;
  try {
    run = await serverGet<TenantRun>(`/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}`);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403)) notFound();
    throw err;
  }
  const [findings, telemetry, artifacts, feedback, recentRuns] = await Promise.all([
    serverGet<TenantFindingsResponse>(`/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/findings`),
    serverGet<TenantRunTelemetry>(`/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/telemetry`),
    serverGet<TenantArtifactsResponse>(`/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/artifacts`),
    serverGet<FeedbackListResponse>(`/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/feedback`),
    // History (D2): same owner/repo runs list, ordered by
    // started_at; the page filters to this PR's number.
    serverGet<TenantRunsResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/runs?owner=${encodeURIComponent(run.owner)}&repo=${encodeURIComponent(run.repo)}&limit=200`,
    ),
  ]);

  const prHistory = recentRuns.runs
    .filter((r) => r.pr_number === run.pr_number)
    .sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime());

  const prURL = `https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`;

  return (
    <div style={page}>
      <header>
        <div style={headerBar}>
          <h1 style={{ fontSize: "1.2rem", margin: 0 }}>
            <a href={prURL} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>
              {run.owner}/{run.repo}#{run.pr_number}
            </a>
          </h1>
          <RunStatusBadge status={run.status} />
          <span style={muted}>
            {run.model || "no model"} · {fmtUSD(run.cost_usd)} · started {new Date(run.started_at).toLocaleString()}
            {run.ended_at ? ` · ended ${new Date(run.ended_at).toLocaleString()}` : ""}
          </span>
        </div>
        <p style={{ ...muted, margin: "0.25rem 0 0" }}>
          commit {run.commit_sha.slice(0, 7)} · review #{run.review_number}
          {run.reason ? ` · ${run.reason}` : ""}
        </p>
      </header>

      <nav style={tabs} aria-label="Run detail tabs">
        {TABS.map((t) => (
          <Link
            key={t}
            href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}?tab=${t}`}
            style={tabLink(tab === t)}
          >
            {t}
          </Link>
        ))}
      </nav>

      <section>
        {tab === "summary" ? <SummaryTab slug={slug} runID={runID} run={run} artifacts={artifacts} /> : null}
        {tab === "findings" ? <FindingsTab run={run} findings={findings.findings} /> : null}
        {tab === "telemetry" ? <TelemetryTab telemetry={telemetry} /> : null}
        {tab === "artifacts" ? <ArtifactsTab slug={slug} runID={runID} artifacts={artifacts} /> : null}
        {tab === "feedback" ? <FeedbackTab slug={slug} runID={runID} initial={feedback} findings={findings.findings} /> : null}
        {tab === "history" ? <HistoryTab slug={slug} runID={runID} history={prHistory} /> : null}
      </section>
    </div>
  );
}
