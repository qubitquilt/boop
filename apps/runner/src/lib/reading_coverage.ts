// BOOP-308: reading coverage for the diff the review was asked to cover.
//
// The kill filter already drops findings that point outside the diff,
// but nothing checked that an expert actually read the hunks it was
// asked to review. PullFrog's pre-flight nudge (competitive landscape
// §4.6, P5) tracks which ranges the agent read and nudges once at the
// first submission.
//
// BoopPr's agents read through the tools in `tools.ts`:
//   - `read_file` marks one path as read,
//   - `git_diff` with a path marks that path, and without a path marks
//     the whole changed set.
// `run_command` may read files too, but a shell command's file reads
// are not observable without a syscall trace, so coverage is
// deliberately best-effort. The nudge is honest about what it knows:
// it names the reviewed paths no tool touched.
//
// Two consumers read this one tracker. The nudge is the narrate-stage
// consumer. The obligations pass (BOOP-319) is the other: its trust
// rule discards a verifier verdict whose call never opened both ends
// of the reliance (`hasOpenedPath`). One fact — which paths the tools
// opened — serves both, and neither consumer owns the module.
//
// Two invariants:
//   1. Generated files are exempt. The selector already drops most of
//      them; a repo that re-admits one through an include rule still
//      does not get nudged to read it.
//   2. The nudge is computed once per run, at narrate time, and rides
//      the narrator prompt as a coverage gap. It does not block a
//      post and it cannot fire twice in one run. The published
//      report below also does not block posting, but its
//      unanswered-unit and unread-range facts now cap the merge
//      signal (confidence and verdict) through
//      `deriveReviewCoverage` in summary_format.ts.
//
// BOOP-1379 widens the tracker from paths to the ranges and the units
// the plan assigned. The path notion stays: it answers "did a tool
// open this file", and the obligations pass reads it. The range and
// unit notions answer a different question — "what did the review
// actually read, and what did it leave alone" — and they are what the
// published review now states. Five facts live here, all of them the
// run's own:
//
//   - the units that ran (the plan's packets), the question each one
//     answered, and the ranges it owned;
//   - the changed ranges no unit read;
//   - the concerns no unit could settle;
//   - whether the plan fell back;
//   - findings whose unknown bundle was re-attributed (#1672).
//
// The report is computed once per run, at narrate time, and rides the
// narrator prompt as a coverage gap. It does not block a post and it
// cannot fire twice, but its facts are not inert: unanswered units
// and unread ranges cap confidence and verdict via
// `deriveReviewCoverage` (see summary_format.ts).

import path from "node:path";
import { matchGlobs } from "./selection.ts";
import {
  bundleQuestionOrDefault,
  normalizePacketBundles,
} from "./experts/registry.ts";
import { deletionKey, rangeKey } from "../types.ts";
import type {
  BundleRemap,
  PacketDeletion,
  PacketRange,
  PacketResult,
  PacketVerdict,
  Plan,
  UnverifiedConcern,
} from "../types.ts";
import type { PlanFallback } from "./plan_fallback.ts";

/**
 * Generated-file globs. Deliberately a subset of
 * DEFAULT_EXCLUDE_GLOBS: coverage wants the file shapes a reviewer
 * would never be expected to read, not every build-output directory
 * (a hand-written file under `out/` can still be in scope).
 */
export const GENERATED_FILE_GLOBS: readonly string[] = [
  "*.min.js",
  "*.min.css",
  "*.bundle.js",
  "*.map",
  "*.pb.go",
  "*_pb2.py",
  "*_pb2_grpc.py",
  "*_pb2.pyi",
  "*.gen.ts",
  "*.gen.tsx",
  "*.gen.go",
  "*.generated.*",
  "*_generated.go",
  "*.g.dart",
  "*.freezed.dart",
  "*.grpc.dart",
  "*.designer.cs",
  "*.ipynb",
];

