import type { ReactNode } from "react";

import { LangDot } from "../lang-dot";
import { Toggle } from "../toggle";
import { IconButton } from "../icon-button";

/**
 * A row in the tenant's repositories list. 65px tall, repo icon +
 * name + language on the left, reviews count + last review + the
 * enable/disable toggle + the more button on the right.
 */
export type RepoCardProps = {
  owner: string;
  name: string;
  language: string;
  reviewsCount: string | number;
  lastReview: string;
  initialEnabled?: boolean;
  onToggle?(enabled: boolean): void;
  onMore?(): void;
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

function MoreDots(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="5" cy="12" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="19" cy="12" r="1.4" />
    </svg>
  );
}

export function RepoCard({
  owner,
  name,
  language,
  reviewsCount,
  lastReview,
  initialEnabled = true,
  onToggle,
  onMore,
}: RepoCardProps): ReactNode {
  return (
    <div
      data-testid={`boop-repo-card-${name}`}
      style={{
        minHeight: 65,
        padding: "0 15px",
        display: "grid",
        gridTemplateColumns: "33px minmax(210px, 1fr) 90px 115px 38px 28px",
        alignItems: "center",
        gap: 10,
        borderBottom: "1px solid var(--boop-border-soft)",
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
      <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 520,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {owner}/{name}
        </strong>
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            marginTop: 5,
            display: "flex",
            alignItems: "center",
            gap: 5,
          }}
        >
          <LangDot language={language} />
          {language}
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column" }}>
        <strong
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-xs)",
            fontWeight: 500,
          }}
        >
          {reviewsCount}
        </strong>
        <span
          style={{
            color: "var(--boop-fg-disabled)",
            fontSize: "var(--boop-font-size-2xs)",
            marginTop: 3,
          }}
        >
          reviews
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column" }}>
        <strong
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-xs)",
            fontWeight: 500,
          }}
        >
          {lastReview}
        </strong>
        <span
          style={{
            color: "var(--boop-fg-disabled)",
            fontSize: "var(--boop-font-size-2xs)",
            marginTop: 3,
          }}
        >
          last review
        </span>
      </div>
      <Toggle initial={initialEnabled} onChange={onToggle} />
      {onMore ? (
        <IconButton aria-label="More" onClick={onMore} size="sm">
          <MoreDots />
        </IconButton>
      ) : (
        <span />
      )}
    </div>
  );
}
