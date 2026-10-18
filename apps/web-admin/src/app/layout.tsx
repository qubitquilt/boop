import type { ReactNode } from "react";
import { Inter, JetBrains_Mono } from "next/font/google";
import "@boop/ui/tokens.css";
import { HydrationSignal } from "@boop/ui";

import { AdminShell } from "./_components/admin-shell";
import { AdminTopbar } from "./_components/admin-topbar";

// Layout shell: html/body + the AppShell. The topbar is
// rendered inside the shell's main pane, above the page content.
// Pages wrap their content in <div style={{ padding: ... }}> to
// lay out inside the main pane.
//
// next/font downloads Inter + JetBrains Mono at build time and
// self-hosts them, so there is no runtime request to Google. The
// two families are exposed as --boop-font-ui / --boop-font-mono
// to match the token names in @boop/ui/tokens.css.
const inter = Inter({
  subsets: ["latin"],
  variable: "--boop-font-inter",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--boop-font-mono-loaded",
  display: "swap",
});

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable}`}
      style={
        {
          "--boop-font-ui":
            "var(--boop-font-inter), -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          "--boop-font-mono":
            "var(--boop-font-mono-loaded), ui-monospace, 'SF Mono', Menlo, monospace",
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
      </body>
    </html>
  );
}