export type ReadCoverage = {
  /** Paths a read tool touched this run. */
  readFiles: Set<string>;
  /**
   * Paths a READ TOOL opened, whether or not the read was clipped.
   *
   * The coverage nudge and the trust rule want different things, and
   * one set cannot answer both. A diff shows the model the CHANGES to
   * a file, not the file: a path-scoped `git_diff` marks the path as
   * read, which is right for the nudge and wrong for a rule that asks
   * "did the verifier open this file?". A `read_file` past the cap
   * shows the model the beginning of the file: not coverage, but an
   * open. So the opens have their own set.
   */
  openedFiles: Set<string>;
  /** True when a whole-diff read happened (`git_diff` with no path). */
  readAll: boolean;
  /**
   * The review units (BOOP-1379): the plan's packets, by name.
   *
   * A unit is the review's own unit of work — one packet, one concern
   * bundle's question, one set of changed ranges.
   */
  units: Map<string, CoverageUnit>;
  /**
   * The character spans of each path the model saw, merged.
   *
   * A paged read is coverage only when the spans cover the file
   * without a gap: a read that started past the first byte showed
   * the model the tail, not the file, and a read that skipped the
   * middle left a hole in what it saw. The merged spans are what the
   * grant checks, and they are the only per-path state the tracker
   * keeps.
   */
  readSpans?: Map<string, Array<[number, number]>>;
};

export function createReadCoverage(): ReadCoverage {
  return {
    readFiles: new Set<string>(),
    openedFiles: new Set<string>(),
    readAll: false,
    units: new Map<string, CoverageUnit>(),
    readSpans: new Map<string, Array<[number, number]>>(),
  };
}

/**
 * Normalize a model-supplied path before recording it. `read_file`
 * returns the resolved absolute path to the model, so a follow-up read
 * with that exact string must still match the repo-relative selection
 * key. Traversal is refused rather than recorded.
 */
