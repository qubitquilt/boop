import type { ReactNode } from "react";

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

const sizeFontMap: Record<NonNullable<AvatarProps["size"]>, number> = {
  17: 6,
  20: 7,
  24: 8,
  25: 8,
  31: 9,
  38: 11,
  40: 11,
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
  if (imageSrc) {
    return (
      <span
        style={{
          width: size,
          height: size,
          minWidth: size,
          borderRadius: "50%",
          display: "inline-block",
          overflow: "hidden",
          background: "var(--boop-surface-3)",
        }}
      >
        <img
          src={imageSrc}
          alt={alt ?? ""}
          width={size}
          height={size}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      style={{
        width: size,
        height: size,
        minWidth: size,
        borderRadius: "50%",
        display: "grid",
        placeItems: "center",
        background: tones[tone],
        color: "var(--boop-fg)",
        fontSize,
        fontWeight: 600,
        fontFamily: "inherit",
      }}
    >
      {initials}
    </span>
  );
}
