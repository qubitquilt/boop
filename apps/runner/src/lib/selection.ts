// BOOP-297: the deterministic file-selection decision.
//
// This module is the pure half of the selection surface. It holds four
// things, in order:
//   - the glob matcher (expandBraces / globToRegExp / matchGlobs),
//   - `selectFiles`, the pure function of (inputs, options) ->
//     decisions,
//   - the renderers: the prompt scope block, the coverage footer, and
//     the preview table,
//   - the summary helpers: `hasSelectionFooter` (the append dedupe) and
//     `previewExitCode` (the dry run's exit contract).
//
// The built-in gate lists and the `.boop/review.yaml` loader live in
// `selection_rules.ts`; the git collector and the shared `runSelection`
// entry point live in `selection_collect.ts`.
//
// The selector runs before any LLM call, so the model never spends
// tokens on a vendored bundle, a lockfile, a binary, or a secret path.
// The reasons are ordered the same way Open Code Review orders them
// (see docs/competitive-landscape.md §5.1):
//
//   binary -> secret -> user_exclude -> user_include (bypass) ->
//   unsupported_ext -> default_exclude
//
// then the two post-gates that "keep but never dispatch":
//
//   deleted (the file has no new-side content) -> too_large
//
// Two invariants are load-bearing and tested:
//   1. A secret path is NEVER re-admitted, not even by a user include
//      rule. The secret gate runs before the include bypass.
//   2. Selection is an optimization, never a gate. Any failure in the
//      collector degrades to "review everything the scope names" — the
//      pre-ticket behaviour. A selector bug must not be able to erase
//      a review.
//
// BOOP-358: the scope — the range and the changed-file set the
// selection is made about — belongs to `diff_scope.ts`. This module
// decides WHICH of the scope's files get reviewed; it never decides
// what the scope is.
//
// The same pure function backs both the real run and `--preview`, so
// the dry run and the review cannot drift.

import path from "node:path";
import {
  DEFAULT_EXCLUDE_GLOBS,
  DEFAULT_MAX_LINES_PER_FILE,
  SECRET_GLOBS,
  SUPPORTED_BASENAMES,
  SUPPORTED_EXTENSIONS,
} from "./selection_rules.ts";

export type SelectionReason =
  | "review"
  | "binary"
  | "secret"
  | "user_exclude"
  | "user_include"
  | "unsupported_ext"
  | "default_exclude"
  | "deleted"
  | "too_large";

/**
 * The size the numstat read measured. The three fields travel
 * together because a half-measured file is not a state the selector
 * can interpret: `added` without `deleted` has no ceiling to compare
 * against, and no size for the planner.
 */
export type SelectionSize = {
  /** Added lines; 0 when binary. */
  added: number;
  /** Deleted lines; 0 when binary. */
  deleted: number;
  /** `git diff --numstat` reports `-\t-\t<path>` for a binary change. */
  binary: boolean;
};

export type SelectionInput = {
  path: string;
  /**
   * Absent when the size was not measured. An unknown size must not
   * read as a measured zero; it also has no partial shape a caller
   * can accidentally construct.
   */
  size?: SelectionSize;
  /**
   * `git diff --name-status` letter: A, M, D, ... Absent when the
   * status read failed: unknown is not "M", and it is not "D". The
   * status read is independent of the size read.
   */
  status?: string;
};

export type FileDecision = {
  path: string;
  willReview: boolean;
  reason: SelectionReason;
  /** The matched glob / secret rule, when a glob decided the file. */
  detail?: string;
  // BOOP-300: the file's added + deleted lines. The chunk planner
  // packs files by size, and this is where it learns a file's
  // size — the decision itself is unchanged.
  //
  // Optional on purpose: a decision built by hand (a fixture, a
  // caller that never measured the file) has no size, and saying
  // "0 lines" would let an unsized file be packed into a chunk
  // with others. The planner reviews an unsized file on its own.
  changedLines?: number;
};

export type SelectionOptions = {
  /** User globs that bypass the default gates (except secrets). */
  include: string[];
  /** User globs that drop a file before the default gates. */
  exclude: string[];
  /** Built-in default-exclude globs. Overridable; [] disables them. */
  defaultExclude?: string[];
  /** Extension allowlist (without the leading dot). */
  allowExtensions?: readonly string[];
  /** Per-file added+deleted line ceiling for the too_large gate. */
  maxLinesPerFile?: number;
};

