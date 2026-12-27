// Post-time formatting for the review summary comment.
//
// The narrator writes a structured Markdown body (TL;DR, findings
// table, Non-Issues, does-well, verdict token). This module turns
// that body into what the author actually sees:
//
//   - the findings table becomes a two-column table — the id + tier
//     render as one joined badge image (a ButtonGroup), and the
//     summary plus the path:line share the finding cell, the
//     location as a sub line under the finding;
//   - the findings that could not be anchored get the same table
//     shape, with the path as the sub line (no line was resolved);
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

import {
  inlineTierBadge,
  tierGroupBadge,
  type ReviewVerdict,
} from "./badges.ts";
import { ALSO_FLAGGED_HEADING } from "./summary_reconcile.ts";
import { parseAlsoFlaggedRow, parseFindingsRow } from "./table_row.ts";
import { preExistingStampedIds } from "./preexisting.ts";
import { ancestorAttributedIds } from "./stack_ownership.ts";
import { stripLeadingChars, stripTrailingChars } from "./strings.ts";
import { packetProducedAnswer } from "./reading_coverage.ts";
import { lensContributed } from "./lens_telemetry.ts";
import type { Finding, Review, State } from "../types.ts";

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
    return stripTrailingChars(
      line
        .replace(EMOJI_RE, "")
        .replace(/(\S)[ \t]{2,}(\S)/g, "$1 $2"),
      " \t",
    );
  });
  return out.join("\n");
}

// --- findings table → presented table ------------------------------------

// The table header the narrator is contracted to write. A row
// outside this shape is left alone — the reconciler upstream
// guarantees the shape for rows it kept.
const ROW_HEADER_RE =
  /^\|\s*(?:ID|Id|id)\s*\|\s*(?:Tier|tier)\s*\|\s*(?:File|file)\s*[:：]\s*(?:Line|line)\s*\|\s*(?:Summary|summary|Issue|issue)\s*\|/;

// The presented table has two columns: the joined id+tier badge,
// and the finding (with the location as its sub line).
const PRESENTED_HEADER = ["| ID | Finding |", "| -- | ------- |"];

// The tier cell arrives with the narrator's emoji prefix; strip
// everything but the word.
function tierFromCell(cell: string): string {
  const m = /(Blocking|Follow-up|Optional|Inquiry|Info)/i.exec(cell || "");
  return m?.[1] ? m[1].toLowerCase() : "info";
}

