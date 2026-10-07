import type { ReactNode } from "react";
import "@boop/ui/tokens.css";

// Root shell: html/body only. The /t/[slug] segment wraps
// everything in the AppShell (234px sidebar + main pane);
// the root stays chrome-free so /login renders standalone.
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
        {children}
      </body>
    </html>
  );
}
