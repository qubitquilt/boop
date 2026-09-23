import type { ReactNode } from "react";
import Link from "next/link";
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
            <Link href="/tenants">Tenants</Link>
            <Link href="/metrics">Metrics</Link>
            <Link href="/audit">Audit</Link>
            <Link href="/billing">Billing</Link>
            <Link href="/settings">Settings</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