function normalizePath(p: string, repoDir?: string): string {
  let clean = p.trim().replace(/^\.\//, "");
  if (repoDir) {
    // A model-supplied path is repo-relative unless it is already an
    // absolute path inside the root. Resolving it against the repo
    // root (not the process cwd) makes both shapes agree and rejects
    // traversal before it can be recorded.
    const rootDir = path.resolve(repoDir);
    const root = rootDir.endsWith("/") ? rootDir : `${rootDir}/`;
    const abs = path.resolve(rootDir, clean);
    if (abs === rootDir || !abs.startsWith(root)) return "";
    clean = abs.slice(root.length);
  }
  clean = path.posix.normalize(clean).replace(/^\.\//, "");
  if (clean === ".." || clean.startsWith("../")) return "";
  return clean.replace(/^\/+/, "");
}

export function markPathRead(
  coverage: ReadCoverage,
  p: string,
  repoDir: string,
): void {
  if (typeof p !== "string") return;
  const clean = normalizePath(p, repoDir);
  if (clean.length === 0) return;
  coverage.readFiles.add(clean);
}

export function markAllRead(coverage: ReadCoverage): void {
  coverage.readAll = true;
}

/**
 * ReadRange is the page a read tool returned: the characters it
 * showed the model, and the file's length.
 *
 * The offsets are CHARACTER offsets, not byte offsets — the tool
 * reads the file as text and the model asks for characters. The
 * length is in characters too, so a caller holding a byte size must
 * not pass it here.
 */
export type ReadRange = {
  /** The first character of the page the model saw. */
  from: number;
  /** The character after the last one the model saw (exclusive). */
  to: number;
  /** The file's length in characters. */
  totalChars: number;
};

/**
 * markPathReadRange records the characters a read tool showed the
 * model and grants read coverage only when those characters cover
 * the file end to end.
 *
 * A page that starts past the first byte left the beginning unseen,
 * and a page that stopped short of the end left the rest unseen:
 * neither is coverage, only an open. The pages of one file
 * accumulate, so a model that reads a file end to end in pages gets
 * the coverage it earned — and a model that skips the middle of a
 * file gets none, because the model saw a hole in it.
 */
export function markPathReadRange(
  coverage: ReadCoverage,
  p: string,
  repoDir: string,
  range: ReadRange,
): void {
  if (typeof p !== "string") return;
  const clean = normalizePath(p, repoDir);
  if (clean.length === 0) return;
  // The grant is already made. More pages of a covered file cannot
  // change it, so they cost nothing.
  if (coverage.readFiles.has(clean)) return;
  const spans = (coverage.readSpans ??= new Map()).get(clean) ?? [];
  const from = Number.isFinite(range.from) ? Math.max(0, Math.floor(range.from)) : 0;
  const to = Number.isFinite(range.to) ? Math.max(from, Math.floor(range.to)) : from;
  insertSpan(spans, from, to);
  coverage.readSpans.set(clean, spans);
  if (coversWholeFile(spans, range.totalChars)) {
    coverage.readFiles.add(clean);
  }
}

/**
 * coversWholeFile reports whether the spans the model saw cover a
 * file of `totalChars` characters from the first character to the
 * last.
 *
 * The spans are merged, and merging never joins two spans that do
 * not touch: a gap in what the model saw stays a gap, and a file
 * with a gap in it is not covered.
 */
function coversWholeFile(spans: Array<[number, number]>, totalChars: number): boolean {
  if (!Number.isFinite(totalChars)) return false;
  const total = Math.max(0, Math.floor(totalChars));
  // An empty file: there is nothing left to see.
  if (total === 0) return true;
  // One span that starts at the first character and reaches the last
  // one. Two spans mean the model saw a hole in the file.
  if (spans.length !== 1) return false;
  const span = spans[0]!;
  return span[0] === 0 && span[1] >= total;
}

/**
 * insertSpan adds one span to a sorted list of spans and merges it
 * with the spans it touches.
 *
 * The list stays sorted, and no two of its spans touch: a gap in
 * what the model saw stays visible as two spans, which is what the
 * grant checks.
 */
function insertSpan(spans: Array<[number, number]>, from: number, to: number): void {
  // An empty page covers nothing.
  if (to <= from) return;
  let start = from;
  let end = to;
  // The first span that ends at or after this one starts.
  let first = 0;
  while (first < spans.length && spans[first]![1] < start) first++;
  // The spans this one touches, and the ones it reaches by merging
  // with them.
  let last = first;
  while (last < spans.length && spans[last]![0] <= end) {
    start = Math.min(start, spans[last]![0]);
    end = Math.max(end, spans[last]![1]);
    last++;
  }
  // The merged run becomes one span.
  spans.splice(first, last - first, [start, end]);
}

/**
 * markPathOpened records that a read tool OPENED a path.
 *
 * A clipped read still opened the file: the model saw its beginning
 * and worked from that. It is not coverage (the nudge's rule), and it
 * is an open (the trust rule's).
 */
export function markPathOpened(
  coverage: ReadCoverage,
  p: string,
  repoDir?: string,
): void {
  if (typeof p !== "string") return;
  const clean = normalizePath(p, repoDir);
  if (clean.length === 0) return;
  coverage.openedFiles.add(clean);
}

/**
 * hasOpenedPath reports whether a read tool OPENED a specific path.
 *
 * A diff does not answer true, whatever its scope: the diff shows the
 * CHANGES to a file, not the file, so a path-scoped diff does not mean
 * the verifier opened it. A verifier that has to read both ends of a
 * reliance has to open them — a diff says nothing about a file the
 * scan named.
 */
export function hasOpenedPath(
  coverage: ReadCoverage | undefined,
  p: string,
  repoDir?: string,
): boolean {
  if (!coverage) return false;
  const clean = normalizePath(p, repoDir);
  return clean.length > 0 && coverage.openedFiles.has(clean);
}

export function isGeneratedPath(p: string): boolean {
  return matchGlobs(p, GENERATED_FILE_GLOBS) !== null;
}

/**
 * Paths the review selected but no read tool touched, with generated
 * files removed. Returns [] when the whole diff was read.
 */
export function unreadReviewedPaths(
  coverage: ReadCoverage | undefined,
  reviewedPaths: readonly string[],
): string[] {
  if (!coverage || coverage.readAll) return [];
  const unread: string[] = [];
  for (const p of reviewedPaths) {
    if (isGeneratedPath(p)) continue;
    if (coverage.readFiles.has(normalizePath(p))) continue;
    unread.push(p);
  }
  return unread;
}

/** Small bound: a nudge that lists 200 files is noise, not a nudge. */
export const NUDGE_MAX_PATHS = 12;

/**
 * renderReadingCoverageNudge produces the one-time pre-flight line the
 * narrator sees. It is phrased as a gap, not a failure: the review may
 * legitimately have used run_command or reasoned from the diff
 * metadata, and coverage is best-effort.
 */
export function renderReadingCoverageNudge(unread: readonly string[]): string {
  if (unread.length === 0) return "";
  const shown = unread.slice(0, NUDGE_MAX_PATHS);
  const rest = unread.length - shown.length;
  const list = shown.map((p) => `\`${p}\``).join(", ") + (rest > 0 ? `, and ${rest} more` : "");
  return (
    `reading coverage: ${unread.length} selected file${unread.length === 1 ? "" : "s"} were not read by a read tool this run ` +
    `(${list}). Name this gap in the TL;DR instead of implying full coverage.`
  );
}

// --- BOOP-1379: the units and the coverage report ---------------------
//
// The path notion above answers "did a tool open this file". The
// range and unit notions answer the question the published review now
// answers: "what did this review actually read, and what did it leave
// alone".
//
// A unit is the plan's packet: one concern bundle's question, one set
// of changed ranges, one answer. The tracker records the units so the
// report reads the run's facts from one place.

/**
 * CoverageUnit is one review unit: the plan's packet, the question it
 * answered, and the ranges it owned.
 */
export type CoverageUnit = {
  /** The unit's position in the plan. */
  index: number;
  /** The primary concern bundle the unit answered. Empty when it had none. */
  bundle: string;
  /** All concern bundles the unit answered, in order (BOOP-1394). */
  bundles?: string[];
  /** The contracts the unit carried. */
  contracts: string[];
  /** The changed ranges the unit owned. */
  owned: PacketRange[];
  /** Pure deletions and deleted files the unit owned (BOOP-1396). */
  ownedDeletions?: PacketDeletion[];
  /** The ranges the unit says it read. */
  read: PacketRange[];
  /** The concerns the unit could not settle. */
  unverified: UnverifiedConcern[];
  /** The unit's verdict. Null when it produced no answer. */
  verdict: PacketVerdict | null;
  /** True when the unit produced an answer. */
  answered: boolean;
  /** Why the unit has no answer. Empty when it answered. */
  reason: string;
  /** Findings whose unknown bundle was re-attributed (#1672). */
  bundleRemaps?: BundleRemap[];
};

/**
 * CoverageReport is what the review publishes about its own coverage.
 *
 * Five facts, and no more: the units that ran, the changed ranges no
 * unit read, the concerns no unit could settle, whether the plan fell
 * back, and findings whose unknown bundle was re-attributed (#1672).
 * The report never claims a range was read that no unit can prove it
 * read.
 */
export type CoverageReport = {
  /** The units, in plan order. */
  units: CoverageUnit[];
  /** The changed ranges no unit read. */
  unreadRanges: PacketRange[];
  /** The pure deletions and deleted files no unit read (BOOP-1396). */
  unreadDeletions?: PacketDeletion[];
  /** The concerns no unit could settle, in unit order. */
  unverified: UnverifiedConcern[];
  /** The fallback record, when the plan could not be produced. */
  fallback: PlanFallback | null;
};

/**
 * packetProducedAnswer reports whether a packet produced a usable
 * answer for the coverage report.
 *
 * A reason is the runner's record that the packet produced no usable
 * answer: a failed call, a malformed reply, or silence. Each one
 * makes the packet's answer unusable. A missing result is unanswered
 * too.
 *
 * Exported so `deriveReviewCoverage` (summary_format.ts) reads the
 * same single definition of "answered" — a malformed or failed
 * packet is NOT promoted into `failedExperts`; it is unanswered
 * here, and only here.
 */
export function packetProducedAnswer(result: PacketResult | undefined): boolean {
  return !!result && !result.failed && !result.malformed && result.reason === "";
}

/**
 * unitsFromPlan builds the run's units from the plan and the packets'
 * answers.
 *
 * A packet that failed, replied with something unreadable, or never
 * replied has no answer: the unit carries the reason, and the report
 * says so rather than letting the reader assume the scope was
 * reviewed.
 */
export function unitsFromPlan(
  plan: Plan | undefined,
  results: readonly PacketResult[],
): CoverageUnit[] {
  if (!plan) return [];
  const byIndex = new Map<number, PacketResult>();
  for (const result of results ?? []) {
    if (result) byIndex.set(result.index, result);
  }
  const units: CoverageUnit[] = [];
  for (const packet of plan.packets ?? []) {
    const result = byIndex.get(packet.index);
    const answered = packetProducedAnswer(result);
    const answer = result?.answer;
    const bundles = normalizePacketBundles(packet.bundles);
    const ownedDeletions = [...(packet.deletions ?? [])];
    units.push({
      index: packet.index,
      bundle: bundles[0] ?? "",
      bundles,
      contracts: [...(packet.contracts ?? [])],
      owned: [...(packet.ranges ?? [])],
      ...(ownedDeletions.length > 0 ? { ownedDeletions } : {}),
      read: answered ? [...(answer?.rangesRead ?? [])] : [],
      unverified: answered ? [...(answer?.unverified ?? [])] : [],
      verdict: answered ? (answer?.verdict ?? null) : null,
      answered,
      reason: result?.reason ?? "",
      ...(result?.bundleRemaps && result.bundleRemaps.length > 0
        ? { bundleRemaps: [...result.bundleRemaps] }
        : {}),
    });
  }
  return units;
}

/**
 * recordUnits records the run's units on the tracker.
 *
 * The recorded set replaces the previous one: the plan's units are the
 * whole set, and a retried dispatch records them again.
 */
export function recordUnits(
  coverage: ReadCoverage | undefined,
  units: readonly CoverageUnit[],
): void {
  if (!coverage) return;
  coverage.units.clear();
  for (const unit of units) {
    coverage.units.set(String(unit.index), unit);
  }
}

/**
 * unitReadRanges is the set of ranges a unit read.
 *
 * The packet's own contract is the rule. `ranges_read` lists the
 * ranges the packet actually read, and a verdict of `clear` or
 * `concerns` means the scope was reviewed. A unit that judged its
 * scope and raised no concern about it therefore read the scope it
 * owned, even when the model left `ranges_read` empty. A unit that
 * answered `incomplete`, or that raised an unverified concern, has
 * read only what it declared: the gap is the point.
 */
export function unitReadRanges(unit: CoverageUnit): PacketRange[] {
  if (!unit.answered || !unit.verdict) return [];
  if (unit.verdict === "incomplete") return [...unit.read];
  if (unit.unverified.length > 0) return [...unit.read];
  return [...unit.owned];
}

/**
 * unitReadDeletions is the set of deletions a unit read (BOOP-1396).
 *
 * A unit that answered with verdict `clear` or `concerns` and raised
 * no unverified concern read its owned deletions; an unanswered unit,
 * an `incomplete` verdict, or a unit with unverified concerns leaves
 * its deletions unread so the published coverage report names them.
 */
export function unitReadDeletions(unit: CoverageUnit): PacketDeletion[] {
  if (!unit.answered || !unit.verdict) return [];
  if (unit.verdict === "incomplete") return [];
  if (unit.unverified.length > 0) return [];
  return [...(unit.ownedDeletions ?? [])];
}

/**
 * buildCoverageReport computes the run's coverage report.
 *
 * The report is computed once per run, at narrate time, and rides the
 * narrator prompt as a coverage gap. It does not block a post and it
 * cannot fire twice, but its unanswered units and unread ranges cap
 * confidence and verdict via `deriveReviewCoverage`.
 *
 * Both changed ranges and deleted lines (pure deletions and deleted
 * files, BOOP-1396) are tracked separately so every unread range and
 * every unread deletion is named explicitly.
 */
export function buildCoverageReport(
  coverage: ReadCoverage | undefined,
  fallback: PlanFallback | undefined,
): CoverageReport {
  // A tracker that carries no unit map (a caller that built one
  // before the units existed) yields an empty report: no unanswered
  // units and no unread ranges, so `deriveReviewCoverage` adds no
  // packet signal and a fallback/no-plan run keeps its existing
  // coverage derivation unchanged.
  const units = [...(coverage?.units?.values() ?? [])].sort((a, b) => a.index - b.index);
  const owned = new Map<string, PacketRange>();
  const ownedDeletions = new Map<string, PacketDeletion>();
  for (const unit of units) {
    for (const range of unit.owned) {
      owned.set(rangeKey(range.path, range.start, range.end), range);
    }
    for (const del of unit.ownedDeletions ?? []) {
      ownedDeletions.set(deletionKey(del.path, del.oldStart, del.oldEnd), del);
    }
  }
  const read = new Set<string>();
  const readDeletions = new Set<string>();
  for (const unit of units) {
    for (const range of unitReadRanges(unit)) {
      read.add(rangeKey(range.path, range.start, range.end));
    }
    for (const del of unitReadDeletions(unit)) {
      readDeletions.add(deletionKey(del.path, del.oldStart, del.oldEnd));
    }
  }
  const unreadRanges = [...owned.values()].filter(
    (range) => !read.has(rangeKey(range.path, range.start, range.end)),
  );
  const unreadDeletions = [...ownedDeletions.values()].filter(
    (del) => !readDeletions.has(deletionKey(del.path, del.oldStart, del.oldEnd)),
  );
  return {
    units,
    unreadRanges,
    unreadDeletions,
    unverified: collectUnverified(units),
    fallback: fallback ?? null,
  };
}

/**
 * collectUnverified gathers the concerns no unit could settle.
 *
 * Two units that raised the same concern raised one concern, so the
 * report names it once. The first unit's entry wins: the units are in
 * plan order, and the plan's order is the review's reading order.
 */
function collectUnverified(units: readonly CoverageUnit[]): UnverifiedConcern[] {
  const seen = new Set<string>();
  const out: UnverifiedConcern[] = [];
  for (const unit of units) {
    for (const concern of unit.unverified) {
      if (!concern || !concern.question) continue;
      const key = `${concern.kind}\u0000${concern.question}\u0000${concern.path ?? ""}\u0000${concern.line ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(concern);
    }
  }
  return out;
}

/**
 * unitQuestion is the question a unit answered, as one line.
 *
 * The question comes from the registry's one owner (`bundleQuestion`),
 * so the published report and the packet's prompt ask the same thing.
 * The registry's answer is two paragraphs: the question itself, and a
 * note about which bundle answers it. The note is for the model; the
 * author reads the question.
 */
function unitQuestion(bundle: string): string {
  const question = bundleQuestionOrDefault(bundle);
  const first = question.split("\n\n")[0] || question;
  return first.replace(/\s+/g, " ").trim();
}

/**
 * rangeText is one changed range as the report names it.
 */
function rangeText(range: PacketRange): string {
  return `\`${range.path}:${range.start}-${range.end}\``;
}

/**
 * deletionText is one pure deletion or deleted file as the report
 * names it (BOOP-1396). Carries no dash so the STE linter stays quiet.
 */
function deletionText(del: PacketDeletion): string {
  const kind = del.deletedFile
    ? `deleted file, old lines ${del.oldStart} to ${del.oldEnd}`
    : `deleted old lines ${del.oldStart} to ${del.oldEnd}`;
  return `\`${del.path}\` (${kind})`;
}

/**
 * renderCoverageReport renders the report's section body.
 *
 * Every line is a fact the run computed. The section says what the
 * review covered, what it did not, and what it could not settle, and
 * it states the plan's blind spot rather than leaving the reader to
 * assume a coverage the plan cannot prove.
 */
export function renderCoverageReport(report: CoverageReport): string[] {
  if (report.fallback) {
    const reason = report.fallback.reason.trim() || "the plan could not be produced";
    return [
      `The review plan could not be produced (${reason}). The review ran the chunk ` +
        "partition and the skill dispatch instead. No unit of the plan ran, so this " +
        "report names no units and claims no covered range.",
    ];
  }
  const lines: string[] = [
    "Each unit below is one review packet. It read its own changed ranges and " +
      "answered the concern question or questions listed on its line.",
    "",
    "The plan tracks changed ranges and deleted lines (pure deletions and deleted " +
      "files) separately. Every deletion belongs to a unit, and any deletion no unit " +
      "read is listed below.",
    "",
    "A unit that declares no unread range is taken to have read the scope it owned. " +
      "The read count below rests on the packet's own declared contract.",
    "",
  ];
  if (report.units.length === 0) {
    lines.push(
      "- No unit of the plan ran, so this report names no covered range and no settled concern.",
    );
  }
  for (const unit of report.units) {
    lines.push(...renderUnit(unit));
  }
  if (report.unreadRanges.length > 0) {
    lines.push("");
    lines.push(`Ranges no unit read (${report.unreadRanges.length}):`);
    lines.push("");
    for (const range of report.unreadRanges) {
      lines.push(`- ${rangeText(range)}`);
    }
  }
  const unreadDeletions = report.unreadDeletions ?? [];
  if (unreadDeletions.length > 0) {
    lines.push("");
    lines.push(`Deletions no unit read (${unreadDeletions.length}):`);
    lines.push("");
    for (const del of unreadDeletions) {
      lines.push(`- ${deletionText(del)}`);
    }
  }
  if (report.unverified.length > 0) {
    lines.push("");
    lines.push(`Concerns no unit could settle (${report.unverified.length}):`);
    lines.push("");
    for (const concern of report.unverified) {
      lines.push(`- ${concernText(concern)}`);
    }
  }
  const remaps = reportBundleRemaps(report);
  if (remaps.length > 0) {
    lines.push("");
    lines.push(`Findings re-attributed from an unknown bundle (${remaps.length}):`);
    lines.push("");
    for (const remap of remaps) {
      lines.push(
        `- \`${remap.findingId}\` named \`${remap.rawBundle}\`, which is not one of ` +
          `packet ${remap.packet}'s bundles; attributed to \`${remap.fallbackBundle}\`.`,
      );
    }
  }
  return lines;
}

/**
 * reportBundleRemaps collects the unknown-bundle remaps the run
 * recorded, in unit order.
 */
function reportBundleRemaps(report: CoverageReport): BundleRemap[] {
  return report.units.flatMap((unit) => unit.bundleRemaps ?? []);
}

/**
 * unitBundles returns the concern bundles a coverage unit answered,
 * preferring the full `bundles` list and falling back to the legacy
 * single `bundle` field.
 */
function unitBundles(unit: CoverageUnit): string[] {
  const raw = unit.bundles && unit.bundles.length > 0 ? unit.bundles : [unit.bundle];
  return normalizePacketBundles(raw);
}

/**
 * renderUnit renders one unit's line.
 */
function renderUnit(unit: CoverageUnit): string[] {
  const bundles = unitBundles(unit);
  const name =
    bundles.length > 0
      ? bundles.map((b) => `\`${b}\``).join(", ")
      : "(no concern bundle)";
  const questions =
    bundles.length > 0
      ? bundles.map((b) => `"${unitQuestion(b)}"`).join("; ")
      : `"${unitQuestion("")}"`;
  const asked = `Asked: ${questions}`;
  if (!unit.answered) {
    const reason = unit.reason.trim() || "the unit produced no answer";
    const contracts =
      unit.contracts.length > 0 ? ", so the contracts it carried were not reviewed" : "";
    return [`- ${name}: no answer (${reason})${contracts}. ${asked}`];
  }
  const read = unitReadRanges(unit).length;
  const owned = unit.owned.length;
  const verdict = unit.verdict ?? "incomplete";
  return [
    `- ${name}: read ${read} of ${owned} owned range${owned === 1 ? "" : "s"} ` +
      `(verdict: ${verdict}). ${asked}`,
  ];
}

/**
 * concernText renders one unverified concern.
 *
 * The kind, the place, the question, and what would answer it. The
 * prose carries no dash: the STE linter counts a dash as drift, and
 * this section is written for the same reader as the rest of the
 * summary.
 */
function concernText(concern: UnverifiedConcern): string {
  const where = concern.path
    ? ` at \`${concern.path}${typeof concern.line === "number" ? `:${concern.line}` : ""}\``
    : "";
  const needed = concern.needed ? ` Needs \`${concern.needed}\`.` : "";
  return `(${concern.kind})${where}: ${concern.question}${needed}`;
}

/**
 * coverageGapLine is the one line the report adds to the narrator's
 * coverage gaps.
 *
 * Empty when the report has nothing to say: a run that covered its
 * scope and settled every concern has no gap to lead the TL;DR with.
 * A fallback run returns empty too — the dispatch stage already marks
 * the run degraded and the narrate stage already says the fallback
 * ran, so the report adds no second statement.
 */
export function coverageGapLine(report: CoverageReport): string {
  if (report.fallback) return "";
  const parts: string[] = [];
  const unanswered = report.units.filter((unit) => !unit.answered).length;
  if (report.units.length === 0) {
    parts.push("no unit of the plan ran");
  } else if (unanswered > 0) {
    parts.push(`${unanswered} of ${report.units.length} unit(s) did not answer`);
  }
  if (report.unreadRanges.length > 0) {
    parts.push(`${report.unreadRanges.length} changed range(s) no unit read`);
  }
  const unreadDeletions = report.unreadDeletions ?? [];
  if (unreadDeletions.length > 0) {
    parts.push(`${unreadDeletions.length} deletion(s) no unit read`);
  }
  if (report.unverified.length > 0) {
    parts.push(`${report.unverified.length} concern(s) no unit could settle`);
  }
  const remaps = reportBundleRemaps(report);
  if (remaps.length > 0) {
    parts.push(`${remaps.length} finding(s) re-attributed from an unknown bundle`);
  }
  if (parts.length === 0) return "";
  return `review coverage: ${parts.join("; ")}`;
}
