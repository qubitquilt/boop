import type { ReactNode } from "react";

/**
 * The bottom-right toast. 310×62, dark surface, accent-tinted
 * icon, "Dismiss" link on the right. Used after a save, an
 * action confirmation, an invite.
 */
export type ToastProps = {
  title: string;
  description?: string;
  onDismiss(): void;
  icon?: ReactNode;
  tone?: "success" | "info" | "error";
};

const tones: Record<NonNullable<ToastProps["tone"]>, { bg: string; fg: string }> = {
  success: { bg: "var(--boop-optional-bg)", fg: "var(--boop-optional)" },
  info: { bg: "var(--boop-status-running-bg)", fg: "var(--boop-info)" },
  error: { bg: "var(--boop-blocking-bg)", fg: "var(--boop-blocking)" },
};

export function Toast({
  title,
  description,
  onDismiss,
  icon,
  tone = "success",
}: ToastProps): ReactNode {
  const t = tones[tone];
  return (
    <div
      role="status"
      data-testid="boop-toast"
      style={{
        position: "fixed",
        bottom: 20,
        right: 22,
        zIndex: 30,
        width: 310,
        minHeight: 62,
        border: "1px solid var(--boop-border)",
        background: "var(--boop-surface-3)",
        borderRadius: "var(--boop-radius-md)",
        boxShadow: "var(--boop-shadow-toast)",
        padding: 11,
        display: "flex",
        alignItems: "center",
        gap: 10,
      }}
    >
      <span
        style={{
          width: 30,
          height: 30,
          display: "grid",
          placeItems: "center",
          borderRadius: "var(--boop-radius)",
          background: t.bg,
          color: t.fg,
          flexShrink: 0,
        }}
      >
        {icon}
      </span>
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          minWidth: 0,
        }}
      >
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 550,
          }}
        >
          {title}
        </strong>
        {description ? (
          <span
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-2xs)",
              marginTop: 3,
            }}
          >
            {description}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        style={{
          border: 0,
          background: "transparent",
          color: "var(--boop-accent)",
          fontSize: "var(--boop-font-size-2xs)",
          cursor: "pointer",
          padding: 4,
          fontFamily: "inherit",
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
