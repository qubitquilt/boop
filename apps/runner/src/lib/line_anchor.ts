// Snippet-anchored line resolution (BOOP-438).
//
// The narrator emits a verbatim `existing_code` snippet per inline
// comment; the runner resolves the line from that snippet instead of
// trusting a model-emitted number. Position drift — the model pointing
// at the wrong line after an edit shifted the file — is the most cited
// review failure. A snippet is deterministic ground truth: it either
// appears in the diff or the file, or it does not.
//
// The matcher mirrors alibaba/open-code-review's resolver
// (`internal/diff/resolver.go`, section 5.3 O2):
//
//   1. Normalise each snippet / candidate line: trim whitespace and
//      strip one leading `+` / `-` diff marker. This makes the match
//      insensitive to indentation and to the marker a model copied
//      from a `git diff` view.
//   2. Slide a window of normalised snippet lines over the hunk's
//      new-side lines (context + added, mapped to new-file numbers).
//      A consecutive run is the anchor. Old-side (deleted) lines are
//      never used: a deleted line has no post-diff position and every
//      comment posts with side "RIGHT".
//   3. Fall back to scanning the full new-file content, skipping blank
//      lines so a blank in the source cannot break adjacency, but only
//      when the matched line is itself inside a new-side hunk — a line
//      outside the diff is rejected by GitHub (422).
//   4. Before either, try a model-free cross-file re-filing: a snippet
//      that lives in a different file than the comment was filed
//      against (a declaration/implementation split) is re-filed on a
//      unique match. Zero or multiple hits decline — guessing between
//      candidates would trade one wrong location for another.
//
// On failure (no snippet match and the path is outside the scope) the
// line is `0`: a sentinel, never a fabricated line. A `0`-line
// comment is posted as summary-only. When the path IS in scope
// (`changedFiles`) but the snippet still fails, the guess resolves
// to the file's first new-side line (`line > 0`) with `lineGuessed:
// true` and `anchored: false` — never to `0`. A comment without a
// snippet keeps its model line. `resolveReviewAnchors` uses the marker
// to keep a guess in the postable bucket; the folded rows additionally
// carry the resolved path-in-diff marker (`pathInDiff`, BOOP-356),
// which the narrate stage threads into State for the artifact writer.
// Neither marker is serialized onto a postable comment. `line === 0`
// marks the demotion to summary-only and says nothing about
// membership: a demoted row can be in the diff (`pathInDiff: true`,
// a file with no postable line) or outside it (`false`).

import path from "node:path";
import type { ExecFileLike, FsLike, InlineComment, LogFn, StackOrigin } from "../types.ts";

// One line inside a hunk, marker-stripped. `content` is the raw text;
// normalisation happens at match time. `deleted` lines are parsed for
// hunk structure but are never matched (see `extractNewSideLines`).
export type ParsedHunkLine = {
  type: "context" | "added" | "deleted";
  content: string;
};

export type ParsedHunk = {
  oldStart: number;
  newStart: number;
  lines: ParsedHunkLine[];
};

// A parsed file's diff. `oldPath` / `newPath` are prefix-stripped and
// may be `/dev/null` for added / deleted files. Rename-only files keep
// their paths (from `rename from` / `rename to`) with zero hunks.
export type ParsedFileDiff = {
  oldPath: string;
  newPath: string;
  hunks: ParsedHunk[];
};

// The subset of an inline comment the resolver reads. A full
// `InlineComment` satisfies it; the resolver returns a new object with
// `path` / `line` / `endLine` overwritten.
export type AnchorCandidate = Pick<InlineComment, "path" | "body"> & {
  line?: number;
  existingCode?: string;
  narratorId?: string;
  /** #1366: stack ownership stamp when the finding targets a non-PR line. */
  stackOrigin?: StackOrigin;
};

