import type { ReactNode } from "react";
import "@boop/ui/tokens.css";

// Layout shell: html/body + nav placeholder. The real session-aware nav
// arrives with BOOP-280.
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
          <strong style={{ fontWeight: 600 }}>boop</strong>
          <nav
            style={{
              display: "inline-flex",
              gap: "1rem",
              marginLeft: "1.5rem",
              fontSize: "0.875rem",
            }}
          >
            <a href="/t/acme/home">Home</a>
            <a href="/t/acme/runs">Runs</a>
            <a href="/t/acme/prs">PRs</a>
            <a href="/t/acme/reports">Reports</a>
            <a href="/t/acme/billing">Billing</a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
