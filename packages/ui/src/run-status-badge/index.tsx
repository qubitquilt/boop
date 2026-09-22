import type { components } from "@boop/api-client";

type RunStatus = components["schemas"]["RunStatus"];

export type RunStatusBadgeProps = {
  /** Spec enum is pending|running|succeeded|failed; "canceled" is supported permissively (BOOP-278 OQ-1). */
  status: RunStatus | "canceled";
};

// Defined once per BOOP-278 278b: fixed color + glyph pair per state.
const states: Record<
  RunStatusBadgeProps["status"],
  { fg: string; bg: string; glyph: string }
> = {
  pending: {
    fg: "var(--boop-status-pending-fg)",
    bg: "var(--boop-status-pending-bg)",
    glyph: "⏳",
  },
  running: {
    fg: "var(--boop-status-running-fg)",
    bg: "var(--boop-status-running-bg)",
    glyph: "●",
  },
  succeeded: {
    fg: "var(--boop-status-succeeded-fg)",
    bg: "var(--boop-status-succeeded-bg)",
    glyph: "✓",
  },
  failed: {
    fg: "var(--boop-status-failed-fg)",
    bg: "var(--boop-status-failed-bg)",
    glyph: "✕",
  },
  canceled: {
    fg: "var(--boop-status-canceled-fg)",
    bg: "var(--boop-status-canceled-bg)",
    glyph: "—",
  },
};

export function RunStatusBadge({ status }: RunStatusBadgeProps) {
  const s = states[status] ?? states.pending;
  return (
    <span
      data-testid={`run-status-${status}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "2px 8px",
        borderRadius: 999,
        fontSize: "var(--boop-font-size-sm)",
        color: s.fg,
        background: s.bg,
        fontWeight: 500,
      }}
    >
      <span
        aria-hidden
        style={
          status === "running"
            ? { animation: "boop-pulse 1.2s infinite" }
            : undefined
        }
      >
        {s.glyph}
      </span>
      {status}
    </span>
  );
}
