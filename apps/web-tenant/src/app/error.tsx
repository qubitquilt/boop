"use client";

import { Button, CornerThemeToggle } from "@boop/ui";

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

export default function TenantAppError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex min-h-[60vh] flex-col items-center justify-center gap-3 p-8"
    >
      <CornerThemeToggle />
      <strong className="text-lg">Something went sideways loading this page</strong>
      <p className="max-w-[420px] text-center text-sm text-muted-foreground">
        The receiver answered with an error the page could not render. This is usually temporary. Retry, and if it
        keeps failing the audit log screen will show recent receiver activity.
        {error.digest ? <span className="mt-1 block">ref: {error.digest}</span> : null}
      </p>
      <Button variant="primary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
