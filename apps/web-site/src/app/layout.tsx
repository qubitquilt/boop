import type { Metadata } from "next";
import { Atkinson_Hyperlegible_Next, Source_Code_Pro } from "next/font/google";
import { AppProviders, HydrationSignal } from "@boop/ui";
import "./globals.css";

// next/font downloads at build time and self-hosts; no runtime
// request to Google. Exposed under the token names from
// @boop/ui/tokens.css so the site and the apps resolve one pair of
// variables. --font-ui / --font-mono stay as aliases for any rule
// that still reaches for them.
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

export const metadata: Metadata = {
  // metadataBase is what makes a relative OG/icon path resolve to an
  // absolute URL. Without it the tags ship relative and most scrapers
  // drop them.
  metadataBase: new URL("https://booppr.com"),
  title: "BoopPr — line-by-line review for every pull request",
  description:
    "Boop reads every PR, posts the findings as line comments, and sums up what matters in one review.",
  alternates: { canonical: "/" },
  icons: {
    icon: [
      { url: "/assets/icon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/assets/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/assets/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/assets/apple-icon-180.png", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    type: "website",
    url: "/",
    siteName: "BoopPr",
    title: "BoopPr — line-by-line review for every pull request",
    description:
      "Boop reads every PR, posts the findings as line comments, and sums up what matters in one review.",
    images: [
      {
        url: "/assets/og-image.png",
        width: 1200,
        height: 630,
        alt: "BoopPr — line-by-line review for every pull request.",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "BoopPr — line-by-line review for every pull request",
    description:
      "Boop reads every PR, posts the findings as line comments, and sums up what matters in one review.",
    images: ["/assets/og-image.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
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
          "--font-ui":
            "var(--boop-font-atkinson), -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          "--font-mono":
            "var(--boop-font-source-code), ui-monospace, 'SF Mono', Menlo, monospace",
        } as React.CSSProperties
      }
    >
      <body>
        <AppProviders>
          <HydrationSignal />
          {children}
        </AppProviders>
      </body>
    </html>
  );
}
