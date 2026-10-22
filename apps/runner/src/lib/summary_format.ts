// Post-time formatting for the review summary comment.
//
// The narrator writes a structured Markdown body (TL;DR, findings
// table, Non-Issues, does-well, verdict token). This module turns
// that body into what the author actually sees:
//
//   - the findings table becomes a list — the id + tier render as
//     a badge image, the summary is the main line, the path:line
//     the sub line;
//   - Non-Issues moves after "What this PR does well" and collapses
//     into a <details> block;
//   - the closing verdict token is stripped (the runner renders the
//     verdict as a badge next to the confidence badge instead);
//   - emoji is stripped outside code fences.
//
// Formatting runs LAST, after reconciliation, attribution, the
// unanchored-finding fold, and the STE polish loop: everything
// upstream reads and patches the TABLE form; this module owns the
// PRESENTED form. The path:line sub lines keep the same
// backticked shape the placement check (`dropUnreferencedPathLineRefs`)
// scans for, so a finding that lost its inline still loses its
// reference here.

import { badge, TIER_COLORS, TIER_LABELS, type ReviewVerdict } from "./badges.ts";
import type { Finding } from "../types.ts";

export type { ReviewVerdict };

// stripEmojiFromProse removes emoji from comment text, leaving code
// fences untouched. Arrows (`→`, U+2192) are deliberately NOT emoji:
// the findings prose uses them for renames, so the 2190–21FF block is
// excluded. © / ® / ™ survive too — they are text, not decoration.
const EMOJI_CODEPOINTS =
  "[\u{1F000}-\u{1FAFF}\u{1FB00}-\u{1FBFF}]" +
  "|[\u{2600}-\u{27BF}]" +
  "|[\u{2B00}-\u{2BFF}]" +
  "|[\u{FE00}-\u{FE0F}]" +
  "|[\u{1F1E6}-\u{1F1FF}]" +
  "|[\u{2300}-\u{23FF}]" +
  "|[\u{2934}\u{2935}\u{3030}\u{303D}\u{3297}\u{3299}]" +
  "|\u{200D}";

const EMOJI_RE = new RegExp(EMOJI_CODEPOINTS, "gu");

export function stripEmojiFromProse(text: string): string {
  if (!text) return text || "";
  const lines = text.split("\n");
  let inFence = false;
  const out = lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    // Trailing spaces only for the leading edge — list continuation
    // lines carry leading indentation that must survive. Mid-line
    // doubles left by a removed emoji collapse to one space.
    return line
      .replace(EMOJI_RE, "")
      .replace(/(\S)[ \t]{2,}(\S)/g, "$1 $2")
      .replace(/[ \t]+$/, "");
  });
  return out.join("\n");
}

// --- findings table → badge list ----------------------------------------

// The table header the narrator is contracted to write. A row
// outside this shape is left alone — the reconciler upstream
// guarantees the shape for rows it kept.
const ROW_HEADER_RE =
  /^\|\s*(?:ID|Id|id)\s*\|\s*(?:Tier|tier)\s*\|\s*(?:File|file)\s*[:：]\s*(?:Line|line)\s*\|\s*(?:Summary|summary|Issue|issue)\s*\|/;

const ROW_RE =
  /^\|\s*([A-Za-z]+)(\d+)\s*\|\s*([^|]+?)\s*\|\s*`?([^|`]*?)(?::(\d+))?`?\s*\|\s*(.+?)\s*\|\s*$/;

// The tier cell arrives with the narrator's emoji prefix; strip
// everything but the word.
function tierFromCell(cell: string): string {
  const m = /(Blocking|Follow-up|Optional|Inquiry|Info)/i.exec(cell || "");
  return m?.[1] ? m[1].toLowerCase() : "info";
}

function renderFindingRow(
  id: string,
  tier: string,
  pathLine: string,
  summary: string,
): string | null {
  const color = TIER_COLORS[tier];
  const label = TIER_LABELS[tier];
  if (!color || !label) return null;
  const main = summary.trim().replace(/\s*\|\s*$/, "");
  if (!main) return null;
  const lines = [
    `- ${badge(id ? `${id} ${label}` : label, label, color, id ? `${id} ${label}` : label)} **${main}**`,
  ];
  const loc = pathLine.trim().replace(/^`|`$/g, "");
  if (loc) lines.push(`  <sub>\`${loc}\`</sub>`);
  return lines.join("\n");
}

