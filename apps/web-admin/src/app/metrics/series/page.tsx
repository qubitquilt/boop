"use client";

import { Surface, SurfaceHeaderTitle, TimeRangePicker } from "@boop/ui";
import { useState } from "react";

// BOOP-287b: the /metrics/series deep dive. The
// TimeRangePicker + SeriesChart combo. Client component
// because the picker is interactive.

export default function SeriesPage() {
  const [range, setRange] = useState(() => ({
    from: new Date(Date.now() - 30 * 86400_000).toISOString(),
    to: new Date().toISOString(),
  }));
  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 1280,
        margin: "0 auto",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Series"
            subtitle="Time-series runs and errors"
          />
        }
        actions={
          <TimeRangePicker value={range} onChange={setRange} />
        }
      >
        <p
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          Time-series chart lands in BOOP-287b D2. The picker is wired
          up; the chart + data fetch follow.
        </p>
      </Surface>
    </div>
  );
}
