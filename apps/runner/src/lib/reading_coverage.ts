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
//      the narrator prompt as a coverage gap. It never blocks a post
//      and it cannot fire twice in one run.

import path from "node:path";
import { matchGlobs } from "./selection.ts";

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
