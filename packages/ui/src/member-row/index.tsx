import type { ReactNode } from "react";

import { Avatar } from "../avatar";
import { IconButton } from "../icon-button";

/**
 * A member in the tenant's members list. 65px tall, avatar +
 * name + email on the left, role badge + last-active + more
 * button on the right.
 */
export type MemberRowProps = {
  initials: string;
  name: string;
  email: string;
  role: string;
  lastActive: string;
  onMore?(): void;
};

export function MemberRow({
  initials,
  name,
  email,
  role,
  lastActive,
  onMore,
}: MemberRowProps): ReactNode {
  return (
    <div
      data-testid="boop-member-row"
      style={{
        minHeight: 65,
        display: "grid",
        gridTemplateColumns: "36px 1fr 90px 100px 28px",
        alignItems: "center",
        gap: 10,
        padding: "0 var(--boop-spacing-lg)",
        borderBottom: "1px solid var(--boop-border-soft)",
      }}
    >
      <Avatar initials={initials} size={31} tone="purple" />
      <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-sm)",
            fontWeight: 520,
          }}
        >
          {name}
        </strong>
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            marginTop: 4,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {email}
        </span>
      </div>
      <span
        style={{
          justifySelf: "start",
          padding: "3px 7px",
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-sm)",
          background: "var(--boop-surface-3)",
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-2xs)",
          fontWeight: 500,
        }}
      >
        {role}
      </span>
      <span
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
        }}
      >
        {lastActive}
      </span>
      {onMore ? (
        <IconButton aria-label="More" onClick={onMore} size="sm">
          <MoreDots />
        </IconButton>
      ) : null}
    </div>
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
