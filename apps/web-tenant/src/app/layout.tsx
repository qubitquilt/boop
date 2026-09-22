import type { ReactNode } from "react";
import "@boop/ui/tokens.css";

// Root shell: html/body only. The tenant nav lives in the
// /t/[slug] segment layout (BOOP-280); the root stays
// chrome-free so /login renders standalone.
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
        {children}
      </body>
    </html>
  );
}
