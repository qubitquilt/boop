"use client";

import { useState } from "react";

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

// The chip is a toggle button: selected is the accent surface, and the
// hover, pressed and focus states are the shared control treatment
// (BOOP-495). The classes replaced an inline style object, because an
// inline `background` beats `hover:` and the hover state never painted.
const chip =
  "cursor-pointer rounded-sm border border-input bg-card px-2.5 py-1 text-[length:var(--boop-font-size-xs)] font-medium " +
  "text-muted-foreground transition-colors " +
  "hover:bg-accent hover:text-accent-foreground active:bg-accent/70 " +
  "focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none";

const chipActive =
  "cursor-pointer rounded-sm border border-primary bg-accent px-2.5 py-1 text-[length:var(--boop-font-size-xs)] font-medium " +
  "text-accent-foreground transition-colors " +
  "hover:bg-accent/80 active:bg-accent/70 " +
  "focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none";

const dateField =
  "rounded-sm border border-input bg-muted px-2 py-0.5 text-[length:var(--boop-font-size-xs)] text-foreground " +
  "focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none";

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
        maxWidth: "100%",
        gap: "var(--boop-spacing-sm)",
        alignItems: "center",
        // Four chips plus two datetime fields are wider than a phone.
        // Without wrap the picker pushes the page sideways (BOOP-495,
        // found by verify_responsive at 669px).
        flexWrap: "wrap",
      }}
      data-testid="time-range-picker"
    >
      {presets.map((p) => (
        <button
          key={p.label}
          type="button"
          aria-pressed={activeLabel === p.label}
          data-boop-touch=""
          className={activeLabel === p.label ? chipActive : chip}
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
        data-boop-touch=""
        className={custom ? chipActive : chip}
        onClick={() => setActiveLabel("custom")}
      >
        Custom
      </button>
      {custom ? (
        <span
          style={{
            display: "inline-flex",
            gap: 6,
            flexWrap: "wrap",
            maxWidth: "100%",
            minWidth: 0,
          }}
        >
          <input
            type="datetime-local"
            aria-label="From date and time"
            value={value.from.slice(0, 16)}
            style={{ maxWidth: "100%", minWidth: 0 }}
            onChange={(e) => {
              const from = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.from;
              onChange({ from, to: value.to });
            }}
            className={dateField}
          />
          <input
            type="datetime-local"
            aria-label="To date and time"
            value={value.to.slice(0, 16)}
            style={{ maxWidth: "100%", minWidth: 0 }}
            onChange={(e) => {
              const to = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.to;
              onChange({ from: value.from, to });
            }}
            className={dateField}
          />
        </span>
      ) : null}
    </div>
  );
}
