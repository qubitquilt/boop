"use client";

import { Button, CornerThemeToggle } from "@boop/ui";

export default function AdminAppError({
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
        keeps failing the audit log screen will show recent platform activity.
        {error.digest ? <span className="mt-1 block font-mono text-xs">ref: {error.digest}</span> : null}
      </p>
      <Button variant="primary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
