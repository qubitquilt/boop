// Badge image markdown for the PR comment surface.
//
// The user-visible comments carry no emoji: tiers, verdict, and
// confidence render as GitHub badge images instead. Shields.io
// serves them (label-message-color, flat-square); GitHub's camo
// proxy caches the SVG, so the comment renders everywhere an
// external image renders.
//
// Every badge URL in the product is minted here. Swapping the
// source (self-hosted SVGs, different style) is a change to this
// one file, not to every renderer.

export const BADGE_BASE = "https://img.shields.io/badge";

// Shields' path grammar: `-` separates segments, `--` is a literal
// dash inside one, `%20` is a space. `__` is a literal underscore.
function seg(s: string): string {
  return s
    .trim()
    .replace(/-/g, "--")
    .replace(/_/g, "__")
    .replace(/ /g, "%20");
}

export function badge(
  label: string,
  message: string,
  color: string,
  alt?: string,
): string {
  return `![${alt || `${label}: ${message}`}](${BADGE_BASE}/${seg(label)}-${seg(message)}-${color}?style=flat-square)`;
}

export function confidenceBadge(c: string): string {
  switch (c) {
    case "high":
      return badge("Confidence", "High", "brightgreen");
    case "low":
      return badge("Confidence", "Low", "critical");
    case "medium":
    default:
      return badge("Confidence", "Medium", "yellow");
  }
}

export type ReviewVerdict = "approved" | "changes-requested" | "commented";

export function verdictBadge(v: ReviewVerdict): string {
  switch (v) {
    case "approved":
      return badge("Verdict", "Approved", "brightgreen");
    case "changes-requested":
      return badge("Verdict", "Changes requested", "critical");
    case "commented":
    default:
      return badge("Verdict", "Commented", "blue");
  }
}

// Inline-comment tier badge, derived from the narrator's row label
// (`B1`, `F2`, `O3`, `Q1`, `I1`). Null when the comment carries no
// recognizable id — the body posts without a badge rather than
// guessing a tier. The label/color mapping matches the findings
// table badges in summary_format.ts (TIER_LABELS / TIER_COLORS).
export const ID_PREFIX_TO_TIER: Record<string, string> = {
  B: "blocking",
  F: "follow-up",
  O: "optional",
  Q: "inquiry",
  I: "info",
};

export const TIER_LABELS: Record<string, string> = {
  blocking: "Blocking",
  "follow-up": "Follow-up",
  optional: "Optional",
  inquiry: "Inquiry",
  info: "Info",
};

export const TIER_COLORS: Record<string, string> = {
  blocking: "critical",
  "follow-up": "important",
  optional: "success",
  inquiry: "blueviolet",
  info: "information",
};

export function inlineTierBadge(narratorId: string | null | undefined): string | null {
  const m = /^([A-Za-z]+)-?(\d+)$/.exec((narratorId || "").trim());
  const prefix = m?.[1]?.toUpperCase();
  if (!prefix || !m?.[2]) return null;
  const tier = ID_PREFIX_TO_TIER[prefix];
  if (!tier) return null;
  const label = TIER_LABELS[tier];
  const color = TIER_COLORS[tier];
  if (!label || !color) return null;
  return badge(
    `${prefix}${m[2]} ${label}`,
    label,
    color,
    `${prefix}${m[2]} ${label}`,
  );
}
