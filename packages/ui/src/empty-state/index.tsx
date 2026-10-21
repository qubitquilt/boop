import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * Empty / error / loading / not-authorized state. Single
 * column, one sentence, one action button, optional mascot
 * image at the top. Mirrors the "honest states" rule in the
 * styleguide.
 */
export type EmptyStateProps = {
  title: string;
  description?: string;
  /** Optional action button. */
  action?: ReactNode;
  /** Optional decorative image (mascot, illustration). */
  image?: ReactNode;
  tone?: "neutral" | "error" | "success";
  /**
   * Horizontal alignment. Defaults to "start" — the apps and the
   * site both favor the left edge, and a centered empty state reads
   * as a splash screen. Pass "center" for a standalone card that
   * genuinely wants it (auth screens).
   */
  align?: "start" | "center";
};

const tones: Record<
  NonNullable<EmptyStateProps["tone"]>,
  { title: string; description: string }
> = {
  neutral: { title: "text-foreground", description: "text-muted-foreground" },
  error: { title: "text-tier-blocking", description: "text-text-soft" },
  success: { title: "text-tier-optional", description: "text-text-soft" },
};

export function EmptyState({
  title,
  description,
  action,
  image,
  tone = "neutral",
  align = "start",
}: EmptyStateProps): ReactNode {
  const t = tones[tone];
  return (
    <div
      data-testid="boop-empty-state"
      className={cn(
        "flex min-h-55 flex-col justify-start gap-1.5 py-8",
        // Left-aligned by default: the apps favor the left edge, and
        // a centered empty state reads as a splash screen. Pass
        // align="center" for a card that genuinely wants it.
        align === "center" ? "items-center text-center" : "items-start text-left",
      )}
      style={{ padding: "var(--boop-spacing-2xl) var(--boop-spacing-lg)" }}
    >
      {image ? <div className="mb-1">{image}</div> : null}
      <strong
        className={cn(
          "text-[length:var(--boop-font-size-md)] font-semibold",
          t.title,
        )}
      >
        {title}
      </strong>
      {description ? (
        <p
          className={cn(
            "max-w-[360px] text-[length:var(--boop-font-size-sm)] leading-relaxed",
            t.description,
          )}
        >
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
