// Linear-time parsing for the Markdown table rows the runner reads.
//
// The findings-table grammar used to be a single regex with several
// lazy quantifiers competing for the same cell boundaries
// (`([^|]+?)`, `([^|`]*?)`, `(.+?)`). On a long row — a narrator
// can emit a multi-KB Summary cell — the engine backtracks
// super-linearly (SonarQube typescript:S8786). These parsers split
// the row once and read each cell by hand, so the work stays linear
// in the row length.
//
// The reconciler (summary_reconcile.ts) and the formatter
// (summary_format.ts) read the same findings-row grammar; they used
// to carry byte-identical copies of the regex. One parser here keeps
// the two from drifting. The also-flagged grammar has one owner
// (summary_format.ts) but lives here beside its sibling so the
// cell-splitting rule has one implementation.
//
// Graceful degradation matches the regexes: a row that does not fit
// the grammar returns null, and the caller decides whether that
// means "skip" (formatter) or "drop" (reconciler).

export type FindingsRowCells = {
  /** The id cell as written (`F1`). */
  id: string;
  /** Letters of the id cell (`F` in `F1`). */
  idPrefix: string;
  /** Digits of the id cell (`1` in `F1`). */
  idNumber: string;
  /** Raw tier cell, emoji prefix included. */
  tierCell: string;
  /** Path cell with one backtick pair stripped. */
  path: string;
  /** Trailing `:digits` of the path cell, or "" when absent. */
  line: string;
  /** Summary cell, pipes rejoined and outer whitespace trimmed. */
  summary: string;
};

export type AlsoFlaggedRowCells = {
  id: string;
  tier: string;
  location: string;
  title: string;
};

const FINDINGS_ID_RE = /^([A-Za-z]+)(\d+)$/;
const DIGITS_RE = /^\d+$/;

/**
 * TIER_WORD is the tier vocabulary the also-flagged section's writer
 * uses (`summary_reconcile.ts` renders it into the raw tier cell), and
 * this module's reader accepts exactly these spellings. One constant,
 * both sides: a fifth tier added to the writer cannot drift past the
 * reader. The Findings table's narrator-facing reader
 * (`summary_format.ts` `tierFromCell`) is deliberately wider — it
 * reads narrator prose, not runner-written cells.
 *
 * Readonly and frozen: `ALSO_FLAGGED_TIERS` below snapshots the
 * values at module load, so a runtime write to the exported map
 * could make the writer emit a tier spelling the reader refuses.
 */
export const TIER_WORD: Readonly<Record<string, string>> = Object.freeze({
  blocking: "Blocking",
  "follow-up": "Follow-up",
  optional: "Optional",
  info: "Info",
} satisfies Record<string, string>);

const ALSO_FLAGGED_TIERS = new Set(Object.values(TIER_WORD));

/**
 * splitRowCells returns the cells of one table row, borders excluded,
 * or null when the line is not a `|`-bordered row. `line.trimEnd()`
 * absorbs the regex's trailing `\s*$`; a row must both start and end
 * with a pipe.
 *
 * Splitting on unescaped pipes is deliberate: the formatter escapes a
 * cell's own pipes as `\|`, and the old grammar's greedy final cell
 * swallowed raw pipes, so an escaped pipe must not end a cell. Escapes
 * stay in the cell text; the consumer unescapes (summary_format.ts
 * `rewriteAlsoFlaggedSection`).
 */
function splitRowCells(line: string): string[] | null {
  const trimmed = line.trimEnd();
  if (trimmed.length < 2 || !trimmed.startsWith("|") || !trimmed.endsWith("|")) {
    return null;
  }
  const cells: string[] = [];
  let current = "";
  const last = trimmed.length - 1;
  for (let i = 1; i < last; i += 1) {
    const ch = trimmed[i]!;
    // An escaped pipe is cell content, never a boundary — but only
    // while more row follows: a `\` sitting against the closing border
    // is a literal backslash, not an escape of the border itself.
    if (ch === "\\" && i + 1 < last && trimmed[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells;
}

/**
 * splitPathCell reads the `File : Line` cell: one optional backtick
 * pair, then a `:digits` suffix that is the line anchor. The regex it
 * replaces only accepted the digits at the cell's end, so a path that
 * itself carries `:digits` keeps them and the last group wins.
 *
 * Returns null for a cell with an interior backtick — the old
 * `[^|`]*?` capture could not contain one, so such a row did not
 * match.
 */
function splitPathCell(cell: string): { path: string; line: string } | null {
  let s = cell;
  if (s.startsWith("`")) s = s.slice(1);
  if (s.endsWith("`")) s = s.slice(0, -1);
  if (s.includes("`")) return null;
  const colon = s.lastIndexOf(":");
  if (colon >= 0) {
    const tail = s.slice(colon + 1);
    if (DIGITS_RE.test(tail)) {
      return { path: s.slice(0, colon), line: tail };
    }
  }
  return { path: s, line: "" };
}

/**
 * parseFindingsRow reads the Findings table row grammar:
 *
 *   | F1 | 🟡 Follow-up | `src/x.ts:10` | nit on naming |
 *
 * The id cell is exactly letters-then-digits; the tier cell must not
 * be empty (a whitespace-only cell is accepted, as the old lazy
 * capture allowed); the location cell is the path cell above; the
 * summary is the rest of the row (raw pipes rejoin, matching the old
 * greedy capture).
 */
export function parseFindingsRow(line: string): FindingsRowCells | null {
  const cells = splitRowCells(line);
  if (!cells || cells.length < 4) return null;
  const idCell = cells[0]!.trim();
  const id = FINDINGS_ID_RE.exec(idCell);
  if (!id) return null;
  const tierCell = cells[1]!.trim();
  // `[^|]+?` required at least one character in the cell: a truly
  // empty tier cell (`||`) did not match the old grammar.
  if (cells[1] === "") return null;
  const rawSummary = cells.slice(3).join("|");
  // `(.+?)` required at least one character; a fully empty cell did
  // not match, while a whitespace-only one did (trimmed by callers).
  if (rawSummary === "") return null;
  const pathCell = splitPathCell(cells[2]!.trim());
  if (!pathCell) return null;
  return {
    id: idCell,
    idPrefix: id[1]!,
    idNumber: id[2]!,
    tierCell,
    path: pathCell.path,
    line: pathCell.line,
    summary: rawSummary.trim(),
  };
}

/**
 * parseAlsoFlaggedRow reads the runner-written overflow row grammar:
 *
 *   | F1 | Blocking | `src/x.ts:10` | title |
 *
 * The tier cell is the plain word (the runner wrote it), so it must
 * be one of the four canonical values exactly.
 */
export function parseAlsoFlaggedRow(line: string): AlsoFlaggedRowCells | null {
  const cells = splitRowCells(line);
  if (!cells || cells.length < 4) return null;
  const tier = cells[1]!.trim();
  if (!ALSO_FLAGGED_TIERS.has(tier)) return null;
  const rawTitle = cells.slice(3).join("|");
  if (rawTitle === "") return null;
  let location = cells[2]!.trim();
  if (location.startsWith("`")) location = location.slice(1);
  if (location.endsWith("`")) location = location.slice(0, -1);
  if (location.includes("`")) return null;
  return {
    id: cells[0]!.trim(),
    tier,
    location,
    title: rawTitle.trim(),
  };
}
