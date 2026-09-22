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
  borderRadius: 999,
  border: "1px solid var(--boop-color-border)",
  cursor: "pointer",
  background: "var(--boop-color-bg)",
  fontSize: "var(--boop-font-size-sm)",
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
          style={{
            ...chip,
            ...(activeLabel === p.label
              ? {
                  background: "var(--boop-color-accent)",
                  color: "#fff",
                  borderColor: "var(--boop-color-accent)",
                }
              : {}),
          }}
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
        style={{
          ...chip,
          ...(custom
            ? {
                background: "var(--boop-color-accent)",
                color: "#fff",
                borderColor: "var(--boop-color-accent)",
              }
            : {}),
        }}
        onClick={() => setActiveLabel("custom")}
      >
        Custom
      </button>
      {custom ? (
        <span style={{ display: "inline-flex", gap: 6 }}>
          <input
            type="datetime-local"
            value={value.from.slice(0, 16)}
            onChange={(e) => {
              const from = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.from;
              onChange({ from, to: value.to });
            }}
          />
          <input
            type="datetime-local"
            value={value.to.slice(0, 16)}
            onChange={(e) => {
              const to = e.target.value
                ? new Date(e.target.value).toISOString()
                : value.to;
              onChange({ from: value.from, to });
            }}
          />
        </span>
      ) : null}
    </div>
  );
}
