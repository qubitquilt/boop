import type { CSSProperties, ReactNode } from "react";

/**
 * The standard card. 1px border, 8px radius, --boop-surface fill.
 * Optional `header` slot for a card header (matches the prototype's
 * `.surface-header`: 64px tall, padded, 1px border-bottom).
 *
 * `actions` renders on the header row. Passing `actions` without
 * `header` renders a slim right-aligned actions bar above the body
 * — the controls are never silently dropped.
 */
export type SurfaceProps = {
  children: ReactNode;
  /** Header content rendered in a 64px-tall bar with a 1px divider. */
  header?: ReactNode;
  /** Right-side actions. Renders on the header row, or in a slim bar above the body when no header is set. */
  actions?: ReactNode;
  /** Pad the body. Default: 16px. */
  padding?: number | string;
  /** Override the wrapper style. */
  style?: CSSProperties;
};

export function Surface({
  children,
  header,
  actions,
  padding = "var(--boop-spacing-lg)",
  style,
}: SurfaceProps): ReactNode {
  return (
    <div
      data-testid="boop-surface"
      style={{
        border: "1px solid var(--boop-border)",
        borderRadius: "var(--boop-radius-md)",
        background: "var(--boop-surface)",
        overflow: "hidden",
        ...style,
      }}
    >
      {header ? (
        <div
          style={{
            minHeight: 64,
            padding: "0 var(--boop-spacing-lg)",
            borderBottom: "1px solid var(--boop-border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--boop-spacing-md)",
          }}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              minWidth: 0,
            }}
          >
            {header}
          </div>
          {actions ? (
            <div style={{ display: "flex", gap: 6 }}>{actions}</div>
          ) : null}
        </div>
      ) : actions ? (
        <div
          style={{
            padding: "var(--boop-spacing-md) var(--boop-spacing-lg) 0",
            display: "flex",
            justifyContent: "flex-end",
            gap: 6,
          }}
        >
          {actions}
        </div>
      ) : null}
      <div style={{ padding, minWidth: 0 }}>{children}</div>
    </div>
  );
}

/**
 * The two-line header used inside a <Surface header={…}>. The
 * strong is the title; the trailing span is the secondary line.
 * `tone="danger"` tints the title for destructive surfaces.
 */
export function SurfaceHeaderTitle({
  title,
  subtitle,
  tone = "default",
}: {
  title: string;
  subtitle?: string;
  tone?: "default" | "danger";
}): ReactNode {
  return (
    <>
      <strong
        style={{
          color:
            tone === "danger" ? "var(--boop-blocking)" : "var(--boop-fg)",
          fontSize: "var(--boop-font-size-md)",
          fontWeight: 550,
        }}
      >
        {title}
      </strong>
      {subtitle ? (
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-xs)",
          }}
        >
          {subtitle}
        </span>
      ) : null}
    </>
  );
}
