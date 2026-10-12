"use client";

import type { CSSProperties, MouseEvent, ReactNode } from "react";

/**
 * The BoopPr button. Mirrors the prototype's `.btn`:
 *  - `primary` — gradient purple, used once per region
 *  - `secondary` — quiet dark, the workhorse
 *  - `danger` — red border + fill, destructive
 *  - `ghost` — no chrome, just text + icon (for inline actions)
 *
 * Icons: pass any `ReactNode` and it'll be rendered before the label.
 *
 * `onClick` receives the DOM event, so a Button inside a form can
 * call `preventDefault()` / `stopPropagation()` — the common case
 * is a submit-adjacent button that must not submit. `aria-label`
 * and `title` pass through for icon-only / tooltip use.
 */
export type ButtonProps = {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm" | "md";
  icon?: ReactNode;
  children: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  fullWidth?: boolean;
  title?: string;
  "aria-label"?: string;
  /** Override the default `boop-button-<variant>` test id. */
  testId?: string;
};

const baseStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  borderRadius: "var(--boop-radius)",
  fontWeight: 500,
  cursor: "pointer",
  whiteSpace: "nowrap",
  fontFamily: "inherit",
};

const sizeStyle: Record<NonNullable<ButtonProps["size"]>, CSSProperties> = {
  sm: { height: 26, padding: "0 9px", fontSize: "var(--boop-font-size-2xs)" },
  md: { height: 30, padding: "0 11px", fontSize: "var(--boop-font-size-xs)" },
};

const variantStyle: Record<
  NonNullable<ButtonProps["variant"]>,
  CSSProperties
> = {
  primary: {
    background: "var(--boop-gradient-button)",
    border: "1px solid var(--boop-accent-strong)",
    color: "var(--boop-accent-ink)",
    boxShadow: "var(--boop-shadow-sm), inset 0 1px rgba(255,255,255,0.14)",
  },
  secondary: {
    background: "var(--boop-surface-3)",
    border: "1px solid var(--boop-border-strong)",
    color: "var(--boop-fg-soft)",
    boxShadow: "inset 0 1px rgba(255,255,255,0.03)",
  },
  danger: {
    background: "#2c1c1a",
    border: "1px solid #5a3530",
    color: "var(--boop-blocking)",
  },
  ghost: {
    background: "transparent",
    border: "1px solid transparent",
    color: "var(--boop-fg-soft)",
  },
};

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  children,
  onClick,
  disabled = false,
  type = "button",
  fullWidth = false,
  title,
  "aria-label": ariaLabel,
  testId,
}: ButtonProps): ReactNode {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId ?? `boop-button-${variant}`}
      title={title}
      aria-label={ariaLabel}
      style={{
        ...baseStyle,
        ...sizeStyle[size],
        ...variantStyle[variant],
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? "default" : "pointer",
        width: fullWidth ? "100%" : undefined,
        justifyContent: fullWidth ? "center" : undefined,
      }}
    >
      {icon}
      {children}
    </button>
  );
}