export type ResolvedAnchor = {
  path: string;
  line: number;
  endLine: number;
  // True when a snippet resolved to a real position OR a legacy
  // comment carried a usable model line.
  anchored: boolean;
  // True when the resolver moved the comment to a different file
  // (the cross-file re-filing path).
  relocated: boolean;
  // True only when the path is inside the PR's changed-file set but
  // the snippet did not match — the finding is anchored to a guessed
  // first new-side line and must never be demoted to prose-only.
  // Consumed by `resolveReviewAnchors` to choose the postable bucket;
  // not serialized. The field is always present, so no reader can
  // mistake its absence for "out of diff"; out-of-diff demotions are
  // `line === 0`.
  lineGuessed: boolean;
  // BOOP-356: the resolved path-in-diff marker — the comment's filed
  // path (rename-followed, the same membership rule the guess branch
  // uses) is in the PR's changed-file set. Always present, like
  // `lineGuessed`. It rides the resolution result into the narrate
  // stage, which carries it on State's unanchored rows for the local
  // artifact writer; it is never serialized onto a postable inline
  // comment (BOOP-357 keeps that boundary). The returned `path` aligns
  // with it: guess and fold rows alike carry the diff entry's new-side
  // path — the rule the guess branch already used — so for those rows
  // `path in changedFiles` agrees with the marker. Two documented
  // exceptions: a relocated comment carries the destination path
  // (`relocated` says so) while the marker describes the filed path,
  // and a legacy (snippet-less) comment keeps its parsed path.
  pathInDiff: boolean;
};

type IndexedLine = { lineNum: number; content: string };
type Match = { start: number; end: number };

// normalizeAnchorLine trims and strips one leading `+` / `-` marker.
// Mirrors upstream's normalizeLine: a model that copied a line from a
// `git diff` view gets the same match as one that copied the file.
export function normalizeAnchorLine(s: string): string {
  let t = (s ?? "").trim();
  if (t.startsWith("+")) t = t.slice(1);
  else if (t.startsWith("-")) t = t.slice(1);
  return t.trim();
}

// splitAndNormalizeAnchor normalises each snippet line and drops the
// blank ones, so a snippet the model wrote with a leading blank or an
// internal gap still matches the file's non-blank run.
export function splitAndNormalizeAnchor(code: string): string[] {
  const out: string[] = [];
  for (const raw of (code ?? "").split("\n")) {
    const n = normalizeAnchorLine(raw);
    if (n === "") continue;
    out.push(n);
  }
  return out;
}

// stripDiffPrefix removes git's `a/` / `b/` path prefix and passes
// `/dev/null` through. Git quotes paths with spaces; those are left
// verbatim (the resolver still matches them byte-for-byte).
function stripDiffPrefix(p: string): string {
  const t = (p ?? "").trim();
  if (t === "/dev/null") return t;
  if (t.startsWith("a/") || t.startsWith("b/")) return t.slice(2);
  return t;
}

// parseUnifiedDiff splits a `git diff` body into per-file hunks. It is
// tolerant: unknown header lines are ignored and a malformed hunk just
// contributes no usable lines. `\ No newline at end of file` markers
// are dropped (they are not content).
export function parseUnifiedDiff(diff: string): ParsedFileDiff[] {
  const out: ParsedFileDiff[] = [];
  let current: ParsedFileDiff | null = null;
  let hunk: ParsedHunk | null = null;
  for (const raw of (diff ?? "").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      current = { oldPath: "", newPath: "", hunks: [] };
      out.push(current);
      hunk = null;
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("--- ")) {
      current.oldPath = stripDiffPrefix(raw.slice(4));
      continue;
    }
    if (raw.startsWith("+++ ")) {
      current.newPath = stripDiffPrefix(raw.slice(4));
      continue;
    }
    if (raw.startsWith("rename from ")) {
      current.oldPath = raw.slice("rename from ".length).trim();
      continue;
    }
    if (raw.startsWith("rename to ")) {
      current.newPath = raw.slice("rename to ".length).trim();
      continue;
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      hunk = {
        oldStart: Number(header[1]),
        newStart: Number(header[2]),
        lines: [],
      };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (raw.startsWith("\\")) continue;
    const marker = raw[0];
    if (marker === "+") hunk.lines.push({ type: "added", content: raw.slice(1) });
    else if (marker === "-") hunk.lines.push({ type: "deleted", content: raw.slice(1) });
    else if (marker === " ") hunk.lines.push({ type: "context", content: raw.slice(1) });
  }
  return out.filter((d) => d.newPath || d.oldPath);
}

