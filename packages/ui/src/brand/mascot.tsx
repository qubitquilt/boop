"use client";

import { useId, type ReactNode } from "react";

/**
 * The vector Boop.
 *
 * The app Boop: a geometric, resolution-independent, themeable pug. It
 * replaces the `boop-mark.png` raster in the console workspace
 * switchers and the marketing nav lockup. The photographic pug stays on
 * the marketing hero — see docs/design/styleguide.md §1.1 for why the
 * two live apart.
 *
 * Three variants:
 *
 *  - `head` — the square app mark, 29–48px. The most-used one.
 *  - `full` — the body with the PR checklist card, 180–310px. For the
 *    empty states and the brand kit.
 *  - `outline` — the monoline blueprint. For the brand kit only.
 *
 * The gradient ids are scoped with `useId()`. A fixed id would collide
 * the moment two instances rendered on one page — the brand kit shows
 * the head at three sizes, and the hero and the bot avatar sit on the
 * same marketing page.
 */
export type MascotVariant = "head" | "full" | "outline";

export type MascotProps = {
  size?: number;
  variant?: MascotVariant;
  /** The "booped" state — the nose squashes and the ring pulses. */
  booped?: boolean;
  /**
   * Optional explicit canvas theme. When omitted, adaptive surfaces and
   * strokes read CSS custom properties (`--secondary`, `--border`,
   * `--card`, `--foreground`, `--link`) so the mark follows light and
   * dark mode automatically without prop plumbing.
   */
  theme?: "light" | "dark";
  onClick?: () => void;
  className?: string;
};

