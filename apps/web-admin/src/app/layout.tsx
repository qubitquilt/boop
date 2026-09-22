import type { ReactNode } from "react";
import "@boop/ui/tokens.css";

// Layout shell: html/body + nav placeholder. The real SSO-aware nav arrives
// with BOOP-279's shell.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily: "system-ui, sans-serif",
          color: "var(--boop-color-fg)",
        }}
      >
        <header
          style={{
            borderBottom: "1px solid var(--boop-color-border)",
            padding: "0.75rem 1rem",
          }}
        >
          <strong style={{ fontWeight: 600 }}>boop admin</strong>
          <nav
            style={{
              display: "inline-flex",
              gap: "1rem",
              marginLeft: "1.5rem",
              fontSize: "0.875rem",
            }}
          >
            <a href="/tenants">Tenants</a>
            <a href="/metrics">Metrics</a>
            <a href="/audit">Audit</a>
            <a href="/billing">Billing</a>
            <a href="/settings">Settings</a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
