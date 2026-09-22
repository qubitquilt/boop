"use client";

import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import { RunStatusBadge } from "@boop/ui";
import type { RunStatus, TenantRun, TenantRunsResponse } from "@boop/api-client/tenant";
import { BoopApiError, fmtDuration, fmtUSD, tenantApi } from "@/lib/client-api";

/**
 * BOOP-280d / D6: the cursor-paginated runs list. Filters
 * mirror the spec's query params (repo text, status select,
 * "mine" + "triggered by me" toggles); pagination is the
 * load-more pattern over next_cursor. Rows click through
 * to the run detail (BOOP-281).
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem" };
const filterBar: React.CSSProperties = { display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" };
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.875rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const link: React.CSSProperties = { color: "inherit", textDecoration: "none" };
const label: React.CSSProperties = { display: "inline-flex", gap: "0.35rem", alignItems: "center", fontSize: "0.85rem" };

const STATUSES: (RunStatus | "")[] = ["", "pending", "running", "succeeded", "failed"];

export default function TenantRunsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [repo, setRepo] = useState("");
  const [status, setStatus] = useState<RunStatus | "">("");
  const [mine, setMine] = useState(false);
  const [triggeredByMe, setTriggeredByMe] = useState(false);

  const [runs, setRuns] = useState<TenantRun[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (nextCursor: string | null, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const q = new URLSearchParams();
        if (repo) q.set("repo", repo);
        if (status) q.set("status", status);
        if (mine) q.set("mine", "true");
        if (triggeredByMe) q.set("triggered_by", "true");
        q.set("limit", "25");
        if (nextCursor) q.set("cursor", nextCursor);
        const body = (await tenantApi().tenantRuns(slug, q.toString())) as TenantRunsResponse;
        setRuns((prev) => (append ? [...prev, ...body.runs] : body.runs));
        setCursor(body.next_cursor ?? null);
      } catch (err) {
        setError(err instanceof BoopApiError ? `boop api ${err.status}` : String(err));
      } finally {
        setLoading(false);
      }
    },
    [slug, repo, status, mine, triggeredByMe],
  );

  useEffect(() => {
    // Refetch page one whenever a filter changes.
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <div style={page}>
      <h1 style={{ fontSize: "1.2rem", margin: 0 }}>Runs</h1>

      <div style={filterBar}>
        <input
          style={input}
          placeholder="repo"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          aria-label="Filter by repo"
        />
        <select
          style={input}
          value={status}
          onChange={(e) => setStatus(e.target.value as RunStatus | "")}
          aria-label="Filter by status"
        >
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s === "" ? "all statuses" : s}
            </option>
          ))}
        </select>
        <label style={label}>
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> my PRs
        </label>
        <label style={label}>
          <input type="checkbox" checked={triggeredByMe} onChange={(e) => setTriggeredByMe(e.target.checked)} /> triggered by me
        </label>
      </div>

      {error ? <p role="alert">Failed to load runs: {error}</p> : null}

      <table style={table}>
        <thead>
          <tr>
            <th style={th}>PR</th>
            <th style={th}>Title</th>
            <th style={th}>Status</th>
            <th style={th}>Model</th>
            <th style={th}>Cost</th>
            <th style={th}>Duration</th>
            <th style={th}>Started</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td style={td}>
                <Link href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`} style={link}>
                  {run.owner}/{run.repo}#{run.pr_number}
                </Link>
              </td>
              <td style={td}>{run.reason || "—"}</td>
              <td style={td}>
                <RunStatusBadge status={run.status} />
              </td>
              <td style={td}>{run.model || "—"}</td>
              <td style={td}>{fmtUSD(run.cost_usd)}</td>
              <td style={td}>{run.duration_ms ? fmtDuration(run.duration_ms) : "—"}</td>
              <td style={td}>{new Date(run.started_at).toLocaleString()}</td>
            </tr>
          ))}
          {runs.length === 0 && !loading ? (
            <tr>
              <td style={td} colSpan={7}>
                No runs match the filters.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <div>
        <button
          style={input}
          disabled={!cursor || loading}
          onClick={() => void load(cursor, true)}
        >
          {loading ? "Loading…" : cursor ? "Load more" : "End of list"}
        </button>
      </div>
    </div>
  );
}
