import type { TenantRunTelemetry } from "@boop/api-client/src/tenant";

/**
 * BOOP-281c: the telemetry tab — aggregate token counts,
 * the prompt vs completion cost split, the cache-hit ratio,
 * and the per-skill rows.
 */

const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const block: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "1rem",
};
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "0.75rem" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ ...muted, fontSize: "0.75rem" }}>{label}</div>
      <div style={{ fontSize: "1.05rem", fontWeight: 600 }}>{value}</div>
    </div>
  );
}

export function TelemetryTab({ telemetry }: { telemetry: TenantRunTelemetry }) {
  const total = telemetry.total_tokens || telemetry.input_tokens + telemetry.output_tokens;
  const cacheRatio = total > 0 ? Math.min(telemetry.cache_read_tokens / total, 1) : 0;
  const promptShare = telemetry.cost_usd > 0 ? telemetry.cost_prompt_usd / telemetry.cost_usd : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 900 }}>
      {total === 0 ? (
        <p style={muted}>No telemetry yet — the run has not reported model usage (queued or running).</p>
      ) : (
        <div style={block}>
          <div style={grid}>
            <Stat label="Total tokens" value={total.toLocaleString()} />
            <Stat label="Input / output" value={`${telemetry.input_tokens.toLocaleString()} / ${telemetry.output_tokens.toLocaleString()}`} />
            <Stat label="Reasoning" value={telemetry.reasoning_tokens.toLocaleString()} />
            <Stat label="Cache-hit ratio" value={`${Math.round(cacheRatio * 100)}%`} />
            <Stat label="Cost" value={`$${telemetry.cost_usd.toFixed(4)}`} />
            <Stat
              label="Prompt vs completion"
              value={`$${telemetry.cost_prompt_usd.toFixed(4)} / $${telemetry.cost_completion_usd.toFixed(4)}`}
            />
            <Stat label="BYOK key" value={telemetry.is_byok ? "tenant key" : "platform key"} />
            <Stat label="Steps" value={String(telemetry.step_count)} />
          </div>
          {telemetry.cost_usd > 0 ? (
            <div style={{ marginTop: "0.75rem" }}>
              <div style={{ height: 8, background: "var(--boop-status-neutral-bg, #eee)", borderRadius: 4, overflow: "hidden" }}>
                <div style={{ width: `${Math.round(promptShare * 100)}%`, height: "100%", background: "var(--boop-color-fg, #111)", opacity: 0.7 }} />
              </div>
              <div style={{ ...muted, fontSize: "0.75rem", marginTop: "0.25rem" }}>
                {Math.round(promptShare * 100)}% of spend is prompt tokens
                {telemetry.cost_upstream_usd > 0 ? ` (upstream ${telemetry.cost_upstream_usd.toFixed(4)})` : ""}
              </div>
            </div>
          ) : null}
        </div>
      )}

      <div style={block}>
        <strong>Per skill</strong>
        <table style={{ ...table, marginTop: "0.5rem" }}>
          <thead>
            <tr>
              <th style={th}>Lens</th>
              <th style={th}>Model</th>
              <th style={th}>Tokens</th>
              <th style={th}>Cache reads</th>
              <th style={th}>Cost</th>
              <th style={th}>Steps</th>
            </tr>
          </thead>
          <tbody>
            {telemetry.lenses.map((l) => (
              <tr key={l.lens}>
                <td style={td}>{l.lens}</td>
                <td style={td}>{l.model}</td>
                <td style={td}>{l.total_tokens.toLocaleString()}</td>
                <td style={td}>{l.cache_read_tokens.toLocaleString()}</td>
                <td style={td}>${l.cost_usd.toFixed(4)}</td>
                <td style={td}>{l.step_count}</td>
              </tr>
            ))}
            {telemetry.lenses.length === 0 ? (
              <tr>
                <td style={td} colSpan={6}>
                  No per-skill telemetry recorded on this run.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
