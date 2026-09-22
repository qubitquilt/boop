"use client";

import { useState } from "react";
import { TimeRangePicker, type TimeRangeValue } from "@boop/ui";
import type { components } from "@boop/api-client";
import { useAdminApi } from "../../lib/admin-api-client";
import { useApiData, errorText } from "../../lib/use-api-data";
import { SeriesChart } from "../../lib/charts";

// BOOP-287b: the /metrics/series deep dive — the same
// series endpoint with a custom TimeRangePicker.

type TimeSeriesResponse = components["schemas"]["TimeSeriesResponse"];

function isoDaysAgo(days: number): string {
  const to = new Date();
  return new Date(to.getTime() - days * 86400_000).toISOString();
}

export function SeriesExplorer({ overlayErrors = false }: { overlayErrors?: boolean }) {
  const [range, setRange] = useState<TimeRangeValue>({ from: isoDaysAgo(7), to: new Date().toISOString() });
  const query = `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}&bucket=day`;
  const series = useApiData<TimeSeriesResponse>(`/api/admin/metrics/series?${query}`);
  return (
    <div>
      <TimeRangePicker value={range} onChange={setRange} />
      {series.error ? <p style={errorText}>{series.error}</p> : null}
      {series.data ? <SeriesChart points={series.data.points ?? []} overlayErrors={overlayErrors} /> : null}
      {series.data ? (
        <p style={{ color: "var(--boop-color-muted)" }}>
          {series.data.points?.length ?? 0} buckets · {series.data.bucket} · window{" "}
          {series.data.from?.slice(0, 10)} → {series.data.to?.slice(0, 10)}
        </p>
      ) : null}
    </div>
  );
}