// --- verdict -------------------------------------------------------------

const VERDICT_TOKENS: Array<{ token: string; verdict: ReviewVerdict }> = [
  { token: "Changes requested", verdict: "changes-requested" },
  { token: "Approving", verdict: "approved" },
  { token: "Commented", verdict: "commented" },
];

// extractVerdictToken finds the narrator's closing token line and
// removes it. Returns the body without the token plus the verdict it
// named (null when no token was present). The token is matched on a
// standalone line only — prose that merely mentions "Approving" is
// left alone.
export function extractVerdictToken(
  body: string,
): { body: string; verdict: ReviewVerdict | null } {
  const lines = body.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] || "").trim();
    const hit = VERDICT_TOKENS.find((v) => v.token === trimmed);
    if (!hit) continue;
    lines.splice(i, 1);
    return { body: lines.join("\n").trimEnd(), verdict: hit.verdict };
  }
  return { body, verdict: null };
}

// computeReviewVerdict derives the merge-signal verdict from the
// run's own facts. The narrator's token (when it exists) is a
// fallback for the placeholder paths that carry no findings, never
// the authority: a tier mix the token disagrees with is a narrator
// mistake, and the runner side is the one that must stay honest.
//
//   low confidence  → changes requested (a degraded run is never an
//                     approval, the QUB-1 contract)
//   any blocking    → changes requested
//   any follow-up   → commented
//   high, neither   → approved
export function computeReviewVerdict(input: {
  findings: Array<Pick<Finding, "severity">>;
  confidence: string;
  tokenVerdict?: ReviewVerdict | null;
}): ReviewVerdict {
  const has = (sev: string): boolean =>
    (input.findings || []).some((f) => (f.severity || "info") === sev);
  if (input.confidence === "low" || has("blocking")) return "changes-requested";
  if (has("follow-up") || input.confidence === "medium") return "commented";
  if (input.confidence === "high") return "approved";
  return input.tokenVerdict || "commented";
}

// --- section surgery ------------------------------------------------------

type Section = { heading: string; lines: string[] };

// splitSections slices a Markdown body into its `##` sections. The
// preamble (before the first heading) and any trailing content ride
// with the sections list so reordering cannot drop them.
function splitSections(body: string): { preamble: string[]; sections: Section[] } {
  const lines = body.split("\n");
  const preamble: string[] = [];
  const sections: Section[] = [];
  let current: Section | null = null;
  for (const line of lines) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m?.[1] && m[1].trim() !== "") {
      current = { heading: m[1].trim(), lines: [line] };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  return { preamble, sections };
}

function joinSections(preamble: string[], sections: Section[]): string {
  const parts: string[] = [];
  const pre = preamble.join("\n").trim();
  if (pre) parts.push(pre);
  for (const s of sections) {
    const text = s.lines.join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
    if (text) parts.push(text);
  }
  return parts.join("\n\n");
}

const NON_ISSUES_RE = /^Non-issues\b/i;
const DOES_WELL_RE = /^What this PR does well\b/i;

// collapseNonIssues wraps the section's content in a <details> block.
function collapseNonIssues(section: Section): string {
  const content = section.lines
    .slice(1)
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\s+$/, "");
  if (!content) return "";
  return [
    "<details>",
    "<summary>Non-Issues (explicitly verified)</summary>",
    "",
    content,
    "",
    "</details>",
  ].join("\n");
}

// formatReviewAndVerdict renders the presented summary and derives
// the merge-signal verdict in one pass (the token strip feeds the
// verdict fallback). One entry point so the summary stage cannot
// format the body and forget the verdict.
export function formatReviewAndVerdict(
  summary: string,
  findings: Array<Finding> | null | undefined,
  confidence: string,
): { summary: string; verdict: ReviewVerdict } {
  const stripped = extractVerdictToken(summary || "");
  const formatted = formatReviewComment(stripped.body, findings);
  const verdict = computeReviewVerdict({
    findings: findings || [],
    confidence: confidence || "medium",
    tokenVerdict: stripped.verdict,
  });
  return { summary: formatted, verdict };
}

