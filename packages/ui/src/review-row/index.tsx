import type { ReactNode } from "react";

/**
 * A single review in the left-pane list. 91px tall, status dot on
 * the left, repo + #id + title + branch · author underneath, time
 * + finding count on the right. Clicking a row selects it.
 */
export type ReviewRowProps = {
  repo: string;
  id: number | string;
  title: string;
  branch: string;
  author: string;
  time: string;
  findings: number;
  status: "passed" | "attention" | "info";
  selected?: boolean;
  onClick?(): void;
};

import { StatusDot } from "../status-dot";

export function ReviewRow({
  repo,
  id,
  title,
  branch,
  author,
  time,
  findings,
  status,
  selected = false,
  onClick,
}: ReviewRowProps): ReactNode {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`boop-review-row-${id}`}
      style={{
        width: "100%",
        minHeight: 91,
        border: 0,
        borderBottom: "1px solid var(--boop-border-soft)",
        background: selected ? "var(--boop-accent-soft)" : "transparent",
        padding: "13px 14px",
        display: "flex",
        gap: 11,
        color: "inherit",
        cursor: onClick ? "pointer" : "default",
        textAlign: "left",
        fontFamily: "inherit",
        boxShadow: selected ? "inset 2px 0 0 var(--boop-accent)" : "none",
      }}
    >
      <StatusDot status={status} />
      <span
        style={{
          display: "flex",
          minWidth: 0,
          flex: 1,
          flexDirection: "column",
        }}
      >
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            display: "flex",
            gap: 5,
          }}
        >
          <span>{repo}</span>
          <span>#{id}</span>
        </span>
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 520,
            marginTop: 4,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </strong>
        <span
          style={{
            display: "flex",
            gap: 4,
            alignItems: "center",
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            marginTop: 8,
            whiteSpace: "nowrap",
            overflow: "hidden",
          }}
        >
          <BranchIcon />
          {branch} · {author}
        </span>
      </span>
      <span
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <span>{time}</span>
        <span
          style={{
            minWidth: 19,
            height: 17,
            padding: "0 5px",
            background: findings ? "var(--boop-blocking-bg)" : "transparent",
            color: findings ? "var(--boop-blocking)" : "var(--boop-fg-faint)",
            border: findings
              ? "1px solid var(--boop-blocking-border)"
              : "1px solid transparent",
            borderRadius: "var(--boop-radius-pill)",
            display: "grid",
            placeItems: "center",
            fontSize: "var(--boop-font-size-2xs)",
          }}
        >
          {findings || "—"}
        </span>
      </span>
    </button>
  );
}

function BranchIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="6" cy="5" r="2" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="18" cy="6" r="2" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="6" cy="19" r="2" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M6 7v10M8 7c5 0 4 7 8 7h2M18 8v6"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}