// extractNewSideLines extracts the hunk's new-side lines (context +
// added) with their absolute post-diff line numbers. Deleted lines are
// deliberately NOT extracted: a deleted line has no post-diff position,
// and every comment posts with `side: "RIGHT"` — anchoring to an
// old-file number would silently place the comment on unrelated
// post-diff code (GitHub accepts it whenever the number is inside the
// diff). A deleted file therefore cannot carry a RIGHT-side comment.
//
// Blank lines are dropped so hunk matching uses the same "adjacent
// non-blank lines" rule as the needle (`splitAndNormalizeAnchor`) and
// the file-content fallback. Line numbers advance for every source
// line, so an absolute number stays correct across a dropped blank.
function extractNewSideLines(h: ParsedHunk): IndexedLine[] {
  const result: IndexedLine[] = [];
  let newLine = h.newStart;
  for (const l of h.lines) {
    if (l.type === "context") {
      const n = normalizeAnchorLine(l.content);
      if (n !== "") result.push({ lineNum: newLine, content: n });
      newLine += 1;
    } else if (l.type === "added") {
      const n = normalizeAnchorLine(l.content);
      if (n !== "") result.push({ lineNum: newLine, content: n });
      newLine += 1;
    }
    // deleted: no new-side line.
  }
  return result;
}

// newSideLineNumbers collects every new-side line number a diff can host
// a comment on. Used to keep the file-content fallback inside the diff:
// a snippet on an unchanged line outside every hunk would otherwise
// resolve to a line GitHub rejects (422) and the finding would vanish
// with no inline and no summary entry.
export function newSideLineNumbers(d: ParsedFileDiff): Set<number> {
  const set = new Set<number>();
  for (const h of d.hunks) {
    for (const l of extractNewSideLines(h)) set.add(l.lineNum);
  }
  return set;
}

