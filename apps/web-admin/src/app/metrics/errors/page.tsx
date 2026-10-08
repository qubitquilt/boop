"use client";

import { Surface, SurfaceHeaderTitle, TimeRangePicker } from "@boop/ui";
import { useState } from "react";

// BOOP-287b: the /metrics/errors deep dive. Same chart as
// the series page with the errors field sliced.

export default function ErrorsPage() {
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
            title="Errors"
            subtitle="Error overlay over the runs series"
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
          Error overlay wires up in BOOP-287b D5. The picker is wired
          up; the chart + data fetch follow.
        </p>
      </Surface>
    </div>
  );
}
