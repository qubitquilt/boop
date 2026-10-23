// Badge image markdown for the PR comment surface.
//
// The user-visible comments carry no emoji: tiers, verdict, and
// confidence render as GitHub badge images instead. shieldcn
// (shieldcn.dev) serves them — shadcn/ui-styled buttons, one
// surface per badge, a 24px (`size=xs`) row so the comment stays
// compact. GitHub's camo proxy caches the SVG, so the comment
// renders everywhere an external image renders.
//
// Every badge URL in the product is minted here. Swapping the
// source (self-hosted SVGs, different style) is a change to this
// one file, not to every renderer.

export const BADGE_BASE = "https://shieldcn.dev";

// Badge groups render several badges as one joined ButtonGroup-style
// image (`/group/{badge1}+{badge2}.svg`).
export const BADGE_GROUP_BASE = "https://shieldcn.dev/group";

// Every badge renders at the compact `xs` size (24px). The default
// (`sm`, 32px) makes a table row taller than the prose next to it.
const SIZE = "size=xs";

// shieldcn's path grammar is shields-compatible: `-` separates the
// segments, `--` is a literal dash inside one, `%20` is a space, and
// `__` is a literal underscore. The color is the LAST segment, the
// label is the FIRST, and everything between is the message.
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
  return `![${alt || `${label}: ${message}`}](${BADGE_BASE}/badge/${seg(label)}-${seg(message)}-${seg(color)}.svg?${SIZE})`;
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

// Tier badge, derived from the narrator's row label (`B1`, `F2`,
// `O3`, `Q1`, `I1`). Null when the comment carries no recognizable
// id — the body posts without a badge rather than guessing a tier.
// The label/color mapping matches the findings table badges in
// summary_format.ts (TIER_LABELS / TIER_COLORS).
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

// The colors are shieldcn's named colors. Two of them are spelled
// differently than shields.io spells them, and an unknown name
// resolves to NO color at all — the badge would silently render in
// the neutral default instead of the tier's hue.
export const TIER_COLORS: Record<string, string> = {
  blocking: "critical",
  "follow-up": "important",
  optional: "success",
  inquiry: "violet",
  info: "informational",
};

// The ID pill in a group. A group cannot carry per-segment colors
// (shieldcn paints every segment with the group's `?color=`), so the
// ID segment's own color is decoration — it only has to parse.
const ID_PILL_COLOR = "grey";

// tierGroupBadge renders the finding id and its tier as ONE joined
// image: the id pill next to the tier pill, the way a shadcn
// ButtonGroup reads. The group takes one color for both segments —
// the tier's — so the severity stays visible at a glance.
//
// Null when the tier is unknown: the caller renders the id as plain
// text rather than guessing a severity.
export function tierGroupBadge(
  id: string,
  tier: string,
): string | null {
  const label = TIER_LABELS[tier];
  const color = TIER_COLORS[tier];
  const badgeId = (id || "").trim();
  if (!badgeId || !label || !color) return null;
  const alt = `${badgeId} ${label}`;
  const url =
    `${BADGE_GROUP_BASE}/badge/${seg(badgeId)}-${seg(ID_PILL_COLOR)}` +
    `+badge/${seg(label)}-${seg(color)}.svg?${SIZE}&color=${encodeURIComponent(color)}`;
  return `![${alt}](${url})`;
}

// Inline-comment tier badge. The tier comes from the id prefix
// (`B1` → Blocking); the id and the tier render as one group image,
// the same chrome the findings table uses.
export function inlineTierBadge(narratorId: string | null | undefined): string | null {
  const m = /^([A-Za-z]+)-?(\d+)$/.exec((narratorId || "").trim());
  const prefix = m?.[1]?.toUpperCase();
  if (!prefix || !m?.[2]) return null;
  const tier = ID_PREFIX_TO_TIER[prefix];
  if (!tier) return null;
  return tierGroupBadge(`${prefix}${m[2]}`, tier);
}
