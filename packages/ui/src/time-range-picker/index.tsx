"use client";

import { useState, type CSSProperties } from "react";

export type TimeRangeValue = { from: string; to: string };

export type TimeRangePickerProps = {
  value: TimeRangeValue;
  onChange(range: TimeRangeValue): void;
  /** Preset windows rendered as buttons; defaults to the ticket contract. */
  presets?: { label: string; days: number }[];
};

const defaultPresets: { label: string; days: number }[] = [
  { label: "Today", days: 0 },
  { label: "7d", days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
];

function isoDaysAgo(days: number): string {
  const to = new Date();
  const from = new Date(to.getTime() - days * 86400_000);
  return from.toISOString();
}

const chip: CSSProperties = {
  padding: "4px 10px",
  borderRadius: "var(--boop-radius-sm)",
  // Longhand border properties: chipActive overrides borderColor, and
  // mixing the `border` shorthand with `borderColor` on rerender makes
  // React warn (and can leave a stale color).
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--boop-border)",
  cursor: "pointer",
  background: "var(--boop-surface)",
  color: "var(--boop-fg-muted)",
  fontSize: "var(--boop-font-size-xs)",
  fontWeight: 500,
};

const chipActive: CSSProperties = {
  ...chip,
  background: "var(--boop-accent-soft)",
  color: "var(--boop-accent-on-soft)",
  borderColor: "var(--boop-accent)",
};

/** Preset range buttons + custom mode with two datetime-local inputs. Emits ISO strings (278f). */
export function TimeRangePicker({
  value,
  onChange,
  presets = defaultPresets,
}: TimeRangePickerProps) {
  // Track which preset the user selected by label — recomputing
  // isoDaysAgo(p.days) per render drifts against a frozen value.from
  // (millisecond drift), so strict timestamp equality never sticks.
  const [activeLabel, setActiveLabel] = useState<string>("custom");
  const custom = activeLabel === "custom";

  return (
    <div
      style={{
        display: "inline-flex",
        gap: "var(--boop-spacing-sm)",
        alignItems: "center",
      }}
      data-testid="time-range-picker"
    >
      {presets.map((p) => (
        <button
          key={p.label}
          type="button"
          aria-pressed={activeLabel === p.label}
          style={activeLabel === p.label ? chipActive : chip}
          onClick={() => {
            setActiveLabel(p.label);
            onChange({
              from: isoDaysAgo(p.days),
              to: new Date().toISOString(),
            });
          }}
        >
          {p.label}
        </button>
      ))}
      <button
        type="button"
        aria-pressed={custom}
        style={custom ? chipActive : chip}
        onClick={() => setActiveLabel("custom")}
      >
        Custom
      </button>
      {custom ? (
        <span style={{ display: "inline-flex", gap: 6 }}>
          <input
            type="datetime-local"
            aria-label="From date and time"
            value={value.from.slice(0, 16)}
            onChange={(e) => {
              const from = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.from;
              onChange({ from, to: value.to });
            }}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "3px 7px",
              fontSize: "var(--boop-font-size-xs)",
            }}
          />
          <input
            type="datetime-local"
            aria-label="To date and time"
            value={value.to.slice(0, 16)}
            onChange={(e) => {
              const to = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.to;
              onChange({ from: value.from, to });
            }}
            style={{
              background: "var(--boop-surface-3)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-sm)",
              color: "var(--boop-fg)",
              padding: "3px 7px",
              fontSize: "var(--boop-font-size-xs)",
            }}
          />
        </span>
      ) : null}
    </div>
  );
}
