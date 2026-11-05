import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { buttonVariants } from "../components/ui/button";

/**
 * The quiet icon button. The most common control after the `Button` —
 * used in the detail panel header, the toolbar, the list-row trailing
 * slot, the table-row actions.
 *
 * `active` is a toggle state, not decoration (BOOP-495): passing it
 * sets `aria-pressed`, so the pressed look and the announced state
 * cannot disagree. Leave it undefined for a plain action button; a
 * button that announces a toggle it does not have is the failure this
 * prop used to be.
 */
export type IconButtonProps = {
  children: ReactNode;
  onClick?: () => void;
  "aria-label": string;
  disabled?: boolean;
  size?: "sm" | "md";
  /** Toggle state. Undefined means "not a toggle". */
  active?: boolean;
  className?: string;
};

export function IconButton({
  children,
  onClick,
  "aria-label": label,
  disabled = false,
  size = "md",
  active,
  className,
}: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active === undefined ? undefined : active}
      onClick={onClick}
      disabled={disabled}
      data-testid="boop-icon-button"
      className={cn(
        buttonVariants({ variant: "ghost", size: size === "sm" ? "icon-xs" : "icon-sm" }),
        "rounded-md border border-input bg-muted text-muted-foreground",
        active === true && "border-accent-foreground/30 bg-accent text-accent-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}
