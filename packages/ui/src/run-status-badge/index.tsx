import type { components } from "@boop/api-client";

type RunStatus = components["schemas"]["RunStatus"];

export type RunStatusBadgeProps = {
  /** Spec enum is pending|running|succeeded|failed; "canceled" is supported permissively (BOOP-278 OQ-1). */
  status: RunStatus | "canceled";
};

// BOOP-278 278b: fixed color + glyph pair per state. Dot-first to match
// the prototype's status-dot pattern; the word trails it. The running
// state pulses the dot.
const states: Record<
  RunStatusBadgeProps["status"],
  { fg: string; bg: string; border: string; glyph: string; label: string }
> = {
  pending: {
    fg: "var(--boop-status-pending-fg)",
    bg: "transparent",
    border: "var(--boop-border)",
    glyph: "○",
    label: "Pending",
  },
  running: {
    fg: "var(--boop-status-running-fg)",
    bg: "transparent",
    border: "var(--boop-info)",
    glyph: "●",
    label: "Running",
  },
  succeeded: {
    fg: "var(--boop-status-succeeded-fg)",
    bg: "transparent",
    border: "var(--boop-optional-border)",
    glyph: "✓",
    // BOOP-381: "succeeded" reads as a warning to a tenant —
    // something might have failed. "Completed" does not. Display
    // label only: the wire enum stays `succeeded` (types.gen and
    // the retrospective queries read the stored value).
    label: "Completed",
  },
  failed: {
    fg: "var(--boop-status-failed-fg)",
    bg: "transparent",
    border: "var(--boop-blocking-border)",
    glyph: "✕",
    label: "Failed",
  },
  canceled: {
    fg: "var(--boop-status-canceled-fg)",
    bg: "transparent",
    border: "var(--boop-status-canceled-bg)",
    glyph: "—",
    label: "Canceled",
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
        padding: "1px 7px",
        borderRadius: "var(--boop-radius-sm)",
        border: `1px solid ${s.border}`,
        fontSize: "var(--boop-font-size-xs)",
        fontWeight: 550,
        color: s.fg,
        background: s.bg,
        whiteSpace: "nowrap",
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
      {s.label}
    </span>
  );
}
