import type { components } from "@boop/api-client";

// The OpenAPI schema is named TrackedPRReviewStatus in the api-client
// (the badge is the consumer of that status). The spec values are
//   "none" | "in_flight" | "reviewed" | "skipped" | "failed"
// — we map them to friendlier display labels below.
type PrStatus = components["schemas"]["TrackedPRReviewStatus"];

export type PrStatusBadgeProps = {
  status: PrStatus;
};

// BOOP-278 278b: fixed color + glyph pair per state. The marketing copy
// in PrStatusBadge stays short — it sits inside a row, not a hero.
const states: Record<
  PrStatus,
  { fg: string; bg: string; border: string; glyph: string; label: string }
> = {
  none: {
    fg: "var(--boop-fg-muted)",
    bg: "transparent",
    border: "var(--boop-border)",
    glyph: "○",
    label: "Not reviewed",
  },
  in_flight: {
    fg: "var(--boop-status-running-fg)",
    bg: "var(--boop-status-running-bg)",
    border: "transparent",
    glyph: "●",
    label: "In flight",
  },
  reviewed: {
    fg: "var(--boop-status-succeeded-fg)",
    bg: "var(--boop-status-succeeded-bg)",
    border: "transparent",
    glyph: "✓",
    label: "Reviewed",
  },
  skipped: {
    fg: "var(--boop-fg-faint)",
    bg: "transparent",
    border: "var(--boop-border)",
    glyph: "—",
    label: "Skipped",
  },
  failed: {
    fg: "var(--boop-status-failed-fg)",
    bg: "var(--boop-status-failed-bg)",
    border: "transparent",
    glyph: "✕",
    label: "Failed",
  },
};

export function PrStatusBadge({ status }: PrStatusBadgeProps) {
  const s = states[status] ?? states.none;
  return (
    <span
      data-testid={`pr-status-${status.replace(/_/g, "-")}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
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
          status === "in_flight"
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
