"use client";

import { useState, type ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The 29×17 pill switch. Mirrors the prototype's `<Toggle>`.
 * Used for the "Review draft PRs" / "Post positive feedback"
 * settings, repo enable/disable, and the 5 review-rule toggles.
 *
 * The shape is BoopPr's own — the shadcn `Switch` is a 44×24 track
 * with a different thumb, and the consoles are dense on purpose. The
 * shadcn component is in the registry for the surfaces that want it.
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
  className?: string;
};

export function Toggle({
  initial = false,
  on: controlledOn,
  onChange,
  disabled = false,
  "aria-label": label,
  className,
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
      className={cn(
        "w-[29px] shrink-0 cursor-pointer border-0 p-0.5 transition-colors",
        on ? "bg-primary" : "bg-muted",
        disabled && "cursor-default opacity-50",
        className,
      )}
      style={{ height: 17, borderRadius: "var(--boop-radius-pill)" }}
    >
      <span
        className={cn(
          "block h-[13px] w-[13px] rounded-full transition-[transform,background] duration-200",
          on ? "translate-x-[12px] bg-primary-foreground" : "translate-x-0 bg-muted-foreground",
        )}
      />
    </button>
  );
}