export type SelectionResult = {
  /** The scope's range. The decisions were computed over it. */
  range: string;
  decisions: FileDecision[];
  /** Paths the review covers. Deliberately distinct from
   *  `excludedDecisions`: this is the flat list the prompt block
   *  renders, that one carries the per-file reason. */
  reviewedPaths: string[];
  /** Every file the selector dropped, with its reason. */
  excludedDecisions: FileDecision[];
};

// --- glob matching ------------------------------------------------------

/** Expand `{a,b}` alternations into separate globs. */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [glob];
  const prefix = glob.slice(0, open);
  const suffix = glob.slice(close + 1);
  const body = glob.slice(open + 1, close);
  const parts: string[] = [];
  let level = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = body[i];
    if (c === "{" && i < body.length) level++;
    else if (c === "}" && i < body.length) level--;
    else if ((c === "," && level === 0) || i === body.length) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  const out: string[] = [];
  for (const part of parts) {
    for (const sub of expandBraces(prefix + part + suffix)) out.push(sub);
  }
  return out;
}

const REGEX_SPECIAL = /[.+^$|()[\]\\]/;

/**
 * Translate a single (brace-expanded) glob to an anchored, case-
 * insensitive RegExp over a POSIX relative path.
 *
 *   `**\/` matches zero or more directories, so `**\/fixtures/**`
 *   matches `fixtures/a` and `src/fixtures/a`.
 *   A glob with no `/` matches the basename at any depth, matching
 *   gitignore intuition (`*.lock` catches `sub/Cargo.lock`).
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  const anchored = glob.includes("/") ? glob : `**/${glob}`;
  let i = 0;
  while (i < anchored.length) {
    const c = anchored[i]!;
    if (c === "*") {
      if (anchored[i + 1] === "*") {
        if (anchored[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    if (c === "/") {
      re += "/";
      i++;
      continue;
    }
    re += REGEX_SPECIAL.test(c) ? `\\${c}` : c;
    i++;
  }
  return new RegExp(`^(?:${re})$`, "i");
}

/** Return the first glob that matches `filePath`, or null. */
export function matchGlobs(
  filePath: string,
  globs: readonly string[],
): string | null {
  const p = filePath.replace(/^\.\//, "");
  for (const glob of globs) {
    for (const expanded of expandBraces(glob)) {
      if (globToRegExp(expanded).test(p)) return glob;
    }
  }
  return null;
}

// --- the pure selector --------------------------------------------------

function isSupportedPath(filePath: string, allow: readonly string[]): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext) return allow.includes(ext);
  return SUPPORTED_BASENAMES.includes(base);
}

function isDeleted(status: string | undefined): boolean {
  return typeof status === "string" && status.toUpperCase().startsWith("D");
}

/**
 * selectFiles is the pure decision function: same inputs, same output,
 * always. Ordering is the contract (see the file header).
 */
export function selectFiles(
  inputs: readonly SelectionInput[],
  options: SelectionOptions,
): FileDecision[] {
  const allow = options.allowExtensions ?? SUPPORTED_EXTENSIONS;
  const defaults = options.defaultExclude ?? DEFAULT_EXCLUDE_GLOBS;
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;

  const decisions = inputs.map((input): Omit<FileDecision, "changedLines"> => {
    const p = input.path;
    const size = input.size;
    // 1. Binary — cheapest and most certain; a binary diff is unusable.
    //    An unmeasured file is not binary: it is reviewed.
    if (size?.binary === true) {
      return { path: p, willReview: false, reason: "binary" };
    }
    // 2. Secret — before the include bypass so secrets are never
    //    re-admitted by any rule.
    const secret = matchGlobs(p, SECRET_GLOBS);
    if (secret) {
      return { path: p, willReview: false, reason: "secret", detail: secret };
    }
    // 3. User exclude.
    const userExclude = matchGlobs(p, options.exclude);
    if (userExclude) {
      return { path: p, willReview: false, reason: "user_exclude", detail: userExclude };
    }
    // 4. User include — a bypass: review immediately.
    const userInclude = matchGlobs(p, options.include);
    if (userInclude) {
      // A deleted file still has no new-side content to review, so the
      // deleted post-gate outranks even an explicit include.
      if (isDeleted(input.status)) {
        return { path: p, willReview: false, reason: "deleted" };
      }
      return { path: p, willReview: true, reason: "user_include", detail: userInclude };
    }
    // 5. Unsupported extension.
    if (!isSupportedPath(p, allow)) {
      return { path: p, willReview: false, reason: "unsupported_ext" };
    }
    // 6. Default-exclude globs.
    const defaultMatch = matchGlobs(p, defaults);
    if (defaultMatch) {
      return { path: p, willReview: false, reason: "default_exclude", detail: defaultMatch };
    }
    // Post-gates.
    // Deleted: the file has no new-side content, so it is kept for
    // context but never dispatched.
    if (isDeleted(input.status)) {
      return { path: p, willReview: false, reason: "deleted" };
    }
    // Too large: the per-file diff (added + deleted lines) exceeds the
    // configured ceiling. Only a measured size can fail this gate: an
    // unknown size must not read as a confident zero NOR as too large.
    if (size && size.added + size.deleted > maxLines) {
      return { path: p, willReview: false, reason: "too_large" };
    }
    return { path: p, willReview: true, reason: "review" };
  });

  // BOOP-300: stamp each decision with the file's diff size. The
  // gates above do not care about it; the chunk planner does.
  return decisions.map((decision, i) => {
    const size = inputs[i]?.size;
    if (!size) {
      // An unmeasured file has no size. Stamping it 0 would let the
      // planner pack it with others; a decision with no number makes
      // the planner review it on its own.
      return decision;
    }
    return {
      ...decision,
      changedLines: Math.max(0, size.added) + Math.max(0, size.deleted),
    };
  });
}

// --- rendering ----------------------------------------------------------

const REASON_LABEL: Record<SelectionReason, string> = {
  review: "reviewed",
  binary: "binary file",
  secret: "secret path (never reviewed)",
  user_exclude: "excluded by .boop/review.yaml",
  user_include: "included by .boop/review.yaml",
  unsupported_ext: "unsupported file type",
  default_exclude: "default-excluded (generated, vendored, or build output)",
  deleted: "deleted file (no new code)",
  too_large: "diff too large",
};

function reasonLabel(reason: SelectionReason): string {
  return REASON_LABEL[reason] ?? reason;
}

/**
 * The coverage footer's headline. Rendered as a blockquote line
 * (`> **Coverage:** …`); the summary stage dedupes on that rendered
 * line via `hasSelectionFooter`, never on this bare marker.
 */
export const SELECTION_FOOTER_MARKER = "**Coverage:**";

/**
 * hasSelectionFooter reports whether a summary already carries a
 * coverage footer or degraded note. The match is anchored to the
 * rendered blockquote line (`> **Coverage:** …`), never the bare
 * marker, so narrator prose that happens to contain "**Coverage:**"
 * cannot suppress the real footer — and a degraded note is never
 * swallowed either.
 */
export function hasSelectionFooter(summary: string): boolean {
  return /^[ \t]*>[ \t]*\*\*Coverage:\*\*/m.test(summary);
}

const FOOTER_MAX_FILES = 25;

/**
 * renderSelectionFooter builds the summary's coverage footer: what was
 * not reviewed and why. Appended mechanically by the summary stage, so
 * it survives every narrator path including the placeholder.
 */
export function renderSelectionFooter(result: SelectionResult): string {
  const excluded = result.excludedDecisions;
  const total = result.decisions.length;
  if (excluded.length === 0 || total === 0) return "";
  const reviewed = result.reviewedPaths.length;
  const shown = excluded.slice(0, FOOTER_MAX_FILES);
  const lines: string[] = [
    "---",
    "",
    `> ${SELECTION_FOOTER_MARKER} ${reviewed} of ${total} changed file${total === 1 ? "" : "s"} reviewed` +
      ` before the model ran; ${excluded.length} skipped by deterministic selection.`,
    ">",
  ];
  for (const d of shown) {
    const why = d.detail ? `${reasonLabel(d.reason)} (${d.detail})` : reasonLabel(d.reason);
    lines.push(`> - \`${d.path}\` — ${why}`);
  }
  if (excluded.length > shown.length) {
    lines.push(`> - …and ${excluded.length - shown.length} more.`);
  }
  return lines.join("\n");
}

