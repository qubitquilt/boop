import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The bottom-right toast. 310×62, a raised surface, accent-tinted
 * icon, "Dismiss" link on the right. Used after a save, an
 * action confirmation, an invite.
 *
 * The component is BoopPr's own — the shadcn set uses `sonner`, which
 * is in the registry for the surfaces that want a toast stack. This
 * one is a single surface the caller renders and dismisses.
 */
export type ToastProps = {
  title: string;
  description?: string;
  onDismiss(): void;
  icon?: ReactNode;
  tone?: "success" | "info" | "error";
};

const tones: Record<NonNullable<ToastProps["tone"]>, string> = {
  success: "bg-tier-optional-bg text-tier-optional",
  info: "bg-status-running-bg text-tier-info",
  error: "bg-tier-blocking-bg text-tier-blocking",
};

export function Toast({
  title,
  description,
  onDismiss,
  icon,
  tone = "success",
}: ToastProps): ReactNode {
  return (
    <div
      role="status"
      data-testid="boop-toast"
      className="fixed bottom-5 right-5 z-30 flex w-[310px] items-center gap-2.5 rounded-lg border border-border bg-popover p-2.5 shadow-[var(--boop-shadow-toast)]"
      style={{ minHeight: 62 }}
    >
      <span
        className={cn(
          "grid h-[30px] w-[30px] shrink-0 place-items-center rounded-md",
          tones[tone],
        )}
      >
        {icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <strong className="text-[length:var(--boop-font-size-sm)] font-semibold text-foreground">
          {title}
        </strong>
        {description ? (
          <span className="mt-0.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
            {description}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="cursor-pointer border-0 bg-transparent p-1 text-[length:var(--boop-font-size-2xs)] text-primary hover:underline"
      >
        Dismiss
      </button>
    </div>
  );
}
