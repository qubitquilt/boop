"use client";

import { CornerThemeToggle, ThemeProvider } from "@boop/ui";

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
 * the reader Next's unbranded error screen — the one `error.tsx` was
 * written to avoid. Same copy, same retry, plus the document element
 * the router replaces.
 *
 * The theme provider lives here because this tree is not inside the
 * app's providers; without it the corner toggle has no theme to read.
 * Its blocking script cannot run inside a React render (React logs a
 * development-only warning about it), so the first paint is the light
 * default and the stored theme lands as soon as the provider mounts.
 */

const shell: React.CSSProperties = {
  minHeight: "100vh",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "0.75rem",
  padding: "2rem",
};

export default function TenantGlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      style={{ background: "var(--boop-bg)" }}
    >
      <body
        style={{
          margin: 0,
          background: "var(--boop-bg)",
          color: "var(--boop-fg)",
          fontFamily: "var(--boop-font-ui)",
          fontSize: "var(--boop-font-size)",
        }}
      >
        <ThemeProvider>
          <div style={shell} role="alert">
            <CornerThemeToggle />
            <strong style={{ fontSize: "1.1rem" }}>
              Something went sideways loading the app
            </strong>
            <p
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "0.875rem",
                textAlign: "center",
                maxWidth: 420,
              }}
            >
              The console could not start. This is usually temporary — retry,
              and if it keeps failing the audit log screen will show recent
              receiver activity.
              {error.digest ? (
                <span style={{ display: "block", marginTop: "0.35rem" }}>
                  ref: {error.digest}
                </span>
              ) : null}
            </p>
            <button
              onClick={reset}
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
        </ThemeProvider>
      </body>
    </html>
  );
}