// formatReviewComment renders the presented form of the summary:
// findings as a badge list, Non-Issues collapsed after the
// does-well section, the verdict token stripped, emoji stripped.
// Bodies that carry no findings table (placeholder paths) pass
// through with only the token strip and emoji scrub applied.
export function formatReviewComment(
  summary: string,
  findings: Array<Finding> | null | undefined,
): string {
  let body = summary || "";
  if (!body.trim()) return body;

  // 1. Strip the verdict token; the runner renders the verdict as a
  //    badge next to the confidence badge.
  body = extractVerdictToken(body).body;

  // 2. Findings table → badge list. Only rewrite the section when at
  //    least one row parses; a table the reconciler left empty stays
  //    as-is rather than being silently deleted.
  body = rewriteFindingsSection(body, findings);

  // 3. Move Non-Issues after "What this PR does well" and collapse.
  body = moveAndCollapseNonIssues(body);

  // 4. Emoji scrub (fence-aware).
  body = stripEmojiFromProse(body);

  return body.trim();
}

function rewriteFindingsSection(
  body: string,
  findings: Array<Finding> | null | undefined,
): string {
  const { preamble, sections } = splitSections(body);
  const idx = sections.findIndex((s) => /^Findings$/i.test(s.heading));
  const section = idx >= 0 ? sections[idx] : undefined;
  if (!section) return body;
  // When a row's path:line cell is missing, fall back to the
  // canonical finding the row's id names — the same lookup the
  // reconciler performed upstream.
  const canonical = indexByNarratorId(findings || []);
  const rendered: string[] = [];
  let rowsSeen = 0;
  for (const line of section.lines) {
    if (ROW_HEADER_RE.test(line)) continue;
    if (/^\|[\s-:|]+\|\s*$/.test(line)) continue;
    const m = ROW_RE.exec(line);
    if (!m) continue;
    rowsSeen++;
    const id = `${m[1]}${m[2]}`;
    const tier = tierFromCell(m[3] || "");
    const pathLine = `${m[4] || ""}${m[5] ? `:${m[5]}` : ""}`.trim();
    const summaryCell = (m[6] || "").trim();
    if (!summaryCell || summaryCell === "—") continue;
    const fallback = canonical.get(id.toUpperCase());
    const loc = pathLine || (fallback ? `${fallback.path}:${fallback.line}` : "");
    const row = renderFindingRow(id, tier, loc, summaryCell);
    if (row) rendered.push(row);
  }
  if (rowsSeen === 0 || rendered.length === 0) return body;
  // Keep the section heading; replace only the table rows.
  const heading = section.lines[0] ?? "## Findings";
  section.lines = [heading, "", ...rendered];
  return joinSections(preamble, sections);
}

function indexByNarratorId(
  findings: Array<Finding>,
): Map<string, { path: string; line: number }> {
  const bySeverity: Record<string, Finding[]> = {};
  for (const f of findings || []) {
    if (!f || typeof f.path !== "string" || !Number.isInteger(f.line)) continue;
    const sev = f.severity || "info";
    (bySeverity[sev] = bySeverity[sev] || []).push(f);
  }
  const prefixToTier: Record<string, string> = {
    B: "blocking",
    F: "follow-up",
    O: "optional",
    I: "info",
  };
  const out = new Map<string, { path: string; line: number }>();
  for (const [prefix, tier] of Object.entries(prefixToTier)) {
    const list = bySeverity[tier] || [];
    list.forEach((f, i) => {
      out.set(`${prefix}${i + 1}`, { path: f.path as string, line: f.line as number });
    });
  }
  return out;
}

function moveAndCollapseNonIssues(body: string): string {
  const { preamble, sections } = splitSections(body);
  const niIdx = sections.findIndex((s) => NON_ISSUES_RE.test(s.heading));
  const niSection = niIdx >= 0 ? sections[niIdx] : undefined;
  if (!niSection) return body;
  const collapsed = collapseNonIssues(niSection);
  // Remove from its current position first; the insert index is
  // computed against the spliced list.
  sections.splice(niIdx, 1);
  if (!collapsed) return joinSections(preamble, sections);
  const wellIdx = sections.findIndex((s) => DOES_WELL_RE.test(s.heading));
  const insertAt = wellIdx >= 0 ? wellIdx + 1 : sections.length;
  sections.splice(insertAt, 0, { heading: "__collapsed__", lines: [collapsed] });
  return joinSections(preamble, sections);
}
