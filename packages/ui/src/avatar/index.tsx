import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import {
  Avatar as ShadcnAvatar,
  AvatarFallback,
  AvatarImage,
} from "../components/ui/avatar";

/**
 * The avatar primitive — used in the sidebar user row, the member
 * list, the PR-metadata chip, the review summary card. Two modes:
 *
 *  - `initials` — round chip with 1–2 letters, gradient bg
 *  - `image` — round image (typically a GitHub avatar)
 *
 * The initials are visible text, so their colour is chosen by
 * measurement, not by eye: see the tone table below.
 */
export type AvatarProps = {
  initials?: string;
  imageSrc?: string;
  size?: 17 | 20 | 24 | 25 | 31 | 38 | 40;
  /** Optional override background (defaults to a deterministic hash). */
  tone?: "warm" | "cool" | "purple" | "neutral";
  alt?: string;
};

// Initials scale with the chip, but nothing goes under 11px — the
// type-scale floor in tokens.css. A 6px "PA" is not an initial, it is
// a smudge. Caught by the e2e "type scale floor" spec.
const sizeFontMap: Record<NonNullable<AvatarProps["size"]>, number> = {
  17: 11,
  20: 11,
  24: 11,
  25: 11,
  31: 12,
  38: 13,
  40: 13,
};

/**
 * The tone surfaces and the colour of the initials on them.
 *
 * The initials are text, so they need 4.5:1 against the surface they
 * sit on. The gradient tones are measured pixel by pixel across the
 * initials' own rectangle, in both themes:
 *
 *   warm   light 2.40:1 to 3.42:1, dark 4.75:1 to 6.77:1
 *   cool   light 1.77:1 to 2.37:1, dark 6.86:1 to 9.19:1
 *   purple light 2.06:1 to 2.78:1, dark 5.83:1 to 7.87:1
 *
 * The ink that passes on all three, in both themes, is
 * `--boop-accent-ink` (white). The old `--boop-fg` failed on every
 * gradient tone in the light theme, which is where a reader meets the
 * avatar first (BOOP-495).
 *
 * The neutral tone is a solid surface, so it takes the ink that
 * contrasts with it in both themes: `--boop-fg`.
 */
const tones: Record<NonNullable<AvatarProps["tone"]>, string> = {
  warm: "linear-gradient(145deg, #8b6f61, #5b4455)",
  cool: "linear-gradient(145deg, #4a5d6e, #2c3a4a)",
  purple: "linear-gradient(145deg, #6b5e9c, #443b6b)",
  neutral: "var(--boop-surface-3)",
};

/**
 * The colour of the initials on each tone.
 *
 * The gradient tones take `--boop-accent-ink` (white): it is the only
 * existing foreground token that clears 4.5:1 across the whole
 * gradient in both themes. The neutral tone is a solid surface, so it
 * takes `--boop-fg`, the ink that contrasts with it in both themes.
 */
const initialsColor: Record<NonNullable<AvatarProps["tone"]>, string> = {
  warm: "var(--boop-accent-ink)",
  cool: "var(--boop-accent-ink)",
  purple: "var(--boop-accent-ink)",
  neutral: "var(--boop-fg)",
};

export function Avatar({
  initials,
  imageSrc,
  size = 25,
  tone = "warm",
  alt,
}: AvatarProps): ReactNode {
  const fontSize = sizeFontMap[size];
  return (
    <ShadcnAvatar
      style={{ width: size, height: size, minWidth: size }}
      className="overflow-hidden"
    >
      {imageSrc ? <AvatarImage src={imageSrc} alt={alt ?? ""} /> : null}
      <AvatarFallback
        aria-hidden
        style={{
          fontSize,
          fontWeight: 600,
          background: tones[tone],
          color: initialsColor[tone],
        }}
        className={cn("rounded-md")}
      >
        {initials}
      </AvatarFallback>
    </ShadcnAvatar>
  );
}
