import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "@boop/ui/tokens.css";
import "./globals.css";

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
          "--font-ui":
            "var(--font-inter), -apple-system, 'Segoe UI', sans-serif",
          "--font-mono":
            "var(--font-jb-mono), ui-monospace, 'SF Mono', Menlo, monospace",
        } as React.CSSProperties
      }
    >
      <body>{children}</body>
    </html>
  );
}
