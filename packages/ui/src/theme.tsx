"use client";

import type { ReactNode } from "react";
import { ThemeProvider as NextThemesProvider } from "next-themes";

/**
 * The theme provider.
 *
 * `next-themes` puts the theme class on `<html>` and injects a small
 * blocking script, so a reader who chose the light theme does not get
 * a dark flash before React hydrates. That is the whole reason this is
 * a dependency rather than twenty lines of `useState` and a
 * `useEffect` — the effect runs too late.
 *
 * `defaultTheme="dark"` because the product shipped dark for two
 * years and a reader who never touches the toggle keeps what they
 * had. The OS scheme is deliberately not consulted: `enableSystem`
 * would only apply when the stored preference is `system`, and the
 * toggle never offers it — so the prop would be a second, dead
 * setting. A reader who wants the light theme clicks the toggle, and
 * the choice is remembered.
 *
 * The root layout has to put `suppressHydrationWarning` on the
 * `<html>` element. The theme class lands there from a blocking
 * script before React hydrates, so the server-rendered markup and
 * the client tree differ on that one attribute — and without the
 * flag every page in the app logs a hydration mismatch.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="dark"
      disableTransitionOnChange
    >
      {children}
    </NextThemesProvider>
  );
}
