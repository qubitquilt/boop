import type { ReactNode } from "react";
import "@boop/ui/tokens.css";

import { AdminShell } from "./_components/admin-shell";
import { AdminTopbar } from "./_components/admin-topbar";

// Layout shell: html/body + the AppShell. The topbar is
// rendered inside the shell's main pane (the prototype carries
// the breadcrumbs in a topbar above the page content).
// Pages wrap their content in <div style={{ padding: ... }}> to
// lay out inside the main pane.

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily: "var(--boop-font-ui, system-ui, -apple-system, sans-serif)",
          color: "var(--boop-fg)",
          background: "var(--boop-bg)",
          WebkitFontSmoothing: "antialiased",
        }}
      >
        <AdminShell>
          <AdminTopbar />
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", background: "var(--boop-bg)" }}>
            {children}
          </div>
        </AdminShell>
      </body>
    </html>
  );
}
