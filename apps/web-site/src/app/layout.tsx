import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "@boop/ui/tokens.css";
import { HydrationSignal } from "@boop/ui";
import "./globals.css";

// next/font downloads at build time and self-hosts; no runtime
// request to Google. Exposed under the token names from
// @boop/ui/tokens.css so the site and the apps resolve one pair of
// variables. --font-ui / --font-mono stay as aliases for any rule
// that still reaches for them.
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jb-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "BoopPr — a loyal little pug who reviews your pull requests",
  description:
    "Boop reads every PR, posts the findings as line comments, and sums up what matters in one review.",
  icons: "/assets/boop-default.jpeg",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable}`}
      style={
        {
          "--boop-font-ui":
            "var(--font-inter), -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          "--boop-font-mono":
            "var(--font-jb-mono), ui-monospace, 'SF Mono', Menlo, monospace",
          "--font-ui":
            "var(--font-inter), -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          "--font-mono":
            "var(--font-jb-mono), ui-monospace, 'SF Mono', Menlo, monospace",
        } as React.CSSProperties
      }
    >
      <body><HydrationSignal />{children}</body>
    </html>
  );
}
