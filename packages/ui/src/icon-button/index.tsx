import type { CSSProperties, ReactNode } from "react";

/**
 * The 28×28 quiet icon button. The most common control after
 * the `Button` — used in the detail panel header, the toolbar,
 * the list-row trailing slot, the table-row actions.
 */
export type IconButtonProps = {
  children: ReactNode;
  onClick?: () => void;
  "aria-label": string;
  disabled?: boolean;
  size?: "sm" | "md";
  active?: boolean;
};

const sizeMap: Record<NonNullable<IconButtonProps["size"]>, number> = {
  sm: 25,
  md: 28,
};

const baseStyle = (size: number): CSSProperties => ({
  width: size,
  height: size,
  border: "1px solid var(--boop-border-strong)",
  background: "var(--boop-surface-3)",
  borderRadius: "var(--boop-radius)",
  display: "grid",
  placeItems: "center",
  color: "var(--boop-fg-muted)",
  cursor: "pointer",
  padding: 0,
  fontFamily: "inherit",
});

export function IconButton({
  children,
  onClick,
  "aria-label": label,
  disabled = false,
  size = "md",
  active = false,
}: IconButtonProps): ReactNode {
  const s = sizeMap[size];
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      data-testid="boop-icon-button"
      style={{
        ...baseStyle(s),
        color: active ? "var(--boop-fg)" : "var(--boop-fg-muted)",
        background: active ? "var(--boop-surface-2)" : "var(--boop-surface-3)",
        borderColor: active ? "var(--boop-border-strong)" : "var(--boop-border-strong)",
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? "default" : "pointer",
      }}
    >
      {children}
    </button>
  );
}
