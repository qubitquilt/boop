import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { buttonVariants } from "../components/ui/button";

/**
 * The quiet icon button. The most common control after the `Button` —
 * used in the detail panel header, the toolbar, the list-row trailing
 * slot, the table-row actions.
 */
export type IconButtonProps = {
  children: ReactNode;
  onClick?: () => void;
  "aria-label": string;
  disabled?: boolean;
  size?: "sm" | "md";
  active?: boolean;
  className?: string;
};

export function IconButton({
  children,
  onClick,
  "aria-label": label,
  disabled = false,
  size = "md",
  active = false,
  className,
}: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      data-testid="boop-icon-button"
      className={cn(
        buttonVariants({ variant: "ghost", size: size === "sm" ? "icon-xs" : "icon-sm" }),
        "rounded-md border border-input bg-muted text-muted-foreground",
        active && "bg-accent text-accent-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}
