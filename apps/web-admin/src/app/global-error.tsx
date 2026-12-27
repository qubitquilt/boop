"use client";

import { Button, CornerThemeToggle, ThemeProvider } from "@boop/ui";
import "./globals.css";

export default function AdminGlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en" suppressHydrationWarning className="bg-background">
      <body className="m-0 bg-background font-sans text-sm text-foreground">
        <ThemeProvider>
          <div
            role="alert"
            className="flex min-h-screen flex-col items-center justify-center gap-3 p-8"
          >
            <CornerThemeToggle />
            <strong className="text-lg">Something went sideways loading the admin console</strong>
            <p className="max-w-[420px] text-center text-sm text-muted-foreground">
              The console could not start. This is usually temporary. Retry,
              and if it keeps failing check the receiver logs.
              {error.digest ? (
                <span className="mt-1 block font-mono text-xs">ref: {error.digest}</span>
              ) : null}
            </p>
            <Button variant="primary" onClick={reset}>
              Try again
            </Button>
          </div>
        </ThemeProvider>
      </body>
    </html>
  );
}
