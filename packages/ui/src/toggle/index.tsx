"use client";

import { useState, type ReactNode } from "react";

/**
 * The 29×17 pill switch. Mirrors the prototype's `<Toggle>`.
 * Used for the "Review draft PRs" / "Post positive feedback"
 * settings, repo enable/disable, and the 5 review-rule toggles.
 */
export type ToggleProps = {
  initial?: boolean;
  onChange?(on: boolean): void;
  disabled?: boolean;
  "aria-label"?: string;
};

export function Toggle({
  initial = false,
  onChange,
  disabled = false,
  "aria-label": label,
}: ToggleProps): ReactNode {
  const [on, setOn] = useState(initial);

  const handle = () => {
    if (disabled) return;
    const next = !on;
    setOn(next);
    onChange?.(next);
  };

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label ?? (on ? "Disable" : "Enable")}
      onClick={handle}
      data-testid={`boop-toggle-${on ? "on" : "off"}`}
      style={{
        width: 29,
        height: 17,
        padding: 2,
        border: 0,
        borderRadius: "var(--boop-radius-pill)",
        background: on ? "var(--boop-accent)" : "var(--boop-surface-3)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
        transition: "background 0.18s ease",
      }}
    >
      <span
        style={{
          display: "block",
          width: 13,
          height: 13,
          borderRadius: "50%",
          background: on ? "var(--boop-accent-ink)" : "var(--boop-fg-muted)",
          transform: on ? "translateX(12px)" : "translateX(0)",
          transition: "transform 0.18s ease, background 0.18s ease",
        }}
      />
    </button>
  );
}
