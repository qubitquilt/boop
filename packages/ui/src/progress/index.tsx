import type { ReactNode } from "react";
import { cn } from "../lib/utils";

/**
 * Accessible horizontal progress bar (0–100) using semantic design tokens.
 */
export type ProgressProps = {
  value: number;
  label?: string;
  tone?: "primary" | "success" | "warning" | "destructive";
  className?: string;
};

const BAR_CLASS: Record<NonNullable<ProgressProps["tone"]>, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-tier-followup",
  destructive: "bg-destructive",
};

export function Progress({
  value,
  label = "Progress",
  tone = "primary",
  className,
}: ProgressProps): ReactNode {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      className={cn("h-2 w-full overflow-hidden rounded-sm bg-muted", className)}
    >
      <div
        className={cn("h-full transition-[width] duration-200", BAR_CLASS[tone])}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
