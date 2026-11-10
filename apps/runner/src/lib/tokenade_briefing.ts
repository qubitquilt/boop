// Briefing: the structural context block prepended to the expert and
// narrator prompts.
//
// Counts and paths, never source. The block is multiplied by the
// dispatch width, so it is capped hard and every claim it makes is one
// the index actually supports.

import path from "node:path";
import type { ExecFileLike } from "../types.ts";
import { tokenadeLookup, type TokenadeRelation, type TokenadeSymbolRef } from "./tokenade_index.ts";
import { normalizeRepoPath } from "./tokenade_paths.ts";

/** The briefing block, rendered for the expert prompts. */
export interface TokenadeBriefing {
  /** Rendered, size-capped prompt block. */
  text: string;
  /** Symbols actually resolved. */
  symbolCount: number;
  /** Changed files the index had no symbol for. */
  unresolved: number;
  /** Lookups that failed (timeout, non-zero exit, unparsable output). */
  failedQueries: number;
}

/**
 * Hard cap on the rendered briefing.
 *
 * The block is prepended to THREE expert prompts plus the narrator's,
 * so a 4 KB block costs ~16 KB of context per run before any expert has
 * reasoned about anything.
 */
export const TOKENADE_BRIEFING_CAP_BYTES = 4096;

/** Symbols resolved per briefing. The byte cap is the backstop. */
const BRIEFING_MAX_SYMBOLS = 12;

/** Caller paths listed per symbol. */
const BRIEFING_MAX_PATHS = 4;

/** Suffix appended when the briefing is cut. Reserved from the cap. */
const TRUNCATION_NOTICE = "\n  ... (briefing truncated)\n</code-graph>";

/** One changed file and the symbol name its basename implies. */
export interface BasenameSymbolCandidate {
  symbol: string;
  file: string;
}

/**
 * basenameSymbolCandidates turns changed file paths into the names worth
 * asking about: the basename without its extension, paired with the file
 * it came from. They are candidates, not confirmed symbols: nothing has
 * been looked up yet. A miss costs one lookup returning nothing, so the
 * cheap approximation is the right trade; the pair is what keeps the
 * answer scoped to the changed file.
 */
export function basenameSymbolCandidates(files: string[]): BasenameSymbolCandidate[] {
  const out: BasenameSymbolCandidate[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const symbol = path.basename(file).replace(/\.[^.]+$/, "");
    if (!symbol || seen.has(file)) continue;
    // Skip obvious non-symbols: config, lockfiles, plain data.
    if (/^(package|index|readme|dockerfile|makefile|license|changelog)$/i.test(symbol)) continue;
    seen.add(file);
    out.push({ symbol, file });
  }
  return out;
}

/** Render one resolved definition: name, file, caller count, caller paths. */
function renderSymbol(ref: TokenadeSymbolRef, rel: TokenadeRelation): string {
  const where = ref.filePath ? ` (${ref.filePath}:${ref.startLine || "?"})` : "";
  const callerPaths: string[] = [];
  for (const c of rel.callers) {
    if (!callerPaths.includes(c.filePath)) callerPaths.push(c.filePath);
  }
  const shown = callerPaths.slice(0, BRIEFING_MAX_PATHS);
  const more = callerPaths.length - shown.length;
  const total = Math.max(rel.callersTotal, rel.callers.length);
  // The CLI answers callers by NAME. When several definitions share the
  // name, the caller paths may belong to any of them, so they are not
  // shown at all: a caveat beside another definition's callers is still
  // another definition's callers.
  const ambiguous = rel.targets.length > 1;
  const callers = !rel.callersKnown
    ? "callers not reported by the index"
    : ambiguous
      ? `callers not attributable: the name has ${rel.targets.length} definitions and the CLI matches callers by name`
      : total === 0
        ? "no callers found"
        : `${total} caller${total === 1 ? "" : "s"}: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
  return `  - ${ref.name}${where} — ${callers}`;
}

/**
 * buildTokenadeBriefing produces the structural context block for the
 * changed files. Counts and paths, never source. Returns null when
 * nothing resolves and no lookup failed. When every lookup failed, it
 * returns a short block saying so, so a broken index does not read like
 * a repo with nothing to say.
 *
 * A resolved symbol is kept only when its definition is in the changed
 * file that named it. The query is name-keyed, so an unrelated `parse`
 * elsewhere in the repo would otherwise be presented as context for the
 * PR's `src/parse.ts`. Callers are name-matched by the CLI, so an
 * ambiguous name shows no caller paths at all.
 */
export async function buildTokenadeBriefing(
  execFile: ExecFileLike,
  repoDir: string,
  changedFiles: string[],
  indexedFileCount: number,
): Promise<TokenadeBriefing | null> {
  const wanted = basenameSymbolCandidates(changedFiles).slice(0, BRIEFING_MAX_SYMBOLS);
  if (wanted.length === 0) return null;

  const lines: string[] = [];
  let resolved = 0;
  let unresolved = 0;
  let failedQueries = 0;
  for (const { symbol, file } of wanted) {
    const lookup = await tokenadeLookup(execFile, repoDir, symbol);
    if (lookup.status === "failed") {
      failedQueries++;
      continue;
    }
    if (lookup.status === "invalid" || lookup.status === "not-found") {
      unresolved++;
      continue;
    }
    const targets = lookup.relation.targets
      .filter((t) => normalizeRepoPath(t.filePath) === normalizeRepoPath(file))
      .slice(0, 2);
    if (targets.length === 0) {
      unresolved++;
      continue;
    }
    for (const target of targets) {
      lines.push(renderSymbol(target, lookup.relation));
      resolved++;
    }
  }
  if (resolved === 0) {
    if (failedQueries === 0) return null;
    // Every lookup failed. Returning null here would read as "no
    // structure", which is the one thing this run can prove false.
    const text =
      "<code-graph>\n" +
      `Structural context is unavailable for the changed files: ${failedQueries} symbol lookup(s) failed. ` +
      `Changed files in this PR: ${changedFiles.length}.\n` +
      "</code-graph>";
    return { text, symbolCount: 0, unresolved, failedQueries };
  }

  const notes: string[] = [];
  if (unresolved > 0) {
    notes.push(`${unresolved} changed file(s) had no matching symbol in the index`);
  }
  if (failedQueries > 0) {
    notes.push(`${failedQueries} lookup(s) failed, so this context is partial`);
  }
  const header =
    "<code-graph>\n" +
    `Structural context for the changed files (Tokenade index of the PR checkout, ${indexedFileCount || "?"} files). ` +
    "Counts and paths only — no source. Use read_file or the code_search tool to read anything shown here.\n" +
    `Changed files in this PR: ${changedFiles.length}` +
    (notes.length > 0 ? `; ${notes.join("; ")}.` : ".") +
    "\n";
  let text = header + lines.join("\n") + "\n</code-graph>";

  // The cap is in bytes. Cut on bytes, then drop a partial character
  // the cut left at the end, so the closed form always fits.
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > TOKENADE_BRIEFING_CAP_BYTES) {
    const budget = TOKENADE_BRIEFING_CAP_BYTES - Buffer.byteLength(TRUNCATION_NOTICE);
    text =
      bytes.subarray(0, budget).toString("utf8").replace(/\uFFFD$/, "").trimEnd() + TRUNCATION_NOTICE;
  }
  return { text, symbolCount: resolved, unresolved, failedQueries };
}