/**
 * renderSelectionDegradedNote is the summary line a DEGRADED selection
 * run gets instead of a footer. Without it a run whose collector failed
 * would post a summary indistinguishable from a full-coverage run — the
 * author would read silence as "everything was reviewed".
 */
export function renderSelectionDegradedNote(reason: string): string {
  return [
    "---",
    "",
    `> ${SELECTION_FOOTER_MARKER} the deterministic file selector did not run (${reason}).` +
      " Every changed file was in scope, so no per-file coverage footer is available.",
  ].join("\n");
}

const SCOPE_MAX_FILES = 60;

/**
 * renderSelectionBlock is the prompt block that tells the walkthrough,
 * experts, and narrator what is in scope. It does not narrow the
 * git_diff tool range — the model can still read anything — it scopes
 * *findings* to the selected files so excluded noise cannot become a
 * comment.
 */
export function renderSelectionBlock(result: SelectionResult): string {
  const total = result.decisions.length;
  if (total === 0) return "";
  const reviewed = result.reviewedPaths;
  // Every changed file was excluded (a lockfile-only or generated-only
  // PR). Tell the model explicitly, rather than omitting the block and
  // leaving the whole diff to be reviewed by default.
  if (reviewed.length === 0) {
    return [
      "## Review scope (deterministic selection)",
      "",
      `All ${total} changed file${total === 1 ? "" : "s"} were skipped by deterministic selection` +
        " (binary, secret, generated, vendored, build output, deleted, or too large).",
      "Report no findings for this PR unless a file is genuinely reviewable; if so, say why selection was wrong.",
    ].join("\n");
  }
  const shown = reviewed.slice(0, SCOPE_MAX_FILES);
  const lines: string[] = [
    "## Review scope (deterministic selection)",
    "",
    "A deterministic selector chose which changed files this review",
    "covers. Report findings only on these files:",
    "",
  ];
  for (const p of shown) lines.push(`- ${p}`);
  if (reviewed.length > shown.length) {
    lines.push(`- …and ${reviewed.length - shown.length} more.`);
  }
  if (result.excludedDecisions.length > 0) {
    const n = result.excludedDecisions.length;
    lines.push(
      "",
      `${n} other changed file${n === 1 ? " was" : "s were"} skipped` +
        " (binary, secret, generated, vendored, build output, deleted, or too large).",
      "Do not report findings on the skipped files even though `git diff` can show them.",
    );
  }
  lines.push(
    "",
    "If a finding genuinely requires an excluded file as context, read it, but keep the finding anchored to an in-scope file.",
  );
  return lines.join("\n");
}

