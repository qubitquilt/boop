"use client";

import { useState, type ReactNode } from "react";

/**
 * The 29×17 pill switch. Mirrors the prototype's `<Toggle>`.
 * Used for the "Review draft PRs" / "Post positive feedback"
 * settings, repo enable/disable, and the 5 review-rule toggles.
 *
 * Two modes:
 *  - uncontrolled — pass `initial` (and optionally `onChange`);
 *    the component owns the state. Existing callers are unaffected.
 *  - controlled — pass `on`; the component renders the prop and
 *    every flip calls `onChange(next)` without mutating local
 *    state. Use this when the switch reflects server state that
 *    an async save can reject or revert (the tenant settings
 *    pages' pattern): the caller owns the truth, the switch just
 *    renders it.
 */
export type ToggleProps = {
  /** Uncontrolled initial state. Ignored when `on` is provided. */
  initial?: boolean;
  /** Controlled state. When defined the component renders this. */
  on?: boolean;
  onChange?(on: boolean): void;
  disabled?: boolean;
  "aria-label"?: string;
};

export function Toggle({
  initial = false,
  on: controlledOn,
  onChange,
  disabled = false,
  "aria-label": label,
}: ToggleProps): ReactNode {
  const [internalOn, setInternalOn] = useState(initial);
  const isControlled = controlledOn !== undefined;
  const on = isControlled ? controlledOn : internalOn;

  const handle = () => {
    if (disabled) return;
    const next = !on;
    if (!isControlled) setInternalOn(next);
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