// findConsecutive scans `haystack` for the first consecutive run equal
// to `targets`. Returns the run's index, or -1.
function findConsecutive(haystack: string[], targets: string[]): number {
  if (targets.length === 0 || haystack.length < targets.length) return -1;
  for (let i = 0; i <= haystack.length - targets.length; i++) {
    let ok = true;
    for (let j = 0; j < targets.length; j++) {
      if (haystack[i + j] !== targets[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

// matchSide finds the targets in an indexed side line list, returning
// the first and last absolute line numbers of the run.
function matchSide(side: IndexedLine[], targets: string[]): Match | null {
  const at = findConsecutive(
    side.map((l) => l.content),
    targets,
  );
  if (at < 0) return null;
  const first = side[at];
  const last = side[at + targets.length - 1];
  if (!first || !last) return null;
  return { start: first.lineNum, end: last.lineNum };
}

// matchFileContent scans full file content. Blank lines are
// skipped so "consecutive" means adjacent non-blank lines — the same
// rule upstream's resolveFromFileContent applies. Absolute line
// numbers are preserved through the skip.
//
// Exported for the prior-finding classifier (BOOP-381): a prior
// finding that carries the verbatim anchored snippet is located in
// the file at HEAD with this same matcher before classification, so
// both consumers agree on what "the code is unchanged" means.
export function matchFileContent(fileText: string, targets: string[]): Match | null {
  const contents: string[] = [];
  const nums: number[] = [];
  const rawLines = fileText.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const n = normalizeAnchorLine((rawLines[i] ?? "").replace(/\r$/, ""));
    if (n === "") continue;
    contents.push(n);
    nums.push(i + 1);
  }
  const at = findConsecutive(contents, targets);
  if (at < 0) return null;
  const start = nums[at];
  const end = nums[at + targets.length - 1];
  if (start == null || end == null) return null;
  return { start, end };
}

// pickPath prefers the new path (the file the author sees), falling
// back to the old path for a deleted file.
function pickPath(d: ParsedFileDiff): string {
  if (d.newPath && d.newPath !== "/dev/null") return d.newPath;
  return d.oldPath;
}

// findDiff resolves a comment path against a parsed file diff, matching
// either side so a rename is followed.
function findDiff(diffs: ParsedFileDiff[], p: string): ParsedFileDiff | undefined {
  return diffs.find((d) => d.newPath === p || d.oldPath === p);
}

// matchAgainstFileDiff tries the new-side hunks, then the file content.
// `readFile` returns the post-diff file text or null when it cannot be
// read. The file-content fallback is constrained to a line that is
// actually inside a new-side hunk (see `newSideLineNumbers`), and its
// range is clamped to that one line so a multi-line comment cannot span
// out of the diff.
async function matchAgainstFileDiff(
  d: ParsedFileDiff,
  targets: string[],
  readFile: (p: string) => Promise<string | null>,
): Promise<Match | null> {
  for (const h of d.hunks) {
    const m = matchSide(extractNewSideLines(h), targets);
    if (m) return m;
  }
  const p = pickPath(d);
  if (!p || p === "/dev/null") return null;
  const text = await readFile(p);
  if (text == null) return null;
  const m = matchFileContent(text, targets);
  if (!m) return null;
  if (!newSideLineNumbers(d).has(m.start)) return null;
  return { start: m.start, end: m.start };
}

// relocateAcrossFiles re-files a comment whose snippet lives in another
// file, but only on a unique match. It skips the comment's own file
// (already tried by the caller) and declines on zero or multiple hits.
async function relocateAcrossFiles(
  comment: AnchorCandidate,
  targets: string[],
  diffs: ParsedFileDiff[],
  readFile: (p: string) => Promise<string | null>,
): Promise<{ path: string } & Match | null> {
  let hit: ({ path: string } & Match) | null = null;
  for (const d of diffs) {
    if (d.newPath === comment.path || d.oldPath === comment.path) continue;
    const m = await matchAgainstFileDiff(d, targets, readFile);
    if (!m) continue;
    if (hit) return null; // ambiguous: a second hit declines the re-file
    hit = { path: pickPath(d), ...m };
  }
  return hit;
}

// unanchorable returns the sentinel result: line 0, never a guess.
// `pathInDiff` is the membership the caller already resolved (BOOP-356).
function unanchorable(p: string, pathInDiff: boolean): ResolvedAnchor {
  return {
    path: p,
    line: 0,
    endLine: 0,
    anchored: false,
    relocated: false,
    lineGuessed: false,
    pathInDiff,
  };
}

// resolveInlineAnchor resolves one comment. A comment without a
// snippet is the legacy case: it keeps its model line (or becomes
// unanchorable when that line is missing / non-positive). A comment
// with a snippet resolves in this order: its own file (new-side hunks,
// then a diff-constrained file-content match), then a unique cross-file
// re-file. A path with no diff entry, or a degraded (empty) diff list,
// is unanchorable — never matched against raw file content.
//
// Own-file-first is a deliberate refinement over upstream's
// relocate-first order: a snippet that matches the filed file is
// almost certainly correct, and re-filing a correct comment on a
// coincidental match elsewhere would trade one wrong location for
// another.
export async function resolveInlineAnchor(
  comment: AnchorCandidate,
  opts: {
    diffs: ParsedFileDiff[];
    readFile: (p: string) => Promise<string | null>;
    changedFiles: string[];
    /**
     * #1366: when true (stacked PR with verified StackScope), refuse the
     * `lineGuessed` fallback so a finding on an ancestor or out-of-diff
     * line can never be pinned to an unrelated line in this PR's diff.
     */
    disallowLineGuess?: boolean;
  },
): Promise<ResolvedAnchor> {
  // BOOP-356: resolve the path-in-diff marker once, up front, so every
  // branch returns it. Membership follows the same rename convention
  // the guess branch uses below: the scope's changed-file set is
  // rename-aware (it names the new path), so a comment filed on the
  // old path of a renamed file still counts.
  const own = findDiff(opts.diffs, comment.path);
  const effectivePath = own ? pickPath(own) : comment.path;
  const pathInDiff = opts.changedFiles.includes(effectivePath);

  // #1366: a finding positively attributed to an ancestor PR posts NO
  // inline comment on this PR — never anchor, relocate, or guess it.
  if (comment.stackOrigin?.kind === "ancestor") {
    return unanchorable(effectivePath, pathInDiff);
  }

  const existing = (comment.existingCode ?? "").trim();
  if (!existing) {
    // #1366: when ownership is unknown (outside this PR's anchoring diff),
    // refuse to pin a raw line outside the postable set.
    if (comment.stackOrigin?.kind === "unknown") {
      return unanchorable(effectivePath, pathInDiff);
    }
    const line =
      typeof comment.line === "number" && Number.isInteger(comment.line) && comment.line > 0
        ? comment.line
        : 0;
    return {
      path: comment.path,
      line,
      endLine: line,
      anchored: line > 0,
      relocated: false,
      lineGuessed: false,
      pathInDiff,
    };
  }
  const targets = splitAndNormalizeAnchor(existing);
  if (targets.length === 0) return unanchorable(effectivePath, pathInDiff);

  if (own) {
    const m = await matchAgainstFileDiff(own, targets, opts.readFile);
    if (m) {
      return {
        path: pickPath(own),
        line: m.start,
        endLine: m.end,
        anchored: true,
        relocated: false,
        lineGuessed: false,
        pathInDiff,
      };
    }
  }
  // No diff entry for this path (or the path's own hunks did not match):
  // try a unique cross-file re-file, then give up. A path outside the
  // diff is never matched against raw file content — GitHub rejects a
  // comment on a line that is not in the diff (422), and the runner
  // would swallow the failure and lose the finding. This is the same
  // branch a degraded `git diff` takes (an empty diff list), so a failed
  // fetch folds the snippet comments instead of posting out-of-diff
  // lines.

  const relocated = await relocateAcrossFiles(comment, targets, opts.diffs, opts.readFile);
  if (relocated) {
    return {
      path: relocated.path,
      line: relocated.start,
      endLine: relocated.end,
      anchored: true,
      relocated: true,
      lineGuessed: false,
      pathInDiff,
    };
  }

  // BOOP-357: a path inside the PR's changed-file set that did not
  // match its snippet must not be demoted to prose-only. It resolves to
  // the file's first new-side line, stays unanchored (the snippet did
  // not match), and carries the line-guessed marker so the resolver can
  // keep it in the postable bucket. Membership is the `pathInDiff`
  // resolved above.
  //
  // #1366: refuse to guess when `disallowLineGuess` is set (stacked PR
  // with verified StackScope) or `comment.stackOrigin` is present — a
  // line outside the postable set must fold rather than pin to an
  // unrelated line in this PR's diff.
  if (pathInDiff && !opts.disallowLineGuess && !comment.stackOrigin) {
    // Derive the guess from the first actual new-side line across the
    // file's hunks, not the first hunk's header newStart: a
    // deletion-only hunk has no postable line, and a leading blank is
    // dropped from the matched set, so the first surviving line can be
    // past newStart. A later hunk still supplies a postable line when
    // an earlier one is deletion-only.
    let firstNewSideLine = 0;
    for (const hunk of own?.hunks ?? []) {
      const sideLines = extractNewSideLines(hunk);
      if (sideLines.length > 0) {
        firstNewSideLine = sideLines[0]!.lineNum;
        break;
      }
    }
    if (firstNewSideLine > 0) {
      return {
        path: effectivePath,
        line: firstNewSideLine,
        endLine: firstNewSideLine,
        anchored: false,
        relocated: false,
        lineGuessed: true,
        pathInDiff,
      };
    }
    // No usable diff hunk for this in-diff path: genuinely
    // unanchorable (the file is in the changed set but carries no
    // post-diff line we can guess).
  }

  return unanchorable(effectivePath, pathInDiff);
}

// hasPostableLine is the postable policy in one place: a positive line
// that either matched a snippet / legacy model line (`anchored`) or was
// guessed inside the scope (`lineGuessed`). A guess never carries line
// 0, and a folded result carries neither flag.
function hasPostableLine(resolved: ResolvedAnchor): boolean {
  return resolved.line > 0 && (resolved.anchored || resolved.lineGuessed);
}

// resolveReviewAnchors resolves every comment and splits the result
// into postable and folded (summary-only) sets. `postable` means "has a
// line that may be posted", not "a snippet verified it": a guessed
// in-diff line is postable with `anchored: false`. The reader is cached
// per call so a cross-file relocation sweep re-reads each file at most
// once — keep the cache, or a run with many folded comments re-reads
// every changed file once per comment.
export async function resolveReviewAnchors<T extends AnchorCandidate>(
  comments: T[],
  opts: {
    diffs: ParsedFileDiff[];
    readFile: (p: string) => Promise<string | null>;
    changedFiles: string[];
    disallowLineGuess?: boolean;
  },
): Promise<{ postable: Array<T & ResolvedAnchor>; folded: Array<T & ResolvedAnchor> }> {
  const cache = new Map<string, Promise<string | null>>();
  const readFile = (p: string): Promise<string | null> => {
    const hit = cache.get(p);
    if (hit) return hit;
    const pending = opts.readFile(p).catch(() => null);
    cache.set(p, pending);
    return pending;
  };
  const postable: Array<T & ResolvedAnchor> = [];
  const folded: Array<T & ResolvedAnchor> = [];
  for (const c of comments) {
    const resolved = await resolveInlineAnchor(c, {
      diffs: opts.diffs,
      readFile,
      changedFiles: opts.changedFiles,
      disallowLineGuess: opts.disallowLineGuess,
    });
    const merged = { ...c, ...resolved } as T & ResolvedAnchor;
    // BOOP-357: a line-guessed finding (snippet did not match, but the
    // path is in the PR's changed-file set) stays postable — it is not
    // demoted to prose-only — while `anchored` remains false.
    if (hasPostableLine(resolved)) postable.push(merged);
    else folded.push(merged);
  }
  return { postable, folded };
}

// resolveInsideRepo guards a model-supplied path against a `..`
// escape. Mirrors tools.ts's read_file guard so a hostile PR cannot
// make the resolver read a file outside the cloned repo.
function resolveInsideRepo(repoDir: string, p: string): string {
  const root = path.resolve(repoDir);
  const resolved = path.resolve(root, p);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`path escapes repo: ${p}`);
  }
  return resolved;
}

// readRepoFileText reads a repo-relative path for the resolver,
// returning null on any error (a missing file just means "no content
// fallback"). The path is guarded before the read. This helper only
// reads; it does not apply the setup-manifest denylist, so a caller
// that puts the bytes in front of a model owns that check. The line
// resolver does not serve content (§ only compares it), and BOOP-316's
// evidence pack does serve it — so `evidence.ts` applies
// `isSetupManifestPath` before calling this.
export async function readRepoFileText(
  fs: FsLike,
  repoDir: string,
  p: string,
): Promise<string | null> {
  try {
    const resolved = resolveInsideRepo(repoDir, p);
    const data = await fs.readFile(resolved, "utf8");
    return typeof data === "string" ? data : data.toString("utf8");
  } catch {
    return null;
  }
}

// fetchDiffForAnchoring runs `git diff <range>` and parses it. Returns
// null when the range is unsafe or git fails; the caller then resolves
// against an empty diff list, which folds every snippet comment rather
// than anchoring one to raw file content.
export async function fetchDiffForAnchoring(
  execFile: ExecFileLike,
  repoDir: string,
  range: string | undefined,
  opts: { timeoutMs?: number; maxBytes?: number; log?: LogFn } = {},
): Promise<ParsedFileDiff[] | null> {
  if (typeof range !== "string" || range.length === 0 || range.startsWith("-")) {
    return null;
  }
  const maxBytes = opts.maxBytes ?? 8_000_000;
  try {
    const out = await execFile("git", ["diff", range], {
      cwd: repoDir,
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: maxBytes,
    });
    return parseUnifiedDiff(String(out?.stdout ?? ""));
  } catch (err) {
    opts.log?.("anchor", "git diff for anchoring failed; using file fallback", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}