export function BoopMascot({
  size = 180,
  variant = "full",
  booped = false,
  theme,
  onClick,
  className = "",
}: MascotProps): ReactNode {
  const isLight = theme === "light";
  const plateFill = theme ? (isLight ? "#F5F3FF" : "#13111C") : "var(--secondary)";
  const plateStroke = theme ? (isLight ? "#C4B5FD" : "#2E2640") : "var(--border)";
  const badgeCutout = theme ? (isLight ? "#FFFFFF" : "#0B0A10") : "var(--card)";
  const wordmarkFill = theme ? (isLight ? "#1E1035" : "#FFFFFF") : "var(--foreground)";
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");

  if (variant === "head") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 120 120"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        onClick={onClick}
        role={onClick ? "button" : undefined}
        aria-label={onClick ? "Boop" : undefined}
        className={`select-none transition-transform duration-300 ${
          onClick ? "cursor-pointer hover:scale-105" : ""
        } ${className}`}
      >
        <defs>
          <linearGradient
            id={`boopHeadCoat-${uid}`}
            x1="0"
            y1="0"
            x2="120"
            y2="120"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#9333EA" />
            <stop offset="55%" stopColor="#7C3AED" />
            <stop offset="100%" stopColor="#4F46E5" />
          </linearGradient>
          <linearGradient
            id={`boopHeadNose-${uid}`}
            x1="0"
            y1="0"
            x2="100"
            y2="100"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#34D399" />
            <stop offset="100%" stopColor="#10B981" />
          </linearGradient>
        </defs>

        {/* The rounded square app plate */}
        <rect
          x="6"
          y="6"
          width="108"
          height="108"
          rx="28"
          fill={plateFill}
          stroke={plateStroke}
          strokeWidth="3"
        />

        {/* The folded geometric ears */}
        <path
          d="M22 40 C16 24, 34 16, 46 28 L34 52 Z"
          fill="#4C1D95"
          stroke="#A78BFA"
          strokeWidth="3"
          strokeLinejoin="round"
        />
        <path
          d="M98 40 C104 24, 86 16, 74 28 L86 52 Z"
          fill="#4C1D95"
          stroke="#A78BFA"
          strokeWidth="3"
          strokeLinejoin="round"
        />

        {/* The head */}
        <rect
          x="25"
          y="26"
          width="70"
          height="66"
          rx="31"
          fill={`url(#boopHeadCoat-${uid})`}
          stroke="#C4B5FD"
          strokeWidth="3"
        />

        {/* The forehead wrinkle — a git branch, folded in two strokes */}
        <path
          d="M51 35 Q60 42 69 35"
          stroke="#DDD6FE"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
        <circle cx="60" cy="38" r="2.5" fill="#10B981" />

        {/* The eyes */}
        <circle cx="42" cy="54" r="9.5" fill="#0B0A10" stroke="#DDD6FE" strokeWidth="2.5" />
        <circle cx="44.5" cy="51.5" r="3.2" fill="#10B981" />
        <circle cx="39.5" cy="56.5" r="1.5" fill="#FFFFFF" />
        <circle cx="78" cy="54" r="9.5" fill="#0B0A10" stroke="#DDD6FE" strokeWidth="2.5" />
        <circle cx="80.5" cy="51.5" r="3.2" fill="#10B981" />
        <circle cx="75.5" cy="56.5" r="1.5" fill="#FFFFFF" />

        {/* The muzzle mask */}
        <rect
          x="38"
          y="57"
          width="44"
          height="29"
          rx="14.5"
          fill="#1E1B2E"
          stroke="#A78BFA"
          strokeWidth="2.5"
        />

        {/* The jowls */}
        <path
          d="M60 68 C55 76, 46 76, 45 71"
          stroke="#DDD6FE"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
        <path
          d="M60 68 C65 76, 74 76, 75 71"
          stroke="#DDD6FE"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />

        {/* The boopable mint nose */}
        <path
          d="M52 61 C52 58, 68 58, 68 61 C68 66, 63 70, 60 70 C57 70, 52 66, 52 61 Z"
          fill={`url(#boopHeadNose-${uid})`}
          stroke="#059669"
          strokeWidth="1.5"
        />

        {/* The PR-verified corner badge */}
        <circle
          cx="95"
          cy="95"
          r="14"
          fill="#10B981"
          stroke={badgeCutout}
          strokeWidth="4"
        />
        <path
          d="M89.5 95 L93.5 99 L101 91.5"
          stroke="#0B0A10"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  const strokePrimary =
    variant === "outline"
      ? theme
        ? isLight
          ? "#5B21B6"
          : "#DDD6FE"
        : "var(--link)"
      : "#DDD6FE";
  const headStroke =
    variant === "outline"
      ? theme
        ? isLight
          ? "#6D28D9"
          : "#EDE9FE"
        : "var(--link)"
      : "#EDE9FE";
  const outlineEarStroke =
    variant === "outline"
      ? theme
        ? isLight
          ? "#6D28D9"
          : "#C4B5FD"
        : "var(--link)"
      : "#C4B5FD";
  const outlineHeadFill = theme
    ? isLight
      ? "#F5F3FF"
      : "#0B0A10"
    : "var(--secondary)";
  const bracketLeftFill = theme ? (isLight ? "#7C3AED" : "#A78BFA") : "var(--link)";
  const bracketRightFill = theme ? (isLight ? "#059669" : "#10B981") : "var(--success-foreground)";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 320 320"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      onClick={onClick}
      role={onClick ? "button" : undefined}
      aria-label={onClick ? "Boop" : undefined}
      className={`select-none transition-transform duration-300 ${
        booped ? "scale-95" : onClick ? "cursor-pointer hover:scale-[1.02]" : ""
      } ${className}`}
    >
      <defs>
        <linearGradient
          id={`boopBodyCoat-${uid}`}
          x1="60"
          y1="40"
          x2="260"
          y2="280"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#A855F7" />
          <stop offset="50%" stopColor="#7C3AED" />
          <stop offset="100%" stopColor="#4C1D95" />
        </linearGradient>
        <linearGradient
          id={`boopEar-${uid}`}
          x1="0"
          y1="0"
          x2="1"
          y2="1"
        >
          <stop offset="0%" stopColor="#5B21B6" />
          <stop offset="100%" stopColor="#2E1065" />
        </linearGradient>
        <linearGradient
          id={`boopMint-${uid}`}
          x1="0"
          y1="0"
          x2="1"
          y2="1"
        >
          <stop offset="0%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#10B981" />
        </linearGradient>
        <linearGradient
          id={`boopCard-${uid}`}
          x1="40"
          y1="140"
          x2="160"
          y2="260"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#ECFDF5" />
        </linearGradient>
        <filter id={`boopGlow-${uid}`} x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow
            dx="0"
            dy="4"
            stdDeviation="8"
            floodColor="#10B981"
            floodOpacity="0.35"
          />
        </filter>
      </defs>

      {/* The ambient halo */}
      <circle
        cx="165"
        cy="155"
        r="122"
        fill="#7C3AED"
        fillOpacity={variant === "outline" ? "0" : isLight ? "0.08" : "0.1"}
        stroke="#8B5CF6"
        strokeOpacity={isLight ? "0.35" : "0.25"}
        strokeWidth="2"
        strokeDasharray="6 6"
      />

      {/* The floating code brackets */}
      <g opacity={theme ? (isLight ? "0.9" : "0.75") : "0.85"}>
        <text
          x="34"
          y="108"
          fill={bracketLeftFill}
          fontFamily="'Source Code Pro', monospace"
          fontWeight="bold"
          fontSize="24"
        >
          {"{}"}
        </text>
        <text
          x="258"
          y="168"
          fill={bracketRightFill}
          fontFamily="'Source Code Pro', monospace"
          fontWeight="bold"
          fontSize="24"
        >
          {"{}"}
        </text>
        <circle cx="256" cy="96" r="5" fill="#10B981" />
        <circle cx="274" cy="96" r="5" fill="#8B5CF6" />
      </g>

      {/* The curled tail */}
      <path
        d="M242 222 C272 222, 278 186, 252 186 C238 186, 238 205, 252 205"
        stroke="#10B981"
        strokeWidth="14"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M242 222 C272 222, 278 186, 252 186 C238 186, 238 205, 252 205"
        stroke="#0B0A10"
        strokeWidth="3"
        strokeLinecap="round"
        fill="none"
        opacity="0.25"
      />

      {/* The body */}
      <path
        d="M112 165 C112 140, 236 140, 240 238 L108 238 Z"
        fill={variant === "outline" ? "none" : `url(#boopBodyCoat-${uid})`}
        stroke={strokePrimary}
        strokeWidth="5"
        strokeLinejoin="round"
      />

      {/* The mint collar with the commit node */}
      <path
        d="M116 172 Q175 194 226 168"
        stroke={`url(#boopMint-${uid})`}
        strokeWidth="12"
        strokeLinecap="round"
        fill="none"
      />
      <circle cx="176" cy="186" r="9" fill="#10B981" stroke="#0B0A10" strokeWidth="3" />

      {/* The ears */}
      <path
        d="M88 94 C66 64, 102 44, 128 62 L106 112 Z"
        fill={variant === "outline" ? "none" : `url(#boopEar-${uid})`}
        stroke={outlineEarStroke}
        strokeWidth="5"
        strokeLinejoin="round"
      />
      <path
        d="M252 94 C274 64, 238 44, 212 62 L234 112 Z"
        fill={variant === "outline" ? "none" : `url(#boopEar-${uid})`}
        stroke={outlineEarStroke}
        strokeWidth="5"
        strokeLinejoin="round"
      />

      {/* The head */}
      <rect
        x="94"
        y="56"
        width="152"
        height="126"
        rx="60"
        fill={variant === "outline" ? outlineHeadFill : `url(#boopBodyCoat-${uid})`}
        stroke={headStroke}
        strokeWidth="5"
      />

      {/* The forehead wrinkles */}
      <path
        d="M148 76 Q170 90 192 76"
        stroke={strokePrimary}
        strokeWidth="5"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M158 66 Q170 74 182 66"
        stroke="#10B981"
        strokeWidth="4"
        strokeLinecap="round"
        fill="none"
      />

      {/* The eye patches */}
      <circle cx="134" cy="114" r="22" fill="#2E1065" />
      <circle cx="206" cy="114" r="22" fill="#2E1065" />

      {/* The eyes */}
      <circle cx="134" cy="114" r="16" fill="#09080D" stroke="#EDE9FE" strokeWidth="4" />
      <circle cx="139" cy="109" r="5.5" fill="#10B981" />
      <circle cx="129" cy="119" r="2.8" fill="#FFFFFF" />
      <circle cx="206" cy="114" r="16" fill="#09080D" stroke="#EDE9FE" strokeWidth="4" />
      <circle cx="211" cy="109" r="5.5" fill="#10B981" />
      <circle cx="201" cy="119" r="2.8" fill="#FFFFFF" />

      {/* The cheek beauty mark */}
      <circle cx="228" cy="134" r="4" fill="#10B981" />

      {/* The muzzle mask */}
      <rect
        x="126"
        y="118"
        width="88"
        height="54"
        rx="27"
        fill="#1E1035"
        stroke="#C4B5FD"
        strokeWidth="4"
      />

      {/* The mouth */}
      <path
        d="M170 140 C160 156, 140 156, 138 144"
        stroke="#EDE9FE"
        strokeWidth="4.5"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M170 140 C180 156, 200 156, 202 144"
        stroke="#EDE9FE"
        strokeWidth="4.5"
        strokeLinecap="round"
        fill="none"
      />

      {/* The boopable mint nose */}
      <g className="origin-center transition-transform duration-200">
        {booped ? (
          <>
            <circle
              cx="170"
              cy="128"
              r="26"
              stroke="#10B981"
              strokeWidth="3"
              strokeDasharray="4 4"
              fill="none"
            />
            <text
              x="144"
              y="42"
              fill="#059669"
              fontFamily="'Atkinson Hyperlegible Next', sans-serif"
              fontWeight="700"
              fontSize="16"
            >
              BOOPED!
            </text>
          </>
        ) : null}
        <path
          d="M155 126 C155 120, 185 120, 185 126 C185 135, 175 142, 170 142 C165 142, 155 135, 155 126 Z"
          fill={`url(#boopMint-${uid})`}
          stroke="#ECFDF5"
          strokeWidth="2.5"
          filter={`url(#boopGlow-${uid})`}
        />
      </g>

      {/* The PR checklist card */}
      <g transform="rotate(-7 104 205)">
        <rect
          x="48"
          y="142"
          width="108"
          height="122"
          rx="18"
          fill={`url(#boopCard-${uid})`}
          stroke="#10B981"
          strokeWidth="5"
          filter={`url(#boopGlow-${uid})`}
        />
        <text
          x="64"
          y="184"
          fill="#1E1035"
          fontFamily="'Atkinson Hyperlegible Next', system-ui, sans-serif"
          fontWeight="700"
          fontSize="30"
          letterSpacing="-1"
        >
          PR
        </text>

        {/* The git branch on the card */}
        <circle cx="119" cy="164" r="4" stroke="#7C3AED" strokeWidth="3" fill="#FFFFFF" />
        <circle cx="119" cy="184" r="4" stroke="#7C3AED" strokeWidth="3" fill="#FFFFFF" />
        <circle cx="135" cy="170" r="4" stroke="#10B981" strokeWidth="3" fill="#FFFFFF" />
        <path
          d="M119 168 L119 180 M135 174 C135 180, 119 176, 119 180"
          stroke="#7C3AED"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />

        {/* The merged checkmark */}
        <circle cx="104" cy="222" r="24" fill="#10B981" fillOpacity="0.16" />
        <path
          d="M88 222 L99 233 L122 208"
          stroke="#059669"
          strokeWidth="9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>

      {/* The paws on the card */}
      <g>
        <rect
          x="36"
          y="192"
          width="34"
          height="42"
          rx="17"
          fill="#8B5CF6"
          stroke="#EDE9FE"
          strokeWidth="4.5"
        />
        <line x1="48" y1="204" x2="58" y2="204" stroke="#EDE9FE" strokeWidth="3.5" strokeLinecap="round" />
        <line x1="48" y1="216" x2="58" y2="216" stroke="#EDE9FE" strokeWidth="3.5" strokeLinecap="round" />

        <rect
          x="136"
          y="210"
          width="66"
          height="36"
          rx="18"
          fill="#8B5CF6"
          stroke="#EDE9FE"
          strokeWidth="4.5"
        />
        <line x1="152" y1="220" x2="152" y2="236" stroke="#EDE9FE" strokeWidth="3.5" strokeLinecap="round" />
        <line x1="168" y1="220" x2="168" y2="236" stroke="#EDE9FE" strokeWidth="3.5" strokeLinecap="round" />
      </g>

      {/* The wordmark */}
      <text
        x="160"
        y="302"
        textAnchor="middle"
        fill={wordmarkFill}
        fontFamily="'Atkinson Hyperlegible Next', system-ui, sans-serif"
        fontWeight="700"
        fontSize="44"
        letterSpacing="-1.5"
      >
        boop
        <tspan fill="#10B981">.</tspan>
      </text>
    </svg>
  );
}
