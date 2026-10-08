import type { ReactNode } from "react";

/**
 * The finding card. A "B1 / F1 / O1" tier pill on the left, the
 * finding's title + tier word + body + file ref in the middle, a
 * chevron on the right. Used on the run-detail Overview + Findings
 * tabs.
 */
export type FindingRowProps = {
  id: string;
  tier: "blocking" | "followup" | "optional";
  title: string;
  detail?: string;
  file?: string;
  onClick?: () => void;
};

const tierPalette: Record<
  FindingRowProps["tier"],
  { bg: string; fg: string; border: string; label: string }
> = {
  blocking: {
    bg: "var(--boop-blocking-bg)",
    fg: "var(--boop-blocking)",
    border: "var(--boop-blocking-border)",
    label: "Blocking",
  },
  followup: {
    bg: "var(--boop-followup-bg)",
    fg: "var(--boop-followup)",
    border: "var(--boop-followup-border)",
    label: "Follow-up",
  },
  optional: {
    bg: "var(--boop-optional-bg)",
    fg: "var(--boop-optional)",
    border: "var(--boop-optional-border)",
    label: "Optional",
  },
};

function Chevron(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
      <path
        d="m9 18 6-6-6-6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function FindingRow({
  id,
  tier,
  title,
  detail,
  file,
  onClick,
}: FindingRowProps): ReactNode {
  const t = tierPalette[tier];
  const interactive = Boolean(onClick);
  return (
    <div
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
      style={{
        minHeight: interactive ? 105 : 83,
        padding: 13,
        display: "grid",
        gridTemplateColumns: "26px minmax(0, 1fr) 14px",
        gap: 10,
        alignItems: "start",
        background: "var(--boop-surface)",
        borderBottom: "1px solid var(--boop-border)",
        cursor: interactive ? "pointer" : "default",
      }}
      data-testid={`boop-finding-${id}`}
    >
      <span
        style={{
          width: 24,
          height: 20,
          display: "grid",
          placeItems: "center",
          borderRadius: "var(--boop-radius-sm)",
          fontSize: "var(--boop-font-size-2xs)",
          fontWeight: 650,
          background: t.bg,
          color: t.fg,
          border: `1px solid ${t.border}`,
        }}
      >
        {id}
      </span>
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
          }}
        >
          <strong
            style={{
              color: "var(--boop-fg)",
              fontSize: "var(--boop-font-size-sm)",
              fontWeight: 540,
            }}
          >
            {title}
          </strong>
          <span
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-2xs)",
            }}
          >
            {t.label}
          </span>
        </div>
        {detail ? (
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-xs)",
              lineHeight: 1.5,
              marginTop: 5,
              maxWidth: 670,
            }}
          >
            {detail}
          </p>
        ) : null}
        {file ? (
          <code
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              marginTop: 7,
              color: "var(--boop-fg-muted)",
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
              fontSize: "var(--boop-font-size-2xs)",
            }}
          >
            {file}
          </code>
        ) : null}
      </div>
      {interactive ? (
        <span
          aria-hidden
          style={{
            color: "var(--boop-fg-disabled)",
            marginTop: 3,
          }}
        >
          <Chevron />
        </span>
      ) : null}
    </div>
  );
}
