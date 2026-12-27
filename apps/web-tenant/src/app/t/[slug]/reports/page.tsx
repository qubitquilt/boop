"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Alert,
  AlertDescription,
  BarSeriesChart,
  Button,
  EmptyState,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  TimeRangePicker,
  TimeSeriesChart,
  ToggleGroup,
  ToggleGroupItem,
} from "@boop/ui";

import { fmtUSD, tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import { bucketLabel } from "@/lib/reports";
import { decodeUrlSegment } from "@boop/ui/lib/url";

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

function bucketFor(from: string, to: string): "hour" | "day" | "week" {
  const spanDays =
    (new Date(to).getTime() - new Date(from).getTime()) / 86400_000;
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
  const [retryCount, setRetryCount] = useState(0);
  const [metric, setMetric] = useState<"runs" | "cost">("runs");

  useEffect(() => {
    let alive = true;
    setRows(null);
    setError(null);
    void (async () => {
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
        if (alive) setError(tenantActionError(e, "load this report"));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug, dim, range, retryCount]);

  const totalsByTs = new Map<string, number>();
  const totalsByKey = new Map<string, { runs: number; cost: number }>();
  for (const r of rows ?? []) {
    const rec = r as unknown as Record<string, unknown>;
    const val = metric === "cost" ? (r.cost_usd ?? 0) : r.runs;
    totalsByTs.set(
      r.bucket_start,
      (totalsByTs.get(r.bucket_start) ?? 0) + val,
    );
    const key = labelFor(dim, rec);
    const prev = totalsByKey.get(key) ?? { runs: 0, cost: 0 };
    prev.runs += r.runs;
    prev.cost += r.cost_usd ?? 0;
    totalsByKey.set(key, prev);
  }
  const series = [...totalsByTs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ts, value]) => ({ ts, value }));
  const bars = [...totalsByKey.entries()]
    .sort(([, a], [, b]) => (metric === "cost" ? b.cost - a.cost : b.runs - a.runs))
    .slice(0, 8)
    .map(([label, v]) => ({
      label,
      value: metric === "cost" ? Number(v.cost.toFixed(4)) : v.runs,
    }));

  const title = DIMENSIONS.find(([d]) => d === dim)?.[1] ?? dim;

  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title={title}
          subtitle={rows ? bucketLabel(rows.length) : "Loading…"}
        />
      }
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            value={metric}
            onValueChange={(v) => {
              if (v === "runs" || v === "cost") setMetric(v);
            }}
            variant="outline"
            size="sm"
            aria-label="Chart metric"
          >
            <ToggleGroupItem value="runs">Runs</ToggleGroupItem>
            <ToggleGroupItem value="cost">Cost (USD)</ToggleGroupItem>
          </ToggleGroup>
          {rows && rows.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => download(rows ?? [], dim, slug)}
            >
              Export CSV
            </Button>
          ) : null}
        </div>
      }
    >
      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setRetryCount((count) => count + 1)}
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {!error && rows === null ? (
        <div className="flex flex-col gap-3" aria-busy>
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}
      {rows !== null && rows.length === 0 ? (
        <EmptyState
          title="No data in this range."
          description="Pick a wider time range or a range where reviews ran."
        />
      ) : null}
      {rows !== null && rows.length > 0 ? (
        <div className="flex flex-col gap-4">
          {/* A one-point line chart is a blank plot with a dot. Show the
              bars (which still carry the single value) and only draw the
              time series once there is a trend to draw. */}
          {series.length > 1 ? (
            <TimeSeriesChart label="runs" points={series} />
          ) : null}
          <BarSeriesChart label="runs by key (top 8)" entries={bars} />
          <span className="text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
            cost across range:{" "}
            {fmtUSD([...totalsByKey.values()].reduce((a, v) => a + v.cost, 0))}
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
  const slug = decodeUrlSegment(params.slug);
  const [dim, setDim] = useState<Dimension>("by-model");
  const [range, setRange] = useState(() => ({
    from: new Date(Date.now() - 30 * 86400_000).toISOString(),
    to: new Date().toISOString(),
  }));

  const setRangeStable = useCallback((next: { from: string; to: string }) => {
    setRange(next);
  }, []);

  return (
    <PageContainer gap="gap-4" maxWidth={1280}>
      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={dim}
          onValueChange={(v) => {
            if (v) setDim(v as Dimension);
          }}
          aria-label="Report dimension"
        >
          {DIMENSIONS.map(([d, label]) => (
            <ToggleGroupItem key={d} value={d}>
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="sm:ml-auto">
          <TimeRangePicker value={range} onChange={setRangeStable} />
        </div>
      </div>
      <DimensionCard slug={slug} dim={dim} range={range} />
    </PageContainer>
  );
}
