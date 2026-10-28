import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Atkinson_Hyperlegible_Next, Source_Code_Pro } from "next/font/google";
import { AppProviders, HydrationSignal } from "@boop/ui";
import "./globals.css";

import { AdminShell } from "./_components/admin-shell";
import { AdminTopbar } from "./_components/admin-topbar";

// No page in this app exports a title today — every browser tab read
// "Untitled" and every screen-reader page announcement was blank. The
// template lets each route's `metadata` supply the part before the dot.
export const metadata: Metadata = {
  title: { default: "BoopPr admin", template: "%s · BoopPr admin" },
};

// Layout shell: html/body + the AppShell. The topbar is
// rendered inside the shell's main pane, above the page content.
// Pages wrap their content in <div style={{ padding: ... }}> to
// lay out inside the main pane.
//
// next/font downloads Atkinson Hyperlegible Next + Source Code Pro at
// build time and self-hosts them, so there is no runtime request to
// Google. The two families are exposed as --boop-font-ui /
// --boop-font-mono to match the token names in @boop/ui/tokens.css.
//
// Atkinson Hyperlegible Next, not Atkinson Hyperlegible: the classic
// family ships only 400 and 700, and the apps declare 75 weights
// outside that range. On a 400-only face every one of them is
// browser-synthesized. See docs/design/styleguide.md §4.1.
const atkinson = Atkinson_Hyperlegible_Next({
  subsets: ["latin"],
  variable: "--boop-font-atkinson",
  display: "swap",
  // One build warning, on purpose: "Failed to find font override
  // values for font `Atkinson Hyperlegible Next`". next/font keeps a
  // table of precalculated fallback metrics, and the family is newer
  // than that table, so the fallback is the plain system stack with no
  // metric adjustment. `adjustFontFallback: false` does not silence it
  // — the flag does not survive the Turbopack font transform.
  //
  // The alternative is Atkinson Hyperlegible without "Next", which is
  // in the table — and which ships only 400 and 700. The apps declare
  // 75 weights outside that range, and every one of them would be
  // browser-synthesized. A real weight axis is worth more here than
  // an exact fallback metric.
});

const sourceCode = Source_Code_Pro({
  subsets: ["latin"],
  variable: "--boop-font-source-code",
  display: "swap",
});

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${atkinson.variable} ${sourceCode.variable}`}
      // The theme class lands on <html> from a blocking script before
      // React hydrates, so the server-rendered markup and the client
      // tree differ on that one attribute. next-themes needs this to
      // say so; without it every page logs a hydration mismatch.
      suppressHydrationWarning
      style={
        {
          "--boop-font-ui":
            "var(--boop-font-atkinson), -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          "--boop-font-mono":
            "var(--boop-font-source-code), ui-monospace, 'SF Mono', Menlo, monospace",
        } as React.CSSProperties
      }
    >
      <body
        style={{
          margin: 0,
          fontFamily: "var(--boop-font-ui)",
          fontSize: "var(--boop-font-size)",
          lineHeight: 1.5,
          color: "var(--boop-fg)",
          background: "var(--boop-bg)",
          WebkitFontSmoothing: "antialiased",
        }}
      >
        <AppProviders>
          <HydrationSignal />
          <AdminShell>
            <AdminTopbar />
            <div
              style={{
                flex: 1,
                minHeight: 0,
                // auto, not hidden — see the note in the tenant
                // layout. A wide table scrolls inside this pane so
                // the sidebar and topbar stay put.
                overflow: "auto",
                background: "var(--boop-bg)",
                WebkitOverflowScrolling: "touch",
              }}
            >
              {children}
            </div>
          </AdminShell>
        </AppProviders>
      </body>
    </html>
  );
}
