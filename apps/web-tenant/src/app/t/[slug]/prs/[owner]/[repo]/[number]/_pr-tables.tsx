"use client"; // client because DataTable takes render/rowKey functions

// BOOP-380: the PR detail view's tables, fed by the one-fetch
// BOOP-373 aggregate. Runs link into the run detail page; the
// findings table carries the full open + resolved lifecycle with
// severity and lens as BOOP-379 tag filters; the telemetry
// rollup consolidates every run on the PR.

import { useRouter } from "next/navigation";
import { DataTable, KpiCard, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantPRDetailResponse, TenantPRFinding } from "@boop/api-client/tenant";
import { fmtDateTime, fmtDuration, fmtUSD, runDurationMs } from "@/lib/client-api";

const mono: React.CSSProperties = {
  fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
  color: "var(--boop-fg-soft)",
  fontSize: "var(--boop-font-size-2xs)",
};

export function PRDetailTables({
  slug,
  owner,
  repo,
  number,
  detail,
}: {
  slug: string;
  owner: string;
  repo: string;
  number: number;
  detail: TenantPRDetailResponse;
}) {
  const router = useRouter();
  const rollup = detail.telemetry_rollup;

  return (
    <>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))",
          gap: "var(--boop-spacing-md)",
        }}
      >
        <KpiCard label="Runs" value={String(rollup.run_count)} />
        <KpiCard label="Completed" value={`${rollup.success_count}/${rollup.run_count}`} />
        <KpiCard label="Total cost" value={fmtUSD(rollup.cost_usd)} />
        <KpiCard label="Total tokens" value={rollup.total_tokens.toLocaleString()} />
        <KpiCard
          label="Review time"
          value={rollup.wall_clock_ms > 0 ? fmtDuration(rollup.wall_clock_ms) : "—"}
        />
      </div>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Runs"
            subtitle={`every review of this PR, newest first · ${detail.runs.length}`}
          />
        }
      >
        <DataTable
          columns={[
            {
              key: "started_at",
              header: "Started",
              render: (r) => fmtDateTime(r.started_at),
            },
            { key: "status", header: "Status", render: (r) => <RunStatusBadge status={r.status} /> },
            { key: "review_number", header: "Review", align: "right" },
            { key: "model", header: "Model" },
            {
              key: "cost_usd",
              header: "Cost",
              align: "right",
              render: (r) => fmtUSD(r.cost_usd),
            },
            {
              key: "total_tokens",
              header: "Tokens",
              align: "right",
              render: (r) => r.total_tokens.toLocaleString(),
            },
            {
              key: "duration",
              header: "Duration",
              align: "right",
              value: (r) => runDurationMs(r) ?? -1,
              render: (r) => {
                const ms = runDurationMs(r);
                return ms != null ? (
                  fmtDuration(ms)
                ) : (
                  <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
                );
              },
            },
            {
              key: "commit_sha",
              header: "Commit",
              render: (r) => <span style={mono}>{r.commit_sha.slice(0, 7)}</span>,
            },
          ]}
          rows={detail.runs}
          rowKey={(r) => r.id}
          onRowClick={(r) =>
            router.push(`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}`)
          }
          emptyLabel="No reviews of this PR yet — trigger one from the PRs feed."
          csvFilename="runs-pr.csv"
        />
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Findings"
            subtitle={`${detail.findings_rollup.by_state["open"] ?? 0} open · ${
              detail.findings_rollup.by_state["resolved"] ?? 0
            } resolved · ${detail.findings_rollup.by_state["not-verifiable"] ?? 0} not verifiable${
              detail.findings_truncated
                ? ` · showing the 200 newest of ${Object.values(detail.findings_rollup.by_state).reduce((a, b) => a + b, 0)}`
                : ""
            }`}
          />
        }
      >
        <FindingsTable owner={owner} repo={repo} number={number} findings={detail.findings} />
      </Surface>
    </>
  );
}

function FindingsTable({
  owner,
  repo,
  number,
  findings,
}: {
  owner: string;
  repo: string;
  number: number;
  findings: TenantPRFinding[];
}) {
  const threadBase = `https://github.com/${owner}/${repo}/pull/${number}`;
  return (
    <DataTable
      columns={[
        // Lens and severity are filter dimensions, not columns
        // (BOOP-379) — the same two values stopped repeating down
        // every row the moment they became tags.
        { key: "lens", header: "Lens", asFilter: true },
        { key: "severity", header: "Severity", asFilter: true },
        {
          key: "location",
          header: "Location",
          render: (f) =>
            f.path ? (
              <span style={mono}>
                {f.path}
                {f.line ? `:${f.line}` : ""}
              </span>
            ) : (
              <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
            ),
        },
        {
          key: "headline",
          header: "Finding",
          render: (f) => (
            <div>
              <strong style={{ color: "var(--boop-fg)", fontWeight: 540 }}>{f.headline}</strong>
              {f.rationale ? (
                <div
                  style={{
                    color: "var(--boop-fg-muted)",
                    fontSize: "var(--boop-font-size-2xs)",
                    marginTop: 2,
                    lineHeight: 1.5,
                  }}
                >
                  {f.rationale}
                </div>
              ) : null}
            </div>
          ),
        },
        {
          key: "state",
          header: "State",
          value: (f) => f.state,
          render: (f) =>
            f.state === "resolved" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <span style={{ color: "var(--boop-fg)", fontSize: "var(--boop-font-size-2xs)" }}>
                  resolved
                </span>
                {f.resolved_run_id ? (
                  <span style={{ color: "var(--boop-fg-faint)", fontSize: "var(--boop-font-size-2xs)" }}>
                    by {f.resolved_run_id.slice(-7)}
                  </span>
                ) : null}
              </div>
            ) : f.state === "not-verifiable" ? (
              <span style={{ color: "var(--boop-fg-faint)" }}>not verifiable</span>
            ) : (
              <span style={{ color: "var(--boop-accent-on-soft)" }}>open</span>
            ),
        },
        {
          key: "discussion",
          header: "Discussion",
          render: (f) =>
            f.posted_comment_id ? (
              <a
                href={`${threadBase}#issuecomment-${f.posted_comment_id}`}
                target="_blank"
                rel="noreferrer"
                style={{ color: "var(--boop-accent-on-soft)", fontSize: "var(--boop-font-size-2xs)" }}
              >
                GitHub thread
              </a>
            ) : (
              <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
            ),
        },
      ]}
      rows={findings}
      rowKey={(f) => f.fingerprint}
      emptyLabel="No findings recorded on this PR."
      csvFilename="findings-pr.csv"
    />
  );
}