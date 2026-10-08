import type { ReactNode } from "react";

/**
 * A row in the repository-health leaderboard. 55px tall, repo
 * icon + name on the left, three labelled stat columns to the
 * right (Acceptance / Avg. resolution / Reviews).
 */
export type HealthRowProps = {
  name: string;
  acceptance: string;
  avgResolution: string;
  reviews: string | number;
};

function RepoIcon(): ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="M5 3h11a2 2 0 0 1 2 2v16H7a2 2 0 0 1-2-2V3Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M8 3v18M8 17h10"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function HealthRow({
  name,
  acceptance,
  avgResolution,
  reviews,
}: HealthRowProps): ReactNode {
  return (
    <div
      data-testid="boop-health-row"
      style={{
        minHeight: 55,
        display: "grid",
        gridTemplateColumns: "34px 1fr 140px 160px 100px",
        gap: 8,
        alignItems: "center",
        padding: "0 15px",
        borderBottom: "1px solid var(--boop-border-soft)",
        fontSize: "var(--boop-font-size-2xs)",
      }}
    >
      <span
        style={{
          width: 29,
          height: 29,
          display: "grid",
          placeItems: "center",
          border: "1px solid var(--boop-border-strong)",
          borderRadius: "var(--boop-radius)",
          background: "var(--boop-surface-3)",
          color: "var(--boop-fg-muted)",
        }}
      >
        <RepoIcon />
      </span>
      <strong
        style={{
          color: "var(--boop-fg)",
          fontSize: "var(--boop-font-size-xs)",
          fontWeight: 500,
        }}
      >
        {name}
      </strong>
      <span style={{ color: "var(--boop-fg-muted)" }}>
        Acceptance <b style={{ color: "var(--boop-fg-soft)", fontWeight: 500, marginLeft: 6 }}>{acceptance}</b>
      </span>
      <span style={{ color: "var(--boop-fg-muted)" }}>
        Avg. resolution{" "}
        <b style={{ color: "var(--boop-fg-soft)", fontWeight: 500, marginLeft: 6 }}>
          {avgResolution}
        </b>
      </span>
      <span style={{ color: "var(--boop-fg-muted)" }}>
        Reviews{" "}
        <b style={{ color: "var(--boop-fg-soft)", fontWeight: 500, marginLeft: 6 }}>
          {reviews}
        </b>
      </span>
    </div>
  );
}
