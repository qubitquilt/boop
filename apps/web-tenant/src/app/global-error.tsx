"use client";

import { Button, CornerThemeToggle, ThemeProvider } from "@boop/ui";

// global-error replaces the root layout, so it carries the document and
// the stylesheet itself: without this import the page renders with no
// tokens at all. The font variables come from tokens.css's fallback
// stack, since next/font lives in the layout that failed.
import "./globals.css";

/**
 * BOOP-475: the branded root-layout failure surface.
 *
 * `error.tsx` catches a failing page. It does not catch a failing
 * layout, and before this file existed a throw in the root layout gave
 * the reader Next's unbranded error screen, the one `error.tsx` was
 * written to avoid. Same copy, same retry, plus the document element
 * the router replaces.
 *
 * The theme provider lives here because this tree is not inside the
 * app's providers; without it the corner toggle has no theme to read.
 * Its blocking script cannot run inside a React render (React logs a
 * development-only warning about it), so the first paint is the light
 * default and the stored theme lands as soon as the provider mounts.
 */

export default function TenantGlobalError({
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
            <strong className="text-lg">Something went sideways loading the app</strong>
            <p className="max-w-[420px] text-center text-sm text-muted-foreground">
              The console could not start. This is usually temporary. Retry,
              and if it keeps failing the audit log screen will show recent
              receiver activity.
              {error.digest ? (
                <span className="mt-1 block">ref: {error.digest}</span>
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
