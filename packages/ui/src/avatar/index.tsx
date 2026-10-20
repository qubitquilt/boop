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

const tones: Record<NonNullable<AvatarProps["tone"]>, string> = {
  warm: "linear-gradient(145deg, #8b6f61, #5b4455)",
  cool: "linear-gradient(145deg, #4a5d6e, #2c3a4a)",
  purple: "linear-gradient(145deg, #6b5e9c, #443b6b)",
  neutral: "var(--boop-surface-3)",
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
          color: "var(--boop-fg)",
        }}
        className={cn("rounded-full")}
      >
        {initials}
      </AvatarFallback>
    </ShadcnAvatar>
  );
}
