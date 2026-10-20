"use client";

import type { ReactNode } from "react";
import { TooltipProvider } from "./components/ui/tooltip";
import { ThemeProvider } from "./theme";

/**
 * The client providers every surface mounts.
 *
 * `ThemeProvider` is the next-themes wrapper — the theme class lands
 * on `<html>` from a blocking script before React hydrates, so the
 * root layout also needs `suppressHydrationWarning` on that element.
 * See `theme.tsx`.
 *
 * `TooltipProvider` is shadcn's. The registry's tooltip renders through
 * a Radix provider, and without one every tooltip in the app throws on
 * first hover.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <TooltipProvider delayDuration={200}>{children}</TooltipProvider>
    </ThemeProvider>
  );
}