// escapeCell keeps a cell from breaking the table: a pipe ends the
// cell, a newline ends the row. The narrator's own table cannot
// carry either, but the presented cell is assembled from parts and
// must not trust that.
function escapeCell(text: string): string {
  return text
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// location renders the path:line as the sub line under the finding
// in the same cell. The backticked shape is what the placement
// check (`dropUnreferencedPathLineRefs`) scans for, so a finding
// that lost its inline still loses its reference here.
function location(loc: string): string {
  const clean = loc.trim().replace(/^`|`$/g, "");
  if (!clean) return "";
  return `<br><sub>\`${clean}\`</sub>`;
}

// renderPresentedRow assembles one row of a presented table: the
// identity cell (a badge image, or plain text), the bold finding,
// and the location as the sub line under it. The anchored and
// unanchored tables share this one builder so a change to the
// presented shape cannot be hand-synced in two places. Where their
// contracts differ, the call site decides:
//
//   - empty body → the anchored table DROPS the row (the narrator
//     never writes an empty summary cell; an empty row is a parse
//     artifact), the unanchored table keeps it with an em dash (the
//     fold invariant is that every comment lands, and the id and
//     path still identify the finding).
function renderPresentedRow(
  identity: string,
  body: string,
  pathLine: string,
  emptyBody: "drop" | "placeholder",
  verification?: Finding["verification"],
): string | null {
  const text = escapeCell(body);
  if (!text && emptyBody === "drop") return null;
  const main = text ? `**${text}**` : "—";
  return `| ${identity} | ${main}${location(pathLine)}${verificationLine(verification)} |`;
}

// verificationLine renders a finding's BOOP-320 receipt as the sub
// line under its summary, beside the location: the status is
// runner-controlled, the description is the expert's one line, so
// only the description needs cell escaping. The unverified status
// renders as "not confirmed": the raw word reads as never checked,
// which is the different fact a finding with no receipt carries.
function verificationLine(verification: Finding["verification"]): string {
  if (!verification) return "";
  const description = verification.description
    ? ` — ${escapeCell(verification.description)}`
    : "";
  const status = verification.status === "confirmed" ? "confirmed" : "not confirmed";
  return `<br><sub>verification: ${status}${description}</sub>`;
}

// receiptById resolves a finding's verification receipt by its
// canonical id. The unanchored and also-flagged tables carry
// canonical ids; the Findings table carries narrator ids (B1, F1,
// …), which resolve positionally through indexByNarratorId instead.
function receiptById(
  findings: Array<Finding> | null | undefined,
  id: string,
): Finding["verification"] {
  if (!id || !findings) return undefined;
  const wanted = id.trim().toUpperCase();
  return findings.find((f) => f?.id?.toUpperCase() === wanted)?.verification;
}

function renderFindingRow(
  id: string,
  tier: string,
  pathLine: string,
  summary: string,
  verification?: Finding["verification"],
): string | null {
  const badge = tierGroupBadge(id, tier);
  if (!badge) return null;
  return renderPresentedRow(badge, summary, pathLine, "drop", verification);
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

// --- merge signal ---------------------------------------------------------
//
// The merge signal answers one question: is this change safe to merge
// against its intended behavior? Two outputs answer it, and both derive
// from the same open-blocking count, so the badge and the verdict cannot
// disagree:
//
//   confidence → high | medium | low   the merge-readiness badge
//   verdict    → approved | commented | changes-requested
//
// Only an open blocking finding changes the answer. Follow-ups and
// optionals are listed for the author and never move either output.
// Coverage decides the rest: a review that could not cover the change is
// low, and one that covered it in part is medium.
//
// A verified non-issue is a passed check, never a defect, so it never
// counts here even when the expert stamped it blocking. A carried
// blocking finding is one the last review raised that the current head
// still has open; it counts unless a current blocking finding already
// sits on the same path.
//
// A finding the pre-existing gate stamped (BOOP-471) is excluded. The
// gate moves it to the labeled "Pre-existing code" note and withholds
// its inline; counting it here would hold the verdict on a finding the
// author was told is not a finding for this diff. The gate states the
// limitation itself (the PR may still worsen unchanged code), so the
// summary keeps the note visible. A carried blocker at the same
// coordinate, or carrying the same snippet, is excluded too: it is the
// same concern the gate already demoted.

export type ReviewCoverage = "complete" | "partial" | "failed";

// The fields coverage reads. A narrow input keeps the coupling explicit
// and lets a test build a fixture without casting a whole State.
export type ReviewCoverageInput = Pick<
  State,
  | "narrateFailed"
  | "failedExperts"
  | "findings"
  | "chunkCoverage"
  | "classifierDegraded"
  | "selectionDegradedReason"
  | "severityClaimDegraded"
  | "packetResults"
  | "coverageReport"
  | "lensTelemetry"
>;

// openBlockingCount is the one owner of "how many blockers are open".
// Both the confidence and the verdict read it. `carried` and
// `excludeIds` are required: a caller that omits the carried list
// would silently drop an open blocker and approve the PR.
export function openBlockingCount(
  findings: Array<Pick<Finding, "id" | "severity" | "kind" | "path">>,
  carried: Array<Pick<Finding, "path">>,
  excludeIds: ReadonlySet<string>,
): number {
  const current = (findings || []).filter(
    (f) =>
      !!f &&
      f.kind !== "non-issue" &&
      (f.severity || "info") === "blocking" &&
      !excludeIds.has(f.id),
  );
  // Dedupe a re-raised blocker by path: the same concern may move
  // lines, and counting it twice would inflate the number without
  // changing the verdict. signalBlockers owns the finer coordinate
  // match against pre-existing findings.
  const coveredPaths = new Set(current.map((f) => f.path ?? ""));
  const uncovered = (carried || []).filter((c) => !coveredPaths.has(c.path ?? ""));
  return current.length + uncovered.length;
}

// coordinateKey is the one spelling of a finding's location. The
// stamped-set match and the carried filter both use it, so the rule
// cannot drift between them.
function coordinateKey(f: Pick<Finding, "path" | "line">): string {
  return `${f.path ?? ""}:${f.line ?? ""}`;
}

// sameConcern reports whether a carried blocker and a stamped finding
// are the same concern. The path must match: an unrelated stamped
// finding elsewhere in the file must not clear an open blocker. The
// line may move between reviews (the prior-findings classifier
// re-anchors a snippet), so an equal snippet is the second signal.
function sameConcern(
  carried: Pick<Finding, "path" | "line" | "snippet">,
  stamped: Pick<Finding, "path" | "line" | "snippet">,
): boolean {
  if ((carried.path ?? "") !== (stamped.path ?? "")) return false;
  if (coordinateKey(carried) === coordinateKey(stamped)) return true;
  const a = (carried.snippet ?? "").trim();
  const b = (stamped.snippet ?? "").trim();
  return a !== "" && a === b;
}

// signalBlockers is the merge signal's one read of the run's state:
// the ids the pre-existing gate demoted, and the carried blockers that
// are not the same concern as a demoted finding. Both the narrate-stage
// write and the summary-stage derivation call it.
export function signalBlockers(state: State): {
  excludeIds: ReadonlySet<string>;
  carried: Array<Pick<Finding, "path" | "line" | "title">>;
} {
  const preExistingIds = preExistingStampedIds(state.findings);
  const ancestorIds = ancestorAttributedIds(state.findings);
  const excludeIds = new Set([...preExistingIds, ...ancestorIds]);
  const stamped = (state.findings || []).filter((f) => preExistingIds.has(f.id));
  const carried = carriedBlockingFindings(state.priorFindings).filter(
    (c) => !stamped.some((f) => sameConcern(c, f)),
  );
  return { excludeIds, carried };
}

// carriedBlockingFindings selects the prior findings that still block:
// the ones the last review raised as blocking and the current head has
// not fixed. A fixed finding is terminal; a not-verifiable one carries
// as a note and never blocks (it could not be checked, so it is not
// evidence of a defect). Module-internal: signalBlockers is the one
// public read.
function carriedBlockingFindings<
  T extends Pick<Finding, "severity" | "path"> & { status: string },
>(prior: T[] | null | undefined): T[] {
  return (prior || []).filter(
    (p) => p.status === "still-open" && (p.severity || "info") === "blocking",
  );
}

// deriveReviewCoverage reads what the run recorded about its own reach
// and returns the coverage the merge signal is built on. It never reads
// the narrator's CONFIDENCE line: that line is a model guess, and the
// badge has to reflect what the run actually covered.
//
//   failed   the narrator fell back, no chunk ran, an expert failed
//            and nothing was reported back, or a packet went
//            unanswered and nothing was reported back (the QUB-1
//            contract: an audit with no findings and a hole in it
//            is never an approval)
//   partial  an expert failed but findings came back, a packet went
//            unanswered but findings came back, owned ranges went
//            unread, a chunk failed or was never reached, the
//            change set was not chunked, an expert's answer came
//            from the step-cap forced final turn, or
//            classification/selection degraded
//   complete none of the above
//
// Packet input (decision B + partial-read (i)): a unit is unanswered
// when its packet produced no usable answer — failed, malformed, a
// non-empty reason, or no record at all — judged by the one
// definition in reading_coverage.ts (`packetProducedAnswer`), plus
// the coverage report's units, whose `answered` flag is that same
// predicate applied per plan packet (it also catches a packet with
// no record). Malformed packets are deliberately NOT promoted into
// `failedExperts`; they count here and only here. Unread owned
// ranges (`coverageReport.unreadRanges`) cap an otherwise answered
// run at partial. Both fields are absent on fallback/no-plan runs,
// where this derivation is exactly the pre-packet one. The narrate
// stage builds `coverageReport` before `writeNarrateMergeSignal`
// runs, and the summary stage derives after narrate, so both call
// sites read the same packet facts.
export function deriveReviewCoverage(state: ReviewCoverageInput): ReviewCoverage {
  if (state.narrateFailed) return "failed";
  const failedExperts = state.failedExperts?.length ?? 0;
  // Any non-non-issue finding counts as reported work, including a
  // follow-up: the expert returned a finding, so the audit did not come
  // back empty.
  const reportedFindings = (state.findings || []).filter(
    (f) => f?.kind !== "non-issue",
  ).length;
  if (failedExperts > 0 && reportedFindings === 0) return "failed";
  // B: an unanswered packet is a hole in the audit, exactly as a
  // failed expert is — failed when nothing was reported back,
  // partial when findings came back. `failedExperts` is untouched:
  // malformed packets never enter it (packet dispatch maps only
  // thrown pool failures there).
  const unansweredPacket =
    (state.packetResults || []).some(
      (result) => !packetProducedAnswer(result),
    ) ||
    (state.coverageReport?.units || []).some((unit) => !unit.answered);
  if (unansweredPacket && reportedFindings === 0) return "failed";
  const chunks = state.chunkCoverage;
  if (chunks && "skipped" in chunks) return "partial";
  if (chunks) {
    if (chunks.chunksRun === 0) return "failed";
    if (
      chunks.chunksFailed > 0 ||
      chunks.uncoveredPaths.length > 0 ||
      (chunks.unreachedChunks?.length ?? 0) > 0
    ) {
      return "partial";
    }
  }
  if (
    failedExperts > 0 ||
    unansweredPacket ||
    // B+(i): answered-but-incomplete — owned ranges no unit read cap
    // the run at partial (medium/commented), never an approval.
    // Absent on fallback runs, where the length reads as 0.
    (state.coverageReport?.unreadRanges?.length ?? 0) > 0 ||
    // A lens salvaged by the step-cap forced final turn answered
    // from the findings reached before the cap. It contributed, so
    // it is not a failed expert — but its coverage is partial by
    // construction and must not read as a clean complete pass.
    (state.lensTelemetry || []).some(
      (row) => lensContributed(row) && row.partial === true,
    ) ||
    state.classifierDegraded ||
    state.selectionDegradedReason ||
    // BOOP-80: the TL;DR severity gate could not reconcile a claim with
    // the ledger. The summary still posts, but the run did not fully
    // present what the ledger records; it must not read as a clean
    // high-confidence approval on coverage alone.
    state.severityClaimDegraded
  ) {
    return "partial";
  }
  return "complete";
}

// writeNarrateMergeSignal writes the derived confidence onto the review
// for the status checklist's write row (landed at ste-lint). The summary
// stage re-derives the posted signal from the final state and is the
// authority; the two can differ if findings or coverage change after
// this stage, and the posted value wins.
export function writeNarrateMergeSignal(state: State): void {
  if (!state.review) return;
  const { excludeIds, carried } = signalBlockers(state);
  const confidence = computeReviewConfidence({
    coverage: deriveReviewCoverage(state),
    openBlocking: openBlockingCount(state.findings || [], carried, excludeIds),
  });
  state.review = { ...state.review, confidence };
}

export function computeReviewConfidence(input: {
  coverage: ReviewCoverage;
  openBlocking: number;
}): Review["confidence"] {
  if (input.coverage === "failed" || input.openBlocking > 0) return "low";
  if (input.coverage === "partial") return "medium";
  return "high";
}

// computeReviewVerdict maps the merge signal onto the posted verdict.
// A low confidence is never an approval (QUB-1), and a medium one is
// not yet one: it comments. `carried` and `excludeIds` are required for
// the same reason as openBlockingCount: an omitted carried list must
// not approve an open blocker.
export function computeReviewVerdict(input: {
  findings: Array<Pick<Finding, "id" | "severity" | "kind" | "path">>;
  carried: Array<Pick<Finding, "path">>;
  excludeIds: ReadonlySet<string>;
  confidence: Review["confidence"];
}): ReviewVerdict {
  if (input.confidence === "low") return "changes-requested";
  if (openBlockingCount(input.findings, input.carried, input.excludeIds) > 0) {
    return "changes-requested";
  }
  if (input.confidence === "medium") return "commented";
  return "approved";
}

// --- convergence block ----------------------------------------------------

export type PriorDelta = {
  total: number;
  fixed: number;
  stillOpen: number;
  notVerifiable: number;
};

// renderConvergenceBlock states what moved since the last review, so
// each round shows progress instead of a fresh list. The carried
// blockers are named here because the findings table does not render
// them: a blocker that holds the verdict must stay visible in the body.
// Null on a first review, where there is no prior to compare against.
export function renderConvergenceBlock(
  delta: PriorDelta | null | undefined,
  carried: Array<Pick<Finding, "path" | "title">>,
): string | null {
  if (!delta || delta.total === 0) return null;
  const parts = [`${delta.fixed} fixed`, `${delta.stillOpen} still open`];
  if (delta.notVerifiable > 0) parts.push(`${delta.notVerifiable} not verifiable`);
  const lines = [`**Since the last review:** ${parts.join(", ")}.`];
  if (carried.length > 0) {
    lines.push("", "**Open blocking, carried from the last review:**", "");
    for (const c of carried) {
      const where = (c.path || "").replace(/`/g, "");
      lines.push(`- ${escapeCell(c.title || "(untitled)")} (\`${where}\`)`);
    }
  }
  return lines.join("\n");
}

// --- section surgery ------------------------------------------------------

type Section = { heading: string; lines: string[] };

// sectionHeading returns the text after a `## ` heading marker, or null
// when the line is not a level-2 heading. A scan keeps the analyzer from
// reading the capture as a backtracking path.
function sectionHeading(line: string): string | null {
  if (!line.startsWith("##")) return null;
  const separator = line[2];
  if (separator !== " " && separator !== "\t") return null;
  const heading = line.slice(2).trim();
  return heading || null;
}

// splitSections slices a Markdown body into its `##` sections. The
// preamble (before the first heading) and any trailing content ride
// with the sections list so reordering cannot drop them.
function splitSections(body: string): { preamble: string[]; sections: Section[] } {
  const lines = body.split("\n");
  const preamble: string[] = [];
  const sections: Section[] = [];
  let current: Section | null = null;
  for (const line of lines) {
    const heading = sectionHeading(line);
    if (heading) {
      current = { heading, lines: [line] };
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
    const text = s.lines.join("\n").replace(/^\n+/, "").trimEnd();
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
    .trimEnd();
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

// formatReviewAndVerdict renders the presented summary and derives the
// merge signal (confidence and verdict) in one pass. The narrator's
// own CONFIDENCE line and verdict token are not inputs: the runner owns
// both outputs, so they cannot drift from the findings and coverage.
// One entry point so the summary stage cannot format the body and
// forget the signal.
export function formatReviewAndVerdict(
  summary: string,
  findings: Array<Finding> | null | undefined,
  input: {
    coverage: ReviewCoverage;
    carried: Array<Pick<Finding, "path">>;
    excludeIds: ReadonlySet<string>;
  },
): {
  summary: string;
  confidence: Review["confidence"];
  verdict: ReviewVerdict;
  openBlocking: number;
} {
  const formatted = formatReviewComment(extractVerdictToken(summary || "").body, findings);
  const openBlocking = openBlockingCount(
    findings || [],
    input.carried,
    input.excludeIds,
  );
  const confidence = computeReviewConfidence({
    coverage: input.coverage,
    openBlocking,
  });
  const verdict = computeReviewVerdict({
    findings: findings || [],
    carried: input.carried,
    excludeIds: input.excludeIds,
    confidence,
  });
  return { summary: formatted, confidence, verdict, openBlocking };
}

// formatReviewComment renders the presented form of the summary:
// findings as a two-column table, Non-Issues collapsed after the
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

  // 2. Findings table → presented table. Only rewrite the section
  //    when at least one row parses; a table the reconciler left
  //    empty stays as-is rather than being silently deleted.
  body = rewriteFindingsSection(body, findings);

  // 2b. The "Also flagged (not inlined)" overflow section (BOOP-82)
  //     gets the same presented table shape: badge identity, bold
  //     finding, location sub line.
  body = rewriteAlsoFlaggedSection(body, findings);

  // 3. The findings that could not be anchored get the same table
  //    shape (the narrate stage appended them as bullets).
  body = rewriteUnanchoredSection(body, findings);

  // 4. Move Non-Issues after "What this PR does well" and collapse.
  body = moveAndCollapseNonIssues(body);

  // 5. Emoji scrub (fence-aware).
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
    const cells = parseFindingsRow(line);
    if (!cells) continue;
    rowsSeen++;
    const id = cells.id;
    const tier = tierFromCell(cells.tierCell);
    const pathLine = `${cells.path}${cells.line ? `:${cells.line}` : ""}`.trim();
    const summaryCell = cells.summary.trim();
    if (!summaryCell || summaryCell === "—") continue;
    const fallback = canonical.get(id.toUpperCase());
    const loc = pathLine || (fallback ? `${fallback.path}:${fallback.line}` : "");
    const row = renderFindingRow(
      id,
      tier,
      loc,
      summaryCell,
      receiptById(findings, id) ?? fallback?.verification,
    );
    if (row) rendered.push(row);
  }
  if (rowsSeen === 0 || rendered.length === 0) return body;
  // Keep the section heading; replace only the table rows.
  const heading = section.lines[0] ?? "## Findings";
  section.lines = [heading, "", ...PRESENTED_HEADER, ...rendered];
  return joinSections(preamble, sections);
}

// --- unanchored findings → the same table shape --------------------------

// unanchoredBullet is the bullet the narrate stage appends for a
// finding it could not anchor (foldUnanchoredIntoSummary in
// workflow.ts calls this). The builder and the presented-form parser
// below live in the same module so the bullet grammar has one owner:
// a change to one fails the other's tests in the same file, instead
// of silently reverting the section to a raw list.
export function unanchoredBullet(
  id: string | null | undefined,
  path: string,
  body: string,
): string {
  const idPart = id ? `\`${id}\` ` : "";
  const pathPart = path ? `(${path}) ` : "";
  return `- ${idPart}${pathPart}${body}`;
}

// The narrate stage appends the findings it could not anchor as
// bullets. Two shapes are conforming, both written by
// unanchoredBullet:
//
//   - `ID` (path) body   — the comment carried a narrator id
//   - (path) body        — no narrator id; the runner still writes it
//
// The presented form is the same two-column table the anchored
// findings use, with the path as the sub line (no line was resolved,
// so there is none to show). Anything else — a prose bullet — bails
// the rewrite: a half-rendered table is worse than the list.
const UNANCHORED_HEADING_RE = /^Findings without a resolved anchor$/i;

const UNANCHORED_ID_RE = /^`([^`]+)`\s+/;
const UNANCHORED_PATH_RE = /^\(([^)]*)\)\s?/;

// unanchoredBulletBody returns the text after a `- ` bullet marker, or
// null when the line is not a bullet. A scanner keeps the capture path
// out of the analyzer's backtracking rule.
function unanchoredBulletBody(line: string): string | null {
  if (!line.startsWith("-")) return null;
  const afterDash = line.slice(1);
  const body = stripLeadingChars(afterDash, " \t");
  return body.length === afterDash.length ? null : body;
}

// The parenthesized group is a location only when it looks like a
// repo path: a directory separator, or a file extension. Git paths
// carry spaces, so the group allows them; prose parentheticals
// ("(nit) rename the flag") fail the check and stay in the body
// cell. A root-level file with no extension (Dockerfile) is the
// known miss — the bullet then bails and the section stays a list,
// which loses nothing.
function looksLikePath(s: string): boolean {
  return /[/]/.test(s) || /\.[A-Za-z0-9]{1,12}$/.test(s);
}

// rewriteUnanchoredSection renders the unanchored findings as a
// table. A bullet that is not one of the fold's two shapes bails the
// whole section, so prose is never turned into invented rows.
function rewriteUnanchoredSection(
  body: string,
  findings: Array<Finding> | null | undefined,
): string {
  const { preamble, sections } = splitSections(body);
  const idx = sections.findIndex((s) => UNANCHORED_HEADING_RE.test(s.heading));
  const section = idx >= 0 ? sections[idx] : undefined;
  if (!section) return body;

  const parsed: Array<{ id: string; path: string; body: string }> = [];
  for (const line of section.lines) {
    const bulletBody = unanchoredBulletBody(line);
    if (bulletBody === null) continue;
    let id = "";
    let remainder = bulletBody;
    const idMatch = UNANCHORED_ID_RE.exec(remainder);
    if (idMatch) {
      id = (idMatch[1] || "").trim();
      remainder = remainder.slice(idMatch[0].length);
    }
    let path = "";
    const pathMatch = UNANCHORED_PATH_RE.exec(remainder);
    if (pathMatch && looksLikePath(pathMatch[1] || "")) {
      path = (pathMatch[1] || "").trim();
      remainder = remainder.slice(pathMatch[0].length);
    }
    // No id and no path: the runner did not write this bullet.
    if (!id && !path) return body;
    parsed.push({ id, path, body: remainder });
  }
  if (parsed.length === 0) return body;

  const rendered: string[] = [];
  for (const row of parsed) {
    const badge = inlineTierBadge(row.id);
    // A missing narrator id is not a tier to guess: the identity cell
    // says so in plain text. The wording differs from the body's em
    // dash so a reader can tell which field is missing.
    const identity = badge || (row.id ? escapeCell(row.id) : "(no id)");
    const renderedRow = renderPresentedRow(
      identity,
      row.body,
      row.path,
      "placeholder",
      receiptById(findings, row.id),
    );
    if (renderedRow) rendered.push(renderedRow);
  }
  if (rendered.length === 0) return body;

  // Keep the heading and the prose under it; replace the bullets.
  const out: string[] = [];
  for (const line of section.lines) {
    if (/^\s*-\s+/.test(line)) continue;
    out.push(line);
  }
  // Drop the trailing blank lines the bullet list left behind, then
  // open one blank line before the table — GFM only starts a table
  // when its header row begins a new block.
  while (out.length > 0 && !out[out.length - 1]!.trim()) out.pop();
  section.lines = [...out, "", ...PRESENTED_HEADER, ...rendered];
  return joinSections(preamble, sections);
}

// --- Also flagged (not inlined) → the same table shape (BOOP-82) ---------

// The section heading the narrate stage writes. The regex derives from
// the shared constant (summary_reconcile.ts owns the spelling; the
// placement check's exemption reads the same import), so the writer,
// the exemption, and this rewrite agree on ONE string — exactly, at
// every case. A narrator-hallucinated heading that varies the case is
// narrator prose, not runner-owned: it is not formatted here and not
// exempted there, so its unreferenced path:line references get the
// same strip every other narrator prose gets (PR #744 re-review, F1).
const ALSO_FLAGGED_HEADING_RE = new RegExp(
  `^${ALSO_FLAGGED_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
);

// The section's raw row grammar. The id cell is permissive — a
// canonical Finding.id is expert-minted ("api-1s-deadline"), not the
// narrator's `F2` shape — and the tier cell is the plain word (the
// runner wrote it; postReview strips emoji anyway). The location cell
// is the backticked path:line, or the `no anchor` token when the
// finding has none.
// rewriteAlsoFlaggedSection renders the overflow rows in the same
// presented shape as the Findings and unanchored tables (two columns:
// joined badge, finding with the location sub line). The identity cell
// badges only when the id fits the narrator shape — a canonical id
// renders as plain text, the fold table's rule. The runner owns every
// row and the section exists to make invisible findings visible, so an
// empty title renders as an em dash rather than dropping the row, and
// a row that fails to parse bails the whole rewrite: a half-rendered
// table is worse than the raw one.
function rewriteAlsoFlaggedSection(
  body: string,
  findings: Array<Finding> | null | undefined,
): string {
  const { preamble, sections } = splitSections(body);
  const idx = sections.findIndex((s) => ALSO_FLAGGED_HEADING_RE.test(s.heading));
  const section = idx >= 0 ? sections[idx] : undefined;
  if (!section) return body;

  // Split the section into prose before the table, the table's own
  // lines, and prose after it. The bundle pointer must stay BELOW the
  // rows it describes, so the after-prose re-appends in place instead
  // of riding up with the heading prose when the table is rewritten
  // (PR #744 review, O1).
  let firstTableAt = -1;
  let lastTableAt = -1;
  for (let i = 0; i < section.lines.length; i += 1) {
    if (/^\|/.test(section.lines[i] ?? "")) {
      if (firstTableAt < 0) firstTableAt = i;
      lastTableAt = i;
    }
  }
  if (firstTableAt < 0) return body;
  const before = section.lines.slice(0, firstTableAt);
  const after = section.lines.slice(lastTableAt + 1);

  const rendered: string[] = [];
  let rowsSeen = 0;
  for (const line of section.lines.slice(firstTableAt, lastTableAt + 1)) {
    if (/^\|\s*ID\s*\|/i.test(line)) continue;
    if (/^\|[\s-:|]+\|\s*$/.test(line)) continue;
    const cells = parseAlsoFlaggedRow(line);
    // The runner owns every row and the section exists to make
    // invisible findings visible: a row the grammar cannot read means
    // a builder/grammar drift, and skipping it would silently drop a
    // finding from the presented table. Bail the whole rewrite and
    // ship the raw section instead.
    if (!cells) return body;
    rowsSeen++;
    const id = cells.id;
    const tier = cells.tier.toLowerCase();
    const loc = cells.location;
    // The raw builder escaped pipes for the table; unescape before the
    // presented row re-escapes, so a title carrying `a | b` does not
    // ship a doubled backslash.
    const title = cells.title.replace(/\\\|/g, "|");
    const badge = inlineTierBadge(id);
    const identity = badge || (id ? escapeCell(id) : "(no id)");
    const row = renderPresentedRow(
      identity,
      title,
      loc,
      "placeholder",
      receiptById(findings, id),
    );
    if (row) rendered.push(row);
  }
  if (rowsSeen === 0 || rendered.length === 0) return body;

  while (before.length > 0 && !before[before.length - 1]!.trim()) before.pop();
  section.lines = [...before, "", ...PRESENTED_HEADER, ...rendered, ...after];
  return joinSections(preamble, sections);
}

// CanonicalFindingRef is what the narrator-id fallback carries for
// one finding: where it anchored, and its verification receipt when
// it has one.
type CanonicalFindingRef = {
  path: string;
  line: number;
  verification?: Finding["verification"];
};

function indexByNarratorId(
  findings: Array<Finding>,
): Map<string, CanonicalFindingRef> {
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
  const out = new Map<string, CanonicalFindingRef>();
  for (const [prefix, tier] of Object.entries(prefixToTier)) {
    const list = bySeverity[tier] || [];
    list.forEach((f, i) => {
      out.set(`${prefix}${i + 1}`, {
        path: f.path as string,
        line: f.line as number,
        ...(f.verification ? { verification: f.verification } : {}),
      });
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
