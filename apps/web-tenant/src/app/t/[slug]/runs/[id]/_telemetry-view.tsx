"use client"; // exists because DataTable is a client component (RSC cannot pass render/value/rowKey functions)

import {
  DataTable,
  KpiCard,
  SpendingBar,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantRunTelemetry } from "@boop/api-client/tenant";

/**
 * BOOP-38: the telemetry view: the telemetry tab's client render
 * half. Aggregate token counts, the prompt vs completion cost
 * split, the cache-hit ratio, and the per-skill rows. The tab's
 * server half (`telemetry-tab.tsx`) fetches the telemetry block.
 */

const kpiGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

export function TelemetryView({
  telemetry,
}: {
  telemetry: TenantRunTelemetry;
}) {
  const total =
    telemetry.total_tokens || telemetry.input_tokens + telemetry.output_tokens;
  const cacheRatio = total > 0 ? Math.min(telemetry.cache_read_tokens / total, 1) : 0;
  const promptShare =
    telemetry.cost_usd > 0 ? telemetry.cost_prompt_usd / telemetry.cost_usd : 0;
  let cacheAccent: "good" | "warn" | "default" = "default";
  if (cacheRatio >= 0.5) cacheAccent = "good";
  else if (cacheRatio >= 0.2) cacheAccent = "warn";

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      {total === 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="No telemetry yet"
              subtitle="The run has not reported model usage"
            />
          }
        >
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-sm)",
              margin: 0,
            }}
          >
            The run is queued or running.
          </p>
        </Surface>
      ) : (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Run totals"
              subtitle="Aggregate model usage"
            />
          }
        >
          {/* BOOP-131: the run-totals layout. Nine cards in one
              auto-fit grid crammed two-value stats ("in / out",
              "prompt / completion") into card-sized boxes; the
              headline numbers get the cards and the compound
              values read as plain stat lines beneath. */}
          <div style={kpiGrid}>
            <KpiCard
              label="Total tokens"
              value={total.toLocaleString()}
            />
            <KpiCard
              label="Cost"
              value={`$${telemetry.cost_usd.toFixed(4)}`}
            />
            <KpiCard
              label="Cache-hit ratio"
              value={`${Math.round(cacheRatio * 100)}%`}
              accent={cacheAccent}
            />
            <KpiCard label="Steps" value={String(telemetry.step_count)} />
          </div>
          <div
            style={{
              display: "flex",
              gap: "var(--boop-spacing-lg)",
              flexWrap: "wrap",
              marginTop: "var(--boop-spacing-md)",
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-2xs)",
            }}
          >
            <span>
              Input / output:{" "}
              <span style={{ color: "var(--boop-fg)" }}>
                {telemetry.input_tokens.toLocaleString()} /{" "}
                {telemetry.output_tokens.toLocaleString()}
              </span>
            </span>
            <span>
              Reasoning:{" "}
              <span style={{ color: "var(--boop-fg)" }}>
                {telemetry.reasoning_tokens.toLocaleString()}
              </span>
            </span>
            <span>
              Prompt vs completion:{" "}
              <span style={{ color: "var(--boop-fg)" }}>
                ${telemetry.cost_prompt_usd.toFixed(4)} / $
                {telemetry.cost_completion_usd.toFixed(4)}
              </span>
            </span>
            <span>
              Key:{" "}
              <span style={{ color: "var(--boop-fg)" }}>
                {telemetry.is_byok ? "tenant" : "platform"}
              </span>
            </span>
          </div>
          {telemetry.cost_usd > 0 ? (
            <div style={{ marginTop: "var(--boop-spacing-md)" }}>
              <SpendingBar
                value={promptShare}
                color="var(--boop-accent)"
                height={6}
              />
              <div
                style={{
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-2xs)",
                  marginTop: 4,
                }}
              >
                {Math.round(promptShare * 100)}% of spend is prompt tokens
                {telemetry.cost_upstream_usd > 0
                  ? ` (upstream ${telemetry.cost_upstream_usd.toFixed(4)})`
                  : ""}
              </div>
            </div>
          ) : null}
        </Surface>
      )}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Per skill"
            subtitle="Per-lens model usage"
          />
        }
      >
        <DataTable<typeof telemetry.lenses[number]>
          columns={[
            { key: "lens", header: "Lens" },
            {
              key: "model",
              header: "Model",
              render: (l) => (
                <code
                  style={{
                    fontFamily:
                      "var(--boop-font-mono, ui-monospace, monospace)",
                    fontSize: "var(--boop-font-size-2xs)",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {l.model}
                </code>
              ),
            },
            {
              key: "total_tokens",
              header: "Tokens",
              align: "right",
              value: (l) => l.total_tokens.toLocaleString(),
            },
            {
              key: "cache_read_tokens",
              header: "Cache reads",
              align: "right",
              value: (l) => l.cache_read_tokens.toLocaleString(),
            },
            {
              key: "cost_usd",
              header: "Cost",
              align: "right",
              value: (l) => `$${l.cost_usd.toFixed(4)}`,
            },
            {
              key: "step_count",
              header: "Steps",
              align: "right",
              value: (l) => String(l.step_count),
            },
          ]}
          rows={telemetry.lenses}
          rowKey={(l) => l.lens}
          emptyLabel="No per-skill telemetry recorded on this run."
          csvFilename="telemetry.csv"
        />
      </Surface>
    </div>
  );
}
