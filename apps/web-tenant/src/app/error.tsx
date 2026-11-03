"use client";

import { CornerThemeToggle } from "@boop/ui";

/**
 * F4: the app-level error boundary. Server pages that hit
 * a store/receiver failure (any status other than the auth
 * and not-found answers the pages fold themselves) land
 * here with a branded retry surface instead of Next's
 * unbranded "Application error" screen.
 *
 * The action is Next's `retry`, not `reset`: retry refreshes the
 * route's server payload and then clears the boundary, so a receiver
 * that has recovered actually re-renders. `reset` would clear the
 * error state around the same failed payload and throw again
 * (BOOP-474 review).
 */

const shell: React.CSSProperties = {
  minHeight: "60vh",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "0.75rem",
  padding: "2rem",
};

export default function TenantAppError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <div style={shell} role="alert">
      <CornerThemeToggle />
      <strong style={{ fontSize: "1.1rem" }}>Something went sideways loading this page</strong>
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "0.875rem", textAlign: "center", maxWidth: 420 }}>
        The receiver answered with an error the page could not render. This is usually temporary — retry, and if it
        keeps failing the audit log screen will show recent receiver activity.
        {error.digest ? <span style={{ display: "block", marginTop: "0.35rem" }}>ref: {error.digest}</span> : null}
      </p>
      <button
        onClick={retry}
        style={{
          padding: "0.45rem 0.9rem",
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-md, 8px)",
          background: "var(--boop-fg)",
          color: "var(--boop-bg)",
          cursor: "pointer",
        }}
      >
        Try again
      </button>
    </div>
  );
}