/**
 * previewExitCode is the `--preview` exit contract: 0 for a resolved
 * scope (including a PR that changes nothing), 1 only when the scope
 * could not be established. Extracted so the decision is testable
 * without loading the script, which runs `main()` on import.
 */
export function previewExitCode(scopeResolved: boolean): number {
  return scopeResolved ? 0 : 1;
}

/**
 * renderPreviewTable is the human-facing `--preview` output. One line
 * per file, aligned, with the reason. `[x]` = will review.
 */
export function renderPreviewTable(result: SelectionResult): string {
  const rows = result.decisions
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path));
  if (rows.length === 0) return "(no changed files in range)";
  const width = Math.min(
    60,
    rows.reduce((m, r) => Math.max(m, r.path.length), 0),
  );
  const lines = [`Selection over ${result.range}`, ""];
  for (const r of rows) {
    const mark = r.willReview ? "[x]" : "[ ]";
    const p = r.path.length > width ? `…${r.path.slice(-(width - 1))}` : r.path.padEnd(width);
    const why = r.detail ? `${reasonLabel(r.reason)} (${r.detail})` : reasonLabel(r.reason);
    lines.push(`${mark} ${p}  ${why}`);
  }
  lines.push(
    "",
    `${result.reviewedPaths.length} of ${rows.length} file${rows.length === 1 ? "" : "s"} will be reviewed.`,
  );
  return lines.join("\n");
}