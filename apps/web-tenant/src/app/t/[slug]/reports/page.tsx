"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  BarSeriesChart,
  Button,
  Surface,
  SurfaceHeaderTitle,
  TimeRangePicker,
  TimeSeriesChart,
} from "@boop/ui";

import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";

/**
 * BOOP-42 / D3: the reports page. Four dimension cards
 * over the spec's report shapes (by-model | by-skill |
 * by-user | by-repo). One page + dimension switcher
 * instead of the [dimension] dynamic route.
 */

type ReportBucket = {
  bucket_start: string;
  runs: number;
  cost_usd?: number;
};
type ReportBody = {
  bucket: string;
  from: string;
  to: string;
  buckets: ReportBucket[];
};

const DIMENSIONS = [
  ["by-model", "By model"],
  ["by-skill", "By skill"],
  ["by-user", "By user"],
  ["by-repo", "By repo"],
] as const;

type Dimension = (typeof DIMENSIONS)[number][0];

const pillBase: React.CSSProperties = {
  padding: "4px 10px",
  borderRadius: "var(--boop-radius-sm)",
  // Longhand border properties: pillActive overrides borderColor, and
  // mixing the `border` shorthand with `borderColor` on rerender makes
  // React warn (and can leave a stale color).
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--boop-border)",
  background: "transparent",
  color: "var(--boop-fg-soft)",
  fontSize: "var(--boop-font-size-2xs)",
  cursor: "pointer",
  fontFamily: "inherit",
};

const pillActive: React.CSSProperties = {
  ...pillBase,
  background: "var(--boop-accent-soft)",
  color: "var(--boop-accent-on-soft)",
  borderColor: "var(--boop-accent)",
};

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
  const esc = (v: string) =>
    /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const header =
    "bucket_start," +
    (dim === "by-repo"
      ? "owner,repo"
      : dim === "by-user"
        ? "user_id,login"
        : dim === "by-skill"
          ? "skill"
          : "model") +
    ",runs,cost_usd";
  const body = rows
    .map((r) => {
      const b = r as unknown as Record<string, unknown>;
      const key =
        dim === "by-repo"
          ? `${b["owner"]},${b["repo"]}`
          : dim === "by-user"
            ? `${b["user_id"]},${b["login"]}`
            : labelFor(dim, b);
      return [r.bucket_start, key, String(r.runs), String(r.cost_usd ?? "")]
        .map(esc)
        .join(",");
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

function DimensionCard({
  slug,
  dim,
  range,
}: {
  slug: string;
  dim: Dimension;
  range: { from: string; to: string };
}) {
  const [rows, setRows] = useState<ReportBucket[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const q = new URLSearchParams({
          from: new Date(range.from).toISOString(),
          to: new Date(range.to).toISOString(),
          bucket: bucketFor(range.from, range.to),
        });
        const body = (await tenantApi().tenantReport(
          slug,
          dim,
          q.toString(),
        )) as ReportBody;
        if (alive) {
          setRows(body.buckets ?? []);
          setError(null);
        }
      } catch (e) {
        if (alive)
          setError(
            e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
          );
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug, dim, range]);

  const totalsByTs = new Map<string, number>();
  const totalsByKey = new Map<string, { runs: number; cost: number }>();
  for (const r of rows ?? []) {
    const rec = r as unknown as Record<string, unknown>;
    totalsByTs.set(
      r.bucket_start,
      (totalsByTs.get(r.bucket_start) ?? 0) + r.runs,
    );
    const key = labelFor(dim, rec);
    const prev = totalsByKey.get(key) ?? { runs: 0, cost: 0 };
    prev.runs += r.runs;
    prev.cost += r.cost_usd ?? 0;
    totalsByKey.set(key, prev);
  }
  const series = [...totalsByTs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ts, runs]) => ({ ts, value: runs }));
  const bars = [...totalsByKey.entries()]
    .sort(([, a], [, b]) => b.runs - a.runs)
    .slice(0, 8)
    .map(([label, v]) => ({ label, value: v.runs }));

  const title = DIMENSIONS.find(([d]) => d === dim)?.[1] ?? dim;

  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title={title}
          subtitle={rows ? `${rows.length} buckets in range` : "Loading…"}
        />
      }
      actions={
        rows ? (
          <Button size="sm" onClick={() => download(rows ?? [], dim, slug)}>
            CSV
          </Button>
        ) : null
      }
    >
      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          {error}
        </p>
      ) : null}
      {!error && rows === null ? (
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          Loading…
        </p>
      ) : null}
      {rows !== null && rows.length === 0 ? (
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          No data in range.
        </p>
      ) : null}
      {rows !== null && rows.length > 0 ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--boop-spacing-md)",
          }}
        >
          <TimeSeriesChart label="runs" points={series} />
          <BarSeriesChart label="runs by key (top 8)" entries={bars} />
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
            }}
          >
            cost across range:{" "}
            {fmtUSD(
              [...totalsByKey.values()].reduce((a, v) => a + v.cost, 0),
            )}
          </span>
        </div>
      ) : null}
    </Surface>
  );
}

export default function TenantReportsPage(props: {
  params: Promise<{ slug: string }>;
}) {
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
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1280,
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-lg)",
      }}
    >
      <div
        style={{
          display: "flex",
          gap: "var(--boop-spacing-md)",
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        {DIMENSIONS.map(([d, label]) => (
          <button
            key={d}
            type="button"
            onClick={() => setDim(d)}
            style={dim === d ? pillActive : pillBase}
          >
            {label}
          </button>
        ))}
        <div style={{ marginLeft: "auto" }}>
          <TimeRangePicker value={range} onChange={setRangeStable} />
        </div>
      </div>
      <DimensionCard slug={slug} dim={dim} range={range} />
    </div>
  );
}
