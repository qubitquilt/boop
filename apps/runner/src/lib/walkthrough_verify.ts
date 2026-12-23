// BOOP-327: verified context handoff.
//
// Qodo validates every file and line pointer in the context agent's
// walkthrough against the repository before the findings agents
// consume it (competitive landscape §10.2, Q4). A downstream expert
// cannot reason from a pointer that does not resolve, and a
// hallucinated path is the cheapest hallucination to catch.
//
// The walkthrough prompt asks for files + function names. This module
// extracts the file-shaped tokens, checks each against the checkout,
// and drops the bullet lines that cite a path which does not exist.
// Two rules keep it safe:
//
//   1. Fail-open. A verification error (no fs seam, a stat failure, a
//      malformed line) keeps the original walkthrough. Losing shared
//      context is worse than forwarding a suspicious pointer.
//   2. Conservative extraction. Only tokens that look like file paths
//      are checked: backticked tokens with a path separator or a known
//      source extension, plus bare `dir/file.ext` tokens. A function
//      name, an identifier, or prose never reaches the checker.
//
// The survey's guard (BOOP-1371) is this guard applied to contract
// cards instead of to a walkthrough: every path and symbol a card
// names has to resolve in the checkout, because a card that names
// code which is not there would send a packet after it. Both rules
// above hold there too.

import path from "node:path";
import type { ContractCard, FsLike } from "../types.ts";

/** Extensions the walkthrough is expected to cite. */
const REFERENCE_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "go", "py", "pyi", "rb", "java", "kt", "kts", "scala",
  "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "fs",
  "php", "swift", "m", "mm", "dart", "lua", "ex", "exs",
  "sql", "graphql", "gql", "proto", "sh", "bash", "zsh",
  "yaml", "yml", "json", "jsonc", "toml", "ini", "cfg",
  "md", "mdx", "txt", "rst", "css", "scss", "sass", "less",
  "html", "htm", "vue", "svelte", "astro",
] as const;

