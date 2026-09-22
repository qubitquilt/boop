"use client";

import { useCallback, useEffect, useState, use } from "react";
import { BarSeriesChart, TimeSeriesChart, TimeRangePicker } from "@boop/ui";
import type { components } from "@boop/api-client/types.gen";
import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";

/**
 * BOOP-285a / D3: the reports page. Four dimension cards
 * over the spec's report shapes (by-model | by-skill |
 * by-user | by-repo — the ticket's "by-lens" wording is
 * the pre-rename vocabulary, D1). One page + dimension
 * switcher instead of the ticket's [dimension] dynamic
 * route (D3's noted deviation). TimeRangePicker drives
 * from/to with the bucket derivation from D2's contract.
 * CSV export per chart.
 */

type ReportBucket = { bucket_start: string; runs: number; cost_usd?: number };
type ReportBody = { bucket: string; from: string; to: string; buckets: ReportBucket[] };

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1.25rem" };
const cards: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "1.25rem" };
const card: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "1rem",
  display: "flex",
  flexDirection: "column",
  gap: "0.5rem",
};
const button: React.CSSProperties = {
  padding: "0.3rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
  width: "fit-content",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.8rem" };
const tabBtn = (active: boolean): React.CSSProperties => ({
  ...button,
  width: undefined,
  background: active ? "var(--boop-color-fg)" : "var(--boop-color-bg, #fff)",
  color: active ? "var(--boop-color-bg, #fff)" : "var(--boop-color-fg)",
});

const DIMENSIONS = [
  ["by-model", "By model"],
  ["by-skill", "By skill"],
  ["by-user", "By user"],
  ["by-repo", "By repo"],
] as const;

type Dimension = (typeof DIMENSIONS)[number][0];

// D2's bucket derivation: window ≤ 7d → hour, ≤ 90d → day, else week.
function bucketFor(from: string, to: string): "hour" | "day" | "week" {
  const spanDays = (new Date(to).getTime() - new Date(from).getTime()) / 86400_000;
  if (spanDays <= 7) return "hour";
  if (spanDays <= 90) return "day";
  return "week";
}

function labelFor(dim: Dimension, b: Record<string, unknown>): string {
  switch (dim) {
    case "by-model":
      return String(b["model"] ?? "?");
    case "by-skill":
      return String(b["skill"] ?? "?");
    case "by-user":
      return String(b["login"] ?? b["user_id"] ?? "?");
    case "by-repo":
      return `${b["owner"] ?? "?"}/${b["repo"] ?? "?"}`;
  }
}

function csvFor(dim: Dimension, rows: ReportBucket[]): string {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const header = "bucket_start," + (dim === "by-repo" ? "owner,repo" : dim === "by-user" ? "user_id,login" : dim === "by-skill" ? "skill" : "model") + ",runs,cost_usd";
  const body = rows
    .map((r) => {
      const b = r as unknown as Record<string, unknown>;
      const key = dim === "by-repo" ? `${b["owner"]},${b["repo"]}` : dim === "by-user" ? `${b["user_id"]},${b["login"]}` : labelFor(dim, b);
      return [r.bucket_start, key, String(r.runs), String(r.cost_usd ?? "")].map(esc).join(",");
    })
    .join("\n");
  return `${header}\n${body}`;
}

function download(rows: ReportBucket[], dim: Dimension, slug: string): void {
  const blob = new Blob([csvFor(dim, rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `boop-${slug}-${dim}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function DimensionCard({ slug, dim, range }: { slug: string; dim: Dimension; range: { from: string; to: string } }) {
  const [rows, setRows] = useState<ReportBucket[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const q = new URLSearchParams({ from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(), bucket: bucketFor(range.from, range.to) });
        const body = (await tenantApi().tenantReport(slug, dim, q.toString())) as ReportBody;
        if (alive) {
          setRows(body.buckets ?? []);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug, dim, range]);

  // Two series per dimension: totals per bucket (time
  // series) and per-key totals (bars).
  const totalsByTs = new Map<string, number>();
  const totalsByKey = new Map<string, { runs: number; cost: number }>();
  for (const r of rows ?? []) {
    const rec = r as unknown as Record<string, unknown>;
    totalsByTs.set(r.bucket_start, (totalsByTs.get(r.bucket_start) ?? 0) + r.runs);
    const key = labelFor(dim, rec);
    const prev = totalsByKey.get(key) ?? { runs: 0, cost: 0 };
    prev.runs += r.runs;
    prev.cost += r.cost_usd ?? 0;
    totalsByKey.set(key, prev);
  }
  const series = [...totalsByTs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([ts, runs]) => ({ ts, value: runs }));
  const bars = [...totalsByKey.entries()]
    .sort(([, a], [, b]) => b.runs - a.runs)
    .slice(0, 8)
    .map(([label, v]) => ({ label, value: v.runs }));

  const title = DIMENSIONS.find(([d]) => d === dim)?.[1] ?? dim;

  return (
    <div style={card}>
      <div style={{ display: "flex", gap: "0.5rem", alignItems: "baseline" }}>
        <strong>{title}</strong>
        {rows ? (
          <button style={{ ...button, marginLeft: "auto" }} onClick={() => download(rows ?? [], dim, slug)}>
            CSV
          </button>
        ) : null}
      </div>
      {error ? <p role="alert" style={{ margin: 0 }}>{error}</p> : null}
      {!error && rows === null ? <p style={muted}>Loading…</p> : null}
      {rows !== null && rows.length === 0 ? <p style={muted}>No data in range.</p> : null}
      {rows !== null && rows.length > 0 ? (
        <>
          <TimeSeriesChart label="runs" points={series} />
          <BarSeriesChart label="runs by key (top 8)" entries={bars} />
          <span style={muted}>
            cost across range: {fmtUSD([...totalsByKey.values()].reduce((a, v) => a + v.cost, 0))}
          </span>
        </>
      ) : null}
    </div>
  );
}

export default function TenantReportsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [dim, setDim] = useState<Dimension>("by-model");
  const [range, setRange] = useState(() => ({
    from: new Date(Date.now() - 30 * 86400_000).toISOString(),
    to: new Date().toISOString(),
  }));

  const setRangeStable = useCallback((next: { from: string; to: string }) => {
    setRange(next);
  }, []);

  return (
    <div style={page}>
      <div style={{ display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap" }}>
        <h1 style={{ fontSize: "1.2rem", margin: 0 }}>Reports</h1>
        {DIMENSIONS.map(([d, label]) => (
          <button key={d} style={tabBtn(dim === d)} onClick={() => setDim(d)}>
            {label}
          </button>
        ))}
      </div>
      <TimeRangePicker value={range} onChange={setRangeStable} />
      <div style={cards}>
        <DimensionCard slug={slug} dim={dim} range={range} />
      </div>
    </div>
  );
}
