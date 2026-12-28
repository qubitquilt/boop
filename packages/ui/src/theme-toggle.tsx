"use client";

import { useTheme } from "next-themes";
import { useEffect, useState } from "react";

import { cn } from "./lib/utils";

/**
 * The theme toggle.
 *
 * The icon is a moon when the light theme is active (click for dark)
 * and a sun when dark is active (click for light). Before the
 * component hydrates it renders a placeholder of the same size, so
 * the topbar does not shift when it takes over.
 *
 * The toggle carries a text label as well as the icon: the theme is
 * not communicated by an icon shape alone.
 *
 * The `className` lands on both the placeholder and the button. The
 * placeholder is what the server renders, and a class that only
 * reaches the placeholder is gone the moment React takes over.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  // The `undefined` arm is load-bearing. It is the window before
  // next-themes has read the stored preference, and the default theme
  // is dark — so the toggle shows the light-theme affordance while the
  // theme is still unknown, the same affordance the placeholder
  // shows. Dropping the arm would leave the first paint offering the
  // wrong direction.
  const isDark = theme === "dark" || theme === undefined;

  if (!mounted) {
    return (
      <span
        aria-hidden
        className={cn(
          "transition-colors focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none",
          className,
        )}
        style={{ width: 34, height: 22, display: "inline-block" }}
      />
    );
  }

  return (
    <button
      type="button"
      data-testid="boop-theme-toggle"
      onClick={() => setTheme(isDark ? "light" : "dark")}
      aria-label={isDark ? "Switch to the light theme" : "Switch to the dark theme"}
      title={isDark ? "Light mode" : "Dark mode"}
      // The shared focus signature: a 3px ring in the ring token
      // (BOOP-495). The toggle used inline styles only and had no focus
      // indicator at all.
      className={cn(
        "transition-colors focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 26,
        padding: "0 9px",
        borderRadius: "var(--boop-radius)",
        border: "1px solid var(--boop-border)",
        background: "var(--boop-surface-3)",
        color: "var(--boop-fg-soft)",
        fontSize: "var(--boop-font-size-2xs)",
        fontWeight: 600,
        cursor: "pointer",
        fontFamily: "inherit",
      }}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
        {isDark ? (
          <path
            d="M12 3v2m0 14v2M5.6 5.6l1.4 1.4m10 10 1.4 1.4M3 12h2m14 0h2M5.6 18.4 7 17m10-10 1.4-1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        ) : (
          <path
            d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
        )}
      </svg>
      <span>{isDark ? "Light" : "Dark"}</span>
    </button>
  );
}

/**
 * The theme toggle, pinned to the top-right corner.
 *
 * The standalone pages — the sign-in card, the signup funnel, the
 * error boundary — have no chrome, so there is no topbar to carry the
 * toggle. It still has to be there: a reader who lands on one of
 * those pages in a bright room and gets a dark canvas has no way to
 * change it.
 */
export function CornerThemeToggle() {
  return (
    <div
      data-testid="boop-theme-toggle-corner"
      style={{
        position: "fixed",
        top: "calc(16px + env(safe-area-inset-top, 0px))",
        right: "calc(16px + env(safe-area-inset-right, 0px))",
        zIndex: 10,
      }}
    >
      <ThemeToggle />
    </div>
  );
}
