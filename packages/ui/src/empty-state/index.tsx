import type { ReactNode } from "react";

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
};

const tones: Record<NonNullable<EmptyStateProps["tone"]>, { title: string; description: string }> = {
  neutral: { title: "var(--boop-fg)", description: "var(--boop-fg-muted)" },
  error: { title: "var(--boop-blocking)", description: "var(--boop-fg-soft)" },
  success: { title: "var(--boop-accent-good)", description: "var(--boop-fg-soft)" },
};

export function EmptyState({
  title,
  description,
  action,
  image,
  tone = "neutral",
}: EmptyStateProps): ReactNode {
  const t = tones[tone];
  return (
    <div
      data-testid="boop-empty-state"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        padding: "var(--boop-spacing-2xl) var(--boop-spacing-lg)",
        textAlign: "center",
        minHeight: 220,
      }}
    >
      {image ? <div style={{ marginBottom: 4 }}>{image}</div> : null}
      <strong
        style={{
          color: t.title,
          fontSize: "var(--boop-font-size-md)",
          fontWeight: 560,
        }}
      >
        {title}
      </strong>
      {description ? (
        <p
          style={{
            color: t.description,
            fontSize: "var(--boop-font-size-sm)",
            maxWidth: 360,
            lineHeight: 1.5,
          }}
        >
          {description}
        </p>
      ) : null}
      {action ? <div style={{ marginTop: 8 }}>{action}</div> : null}
    </div>
  );
}