const FILE_EXT_RE = new RegExp(
  `\\.(${REFERENCE_EXTENSIONS.join("|")})$`,
  "i",
);
// A path token: at least one slash, no spaces, no range/diff syntax.
// Each segment is parsed once as dot-separated pieces whose class
// excludes the dot, so the extension dot is a piece separator and
// no quantifier competes with the extension run for the same
// characters. Backtracking over the pieces still picks the
// rightmost viable extension dot, exactly as the segment-wide
// class did.
// One path segment, shared by the first segment and the slash loop
// below so the piece class lives in exactly one place.
const BARE_SEGMENT_SRC = String.raw`(?:[\w@+-]+|\.[\w@+-]*)(?:\.[\w@+-]*)*`;
const BARE_PATH_RE = new RegExp(
  String.raw`(?<![\w./])${BARE_SEGMENT_SRC}(?:\/${BARE_SEGMENT_SRC})+\.[A-Za-z0-9]+\b`,
  "g",
);
const BACKTICK_RE = /`([^`\n]+)`/g;

// BARE_PATH_AT applies BARE_PATH_RE at one position (sticky). The global
// form retried the pattern from every position of a token run, which is
// quadratic on a long run of `@`/`+`/`-` (characters the start
// lookbehind lets through). A failed attempt at a position the
// lookbehind accepts means every later position of that run fails too
// (the token class is suffix-closed before the slash-delimited
// repetitions), so the scan skips the run; a position the lookbehind
// rejects costs one O(1) attempt. The dot-piece form above matches
// at exactly the same positions with the same extents as the
// segment-wide class it replaced (backtracking over the pieces
// tries extension dots right-to-left, segment by segment), so the
// skip argument is unchanged.
const BARE_PATH_AT = new RegExp(BARE_PATH_RE.source, "y");
const BARE_TOKEN_CHAR = /[\w.@+-]/;
const BARE_START_BLOCKER = /[\w./]/;

// Exported for unit tests.
export function* barePathMatches(text: string): Generator<RegExpExecArray> {
  let cursor = 0;
  while (cursor < text.length) {
    BARE_PATH_AT.lastIndex = cursor;
    const match = BARE_PATH_AT.exec(text);
    if (match) {
      yield match;
      cursor = BARE_PATH_AT.lastIndex;
      continue;
    }
    const before = cursor > 0 ? text[cursor - 1]! : "";
    if (BARE_TOKEN_CHAR.test(text[cursor]!) && !BARE_START_BLOCKER.test(before)) {
      while (cursor < text.length && BARE_TOKEN_CHAR.test(text[cursor]!)) cursor += 1;
    } else {
      cursor += 1;
    }
  }
}

/**
 * extractReferenceCandidates returns the likely file paths in a
 * walkthrough, in first-seen order and deduplicated.
 */
export function extractReferenceCandidates(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string, allowFilename = false): void => {
    const token = raw.trim().replace(/^\.\//, "");
    if (!token || token.includes(" ") || token.includes("\0")) return;
    // Ranges, URLs, and line suffixes are not paths.
    if (token.includes("...") || token.includes("://")) return;
    if (token.startsWith("/") || token.startsWith("~/")) return;
    const withoutFragment = token.replace(/[#:]\d+(?:-\d+)?$/, "");
    if (!FILE_EXT_RE.test(withoutFragment)) return;
    // A bare filename is ambiguous (could be prose); require a
    // directory segment unless the token was a backticked filename.
    // Bare (non-backticked) tokens must be paths.
    if (!allowFilename && !withoutFragment.includes("/")) return;
    if (seen.has(withoutFragment)) return;
    seen.add(withoutFragment);
    found.push(withoutFragment);
  };

  for (const match of text.matchAll(BACKTICK_RE)) {
    const token = match[1] ?? "";
    // A backticked token may be a bare filename (`AGENTS.md`).
    if (FILE_EXT_RE.test(token.trim().replace(/[#:]\d+(?:-\d+)?$/, ""))) {
      add(token, true);
    }
  }
  for (const match of barePathMatches(text)) {
    add(match[0]);
  }
  return found;
}

type PathState = "present" | "missing" | "unknown";

async function pathState(
  fs: Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>,
  repoDir: string,
  rel: string,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
  stage = "walkthrough",
): Promise<PathState> {
  // Resolve the root first: a relative BOOP_REPO_DIR would otherwise
  // compare a relative prefix with an absolute target and reject every
  // real file.
  const rootDir = path.resolve(repoDir);
  const abs = path.resolve(rootDir, rel);
  const root = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  // A traversal-shaped reference is definitively not a repo file.
  if (abs !== rootDir && !abs.startsWith(root)) return "missing";
  try {
    if (typeof fs.stat === "function") {
      await fs.stat(abs);
      return "present";
    }
    await fs.readFile(abs, "utf8");
    return "present";
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    // A permission error, EMFILE, or an unexpected stat failure does
    // not prove the file is absent. Keep the pointer (fail-open) and
    // record why the check could not answer.
    log?.(stage, "reference check failed open", {
      path: rel,
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return "unknown";
  }
}

export type VerifiedWalkthrough = {
  walkthrough: string;
  /** Paths the walkthrough cited that do not resolve. */
  invalid: string[];
};

/**
 * The pre-built path-lookup index for a changed-file set.
 *
 * Build once with {@link buildChangedPathIndex} and reuse across
 * every card in a survey pass: the changed-file list can run to
 * thousands of entries, and scanning it once per file (per card)
 * turns a cheap function into an O(n^2) bottleneck.
 */
export type ChangedPathIndex = {
  /** The exact-match set: `changedFiles.includes` without scanning. */
  exact: Set<string>;
  /** The basename map: a bare filename to the full paths that carry it. */
  basenames: Map<string, string[]>;
};

/**
 * buildChangedPathIndex builds the path-lookup indexes once.
 *
 * Every card in a survey pass reads the same changed-file list.
 * Scanning it separately for each card would be O(cards × files).
 * Build the indexes once here and look up.
 */
export function buildChangedPathIndex(
  changedPaths: readonly string[] | undefined,
): ChangedPathIndex {
  return {
    exact: changedExactIndex(changedPaths),
    basenames: changedBasenameIndex(changedPaths),
  };
}

/**
 * changedBasenameIndex maps a bare filename to the repo-relative
 * paths that carry it.
 *
 * A walkthrough cites `OptionSummary.module.scss` far more often
 * than the full `lib/components/showroom2/checkout/optionSummary/
 * OptionSummary.module.scss`. The bare name does not resolve at
 * the repo root, so the checker called it missing and dropped the
 * line — losing the model's analysis of a file the PR really does
 * change. On 2026-10-21 that cost 4 of the PR's 14 changed files
 * their walkthrough coverage.
 *
 * The index is the PR's own changed-file set: a bare name that
 * exactly one changed file carries resolves to that file. A name
 * several changed files share stays unresolved — the reference is
 * genuinely ambiguous, and the checker's usual verdict applies.
 */
export function changedBasenameIndex(changedPaths: readonly string[] | undefined): Map<string, string[]> {
  const index = new Map<string, string[]>();
  if (!changedPaths || changedPaths.length === 0) return index;
  for (const p of changedPaths) {
    if (typeof p !== "string" || !p.includes("/")) continue;
    const base = p.slice(p.lastIndexOf("/") + 1);
    if (!base) continue;
    const bucket = index.get(base);
    if (bucket) bucket.push(p);
    else index.set(base, [p]);
  }
  return index;
}

/**
 * The changed-file set answers "is this a changed file", not "can I
 * read it". A reference that names a changed file exactly — bare or
 * full path — is real, even when the worktree no longer has it: a
 * removal-shaped PR's walkthrough cites the files it removes, and
 * the file those cite existed in the PR.
 */
function changedExactIndex(changedPaths: readonly string[] | undefined): Set<string> {
  return new Set(changedPaths ?? []);
}

/**
 * verifyWalkthroughReferences drops every line that cites a path which
 * does not exist in the checkout. Never throws; on an unexpected error
 * the original text is returned.
 *
 * `opts.changedPaths` is the PR's changed-file set — the same set
 * `ctx.changedPaths` carries. A bare filename that exactly one of
 * those files carries resolves to it — the model abbreviated the
 * path, and the file is real. `opts.log`, when given, receives one
 * line per dropped reference.
 */
export async function verifyWalkthroughReferences(
  walkthrough: string,
  repoDir: string | null | undefined,
  fs: (Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>) | null | undefined,
  opts?: {
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    changedPaths?: readonly string[];
  },
): Promise<VerifiedWalkthrough> {
  const original: VerifiedWalkthrough = { walkthrough, invalid: [] };
  if (!walkthrough || !repoDir || !fs) return original;
  const { log, changedPaths } = opts ?? {};
  try {
    const candidates = extractReferenceCandidates(walkthrough);
    if (candidates.length === 0) return original;
    const changedBasenames = changedBasenameIndex(changedPaths);
    const changedExact = changedExactIndex(changedPaths);
    const invalid: string[] = [];
    for (const rel of candidates) {
      // A reference that names a changed file exactly is that
      // file, abbreviated or not. It is not missing.
      if (changedExact.has(rel)) continue;
      // A bare filename that exactly one changed file carries is
      // that file, abbreviated. It is not missing.
      if (!rel.includes("/") && changedBasenames.get(rel)?.length === 1) continue;
      if ((await pathState(fs, repoDir, rel, log)) === "missing") invalid.push(rel);
    }
    if (invalid.length === 0) return original;
    const invalidSet = new Set(invalid);
    // Drop a line only when the line itself cites an unresolved path.
    // A substring match would drop a line that cites `docs/README.md`
    // because an unrelated bare `README.md` is invalid.
    const kept = walkthrough
      .split("\n")
      .filter((line) => {
        const refs = extractReferenceCandidates(line);
        return !refs.some((rel) => invalidSet.has(rel));
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    for (const rel of invalid) {
      log?.("walkthrough", "dropped unresolved walkthrough reference", {
        path: rel,
      });
    }
    return { walkthrough: kept, invalid };
  } catch (err) {
    log?.("walkthrough", "reference verification failed open", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return original;
  }
}

// --- contract cards (BOOP-1371) ----------------------------------------
//
// The survey's guard is this guard, applied to the cards instead of
// to a walkthrough. A card names the files a contract lives in, the
// callers that depend on it, and a line about what changed; every
// path and symbol in those has to resolve in the checkout, because a
// card that names code which is not there would send a packet after
// it.
//
// The two properties of the guard above hold here too:
//
//   1. Fail-open. A check that cannot answer (no fs seam, an
//      unreadable file, a permission error) keeps the card. An
//      unanswerable check is not a failed one.
//   2. Conservative. Only path-shaped tokens are checked, and a
//      symbol is checked only where the card says it lives. An
//      identifier cannot be verified without knowing the language's
//      scoping rules, so a symbol the card does not place is kept.
//
// A card that names a reference which is DEFINITELY missing is
// rejected. One bad card does not erase the cards around it: the
// rejected card is dropped, the rest survive, and an empty set is the
// caller's cue to fall back.

/** One rejected card and why it did not survive. */
export type RejectedContractCard = {
  contract: string;
  reason: string;
};

export type VerifiedContractCards = {
  /** The cards whose references resolve. */
  cards: Omit<ContractCard, "ranges">[];
  /** The cards that were dropped, with the reason. */
  rejected: RejectedContractCard[];
};

// CALLER_SEPARATOR splits a caller into the file the call site lives
// in and the symbol that makes it: `src/lib/x.ts::doThing`.
const CALLER_SEPARATOR = "::";

// normalizeRelPath drops the `./` prefix a model sometimes writes.
function normalizeRelPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "");
}

/**
 * splitCaller reads a caller entry.
 *
 * A caller with no `path::` prefix is a bare symbol: the guard
 * cannot place it, so it is kept unverified (see the conservative
 * rule above).
 */
function splitCaller(caller: string): { path: string | null; symbol: string } {
  const at = caller.lastIndexOf(CALLER_SEPARATOR);
  if (at <= 0) return { path: null, symbol: caller.trim() };
  return {
    path: normalizeRelPath(caller.slice(0, at)),
    symbol: caller.slice(at + CALLER_SEPARATOR.length).trim(),
  };
}

/**
 * symbolNeedle is the text a symbol is searched for.
 *
 * The last segment of a qualified name, without the call
 * punctuation: `doThing()` and `client.doThing()` both look for
 * `doThing`. The receiver is dropped on purpose — the file says
 * `client.doThing()`, `svc.doThing()`, or `doThing()`, and the
 * receiver is the one part that varies.
 */
function symbolNeedle(symbol: string): string {
  const cleaned = symbol.replace(/[()]/g, "").trim();
  const last = cleaned.split(".").pop() ?? cleaned;
  return last.trim();
}

/**
 * symbolState answers whether a symbol is in the file the card names.
 *
 * "unknown" covers every case the check cannot decide: an unreadable
 * file, a permission error, a symbol with no searchable text. The
 * caller keeps the card in that case.
 */
async function symbolState(
  fs: Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>,
  repoDir: string,
  rel: string,
  symbol: string,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<PathState> {
  const needle = symbolNeedle(symbol);
  if (!needle) return "unknown";
  const rootDir = path.resolve(repoDir);
  const abs = path.resolve(rootDir, rel);
  const root = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  if (abs !== rootDir && !abs.startsWith(root)) return "missing";
  let content: string;
  try {
    const raw = await fs.readFile(abs, "utf8");
    content = typeof raw === "string" ? raw : String(raw);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    log?.("survey", "contract symbol check failed open", {
      path: rel,
      symbol,
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return "unknown";
  }
  return content.includes(needle) ? "present" : "missing";
}

type CardVerdict = { ok: true } | { ok: false; reason: string };

/**
 * verifyOneCard checks one card's references.
 *
 * The paths come first: a card that names a file which is not there
 * is rejected before its symbols are read. Then the symbols, each
 * checked in the file the card placed it in.
 */
async function verifyOneCard(
  card: Omit<ContractCard, "ranges">,
  repoDir: string,
  fs: Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>,
  opts: {
    changedExact: Set<string>;
    changedBasenames: Map<string, string[]>;
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
): Promise<CardVerdict> {
  const refs: string[] = [];
  for (const file of card.files) refs.push(normalizeRelPath(file));
  for (const caller of card.callers) {
    const { path: callerPath } = splitCaller(caller);
    if (callerPath) refs.push(callerPath);
  }
  // The free-text fields go through the guard's own extractor, so
  // only path-shaped tokens in them are checked.
  for (const text of [card.contract, card.change, card.workflow]) {
    for (const candidate of extractReferenceCandidates(text)) refs.push(candidate);
  }
  // One reference named twice is one reference to check.
  for (const rel of new Set(refs)) {
    if (!rel) continue;
    // A reference that names a changed file exactly is that file.
    if (opts.changedExact.has(rel)) continue;
    // A bare filename that exactly one changed file carries is that
    // file, abbreviated.
    if (!rel.includes("/") && opts.changedBasenames.get(rel)?.length === 1) continue;
    if ((await pathState(fs, repoDir, rel, opts.log, "survey")) === "missing") {
      return { ok: false, reason: `names ${rel}, which does not exist in the checkout` };
    }
  }
  for (const caller of card.callers) {
    const { path: callerPath, symbol } = splitCaller(caller);
    if (!callerPath || !symbol) continue;
    const rel = normalizeRelPath(callerPath);
    // A deleted file has no content to read; the path check above
    // already accepted it because it is a changed file.
    if (opts.changedExact.has(rel)) continue;
    if ((await symbolState(fs, repoDir, rel, symbol, opts.log)) === "missing") {
      return { ok: false, reason: `names ${symbol}, which is not in ${rel}` };
    }
  }
  return { ok: true };
}

/**
 * verifyContractCards drops every card that names a reference which
 * does not exist in the checkout.
 *
 * It never throws: on an unexpected error every card is kept (the
 * fail-open rule above). `opts.scopeChangedFiles` is the changed-file
 * set of the review scope — the same set the survey reads, distinct
 * from the selection-filtered `ctx.changedPaths` the walkthrough's
 * guard uses. A card that names a file in the scope that the selection
 * later discards survives here; the walkthrough's own guard catches it
 * when the packet gets there.
 */
export async function verifyContractCards(
  cards: readonly Omit<ContractCard, "ranges">[],
  repoDir: string | null | undefined,
  fs: (Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>) | null | undefined,
  opts?: {
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    /** The changed-file set of the review scope (not the selection). */
    scopeChangedFiles?: readonly string[];
  },
): Promise<VerifiedContractCards> {
  if (!cards || cards.length === 0) return { cards: [], rejected: [] };
  // No checkout to check against: the guard cannot answer, and an
  // unanswerable check keeps the cards.
  if (!repoDir || !fs) return { cards: [...cards], rejected: [] };
  const { log, scopeChangedFiles } = opts ?? {};
  const changedExact = changedExactIndex(scopeChangedFiles);
  const changedBasenames = changedBasenameIndex(scopeChangedFiles);
  const kept: Omit<ContractCard, "ranges">[] = [];
  const rejected: RejectedContractCard[] = [];
  try {
    for (const card of cards) {
      const verdict = await verifyOneCard(card, repoDir, fs, {
        changedExact,
        changedBasenames,
        log,
      });
      if (verdict.ok) {
        kept.push(card);
        continue;
      }
      rejected.push({ contract: card.contract, reason: verdict.reason });
      log?.("survey", "rejected a contract card", {
        contract: card.contract,
        reason: verdict.reason,
      });
    }
    return { cards: kept, rejected };
  } catch (err) {
    log?.("survey", "contract card verification failed open", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return { cards: [...cards], rejected: [] };
  }
}
