// Pre-post summary lint (BOOP-83).
//
// Runs inside `postReview` before `dropUnreferencedPathLineRefs` (and
// catches any husks `dropUnreferencedPathLineRefs` leaves behind) so no
// summary ships with mechanical husks:
//
//   1. Empty code spans (`` / ```` / ` `) and empty parentheses husks
//      ((``), (), ( )) — restored from the canonical findings ledger
//      when exactly one eligible finding unambiguously shares the
//      sentence's context, else stripped cleanly along with dangling
//      punctuation.
//   2. Prose references to finding ids (B2, F5, ...) that have no table
//      row — rewritten to the finding's title fragment when the ledger
//      resolves the id, else dropped; never leaves a dangling id.
//   3. Malformed table shapes the reconciler does not catch — missing
//      separator rows, mismatched separator column counts, unclosed
//      trailing pipes, and unclosed backticks inside table cells.
//
// Pure and deterministic: no LLM call, no changes to
// `dropUnreferencedPathLineRefs`'s matching rules, and clean summaries
// pass through byte-identical.

import type { Finding } from "../types.ts";
import { PREEXISTING_HEADING } from "./preexisting-section.ts";
import { stripLeadingChars, stripTrailingChars } from "./strings.ts";
import {
  ALSO_FLAGGED_HEADING,
  COVERAGE_HEADING,
  narratorTagIndex,
  parseNarratorTag,
} from "./summary_reconcile.ts";
import { parseFindingsRow } from "./table_row.ts";

export type SummaryLintKind =
  | "empty-code-span"
  | "empty-parens"
  | "orphan-id"
  | "broken-table";

export type SummaryLintSample = {
  kind: SummaryLintKind;
  repaired: boolean;
  line: number;
  text: string;
  detail?: string;
};

export type SummaryLintReport = {
  hits: number;
  repaired: number;
  unrepairable: number;
  samples: SummaryLintSample[];
  gaps: string[];
};

export type SummaryLintOptions = {
  findings?: Finding[] | null;
  inlineKeys?: ReadonlySet<string> | null;
  // Post-strip cleanup pass: inspect only empty code spans and empty
  // parens left behind when dropUnreferencedPathLineRefs stripped an
  // unreferenced path:line token.
  husksOnly?: boolean;
};

export type SummaryLintResult = {
  summary: string;
  report: SummaryLintReport;
};

const MAX_SAMPLES = 20;
const TITLE_FRAGMENT_MAX = 80;

const SEPARATOR_LINE_RE = /^\|[\s-:|]+\|\s*$/;
const FENCE_OPEN_RE = /^\s*(?:```|~~~)/;

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "in", "on", "at", "to", "of",
  "for", "by", "as", "is", "are", "was", "were", "be", "been", "being",
  "has", "have", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "must", "can", "it", "its", "this", "that",
  "these", "those", "they", "them", "their", "with", "from", "into", "onto",
  "upon", "no", "not", "so", "than", "then", "when", "where", "which",
  "who", "whom", "whose", "what", "while", "both", "each", "all", "any",
  "some", "such", "more", "most", "other", "another", "own", "ever",
  "never", "also", "just", "too", "very", "here", "there",
]);

const GENERIC_PATH_PARTS = new Set([
  "src", "lib", "internal", "pkg", "cmd", "app", "apps", "packages",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "go", "py", "rs", "java",
  "rb", "md", "yaml", "yml", "json", "toml", "sql", "sh", "bash", "zsh",
]);

const FINDING_ID_PREFIXES = new Set(["B", "F", "O", "I", "Q"]);

export function emptyLintReport(): SummaryLintReport {
  return {
    hits: 0,
    repaired: 0,
    unrepairable: 0,
    samples: [],
    gaps: [],
  };
}

export function mergeLintReports(
  a: SummaryLintReport,
  b: SummaryLintReport | null | undefined,
): SummaryLintReport {
  if (!b || b.hits === 0) return a;
  if (a.hits === 0) return b;
  return {
    hits: a.hits + b.hits,
    repaired: a.repaired + b.repaired,
    unrepairable: a.unrepairable + b.unrepairable,
    samples: [...a.samples, ...b.samples].slice(0, MAX_SAMPLES),
    gaps: [...a.gaps, ...b.gaps],
  };
}

function recordHit(
  report: SummaryLintReport,
  sample: SummaryLintSample,
  gapMessage?: string,
): void {
  report.hits += 1;
  if (sample.repaired) {
    report.repaired += 1;
  } else {
    report.unrepairable += 1;
    if (gapMessage) report.gaps.push(gapMessage);
  }
  if (report.samples.length < MAX_SAMPLES) {
    report.samples.push(sample);
  }
}

// --- Table row splitting + broken table repair --------------------------

function endsWithUnescapedPipe(trimmed: string): boolean {
  if (!trimmed.endsWith("|")) return false;
  let backslashes = 0;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function splitTableCellsRaw(trimmed: string): string[] | null {
  if (trimmed.length < 2 || !trimmed.startsWith("|") || !endsWithUnescapedPipe(trimmed)) {
    return null;
  }
  const cells: string[] = [];
  let current = "";
  const last = trimmed.length - 1;
  for (let i = 1; i < last; i += 1) {
    const ch = trimmed[i]!;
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

function hasInternalUnescapedPipe(text: string): boolean {
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "|") return true;
  }
  return false;
}

function countUnescapedBackticks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "`") count += 1;
  }
  return count;
}

function closeUnbalancedCellBackticks(cell: string): { text: string; changed: boolean } {
  if (countUnescapedBackticks(cell) % 2 === 0) return { text: cell, changed: false };
  const trimmedEnd = stripTrailingChars(cell, " \t");
  const trailing = cell.slice(trimmedEnd.length);
  return { text: `${trimmedEnd}\`${trailing}`, changed: true };
}

function buildSeparatorLine(columnCount: number): string {
  const cols: string[] = [];
  for (let i = 0; i < columnCount; i += 1) cols.push("---");
  return `| ${cols.join(" | ")} |`;
}

function isTableLineStart(line: string): boolean {
  return line.trimStart().startsWith("|");
}

function lintBrokenTables(
  lines: string[],
  report: SummaryLintReport,
): { lines: string[]; changed: boolean } {
  let changed = false;
  const step1: string[] = [];
  let inFence = false;
  let inTable = false;

  // Pass 1a: close unclosed trailing pipes and unclosed backticks inside cells.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      inTable = false;
      step1.push(line);
      continue;
    }
    if (inFence) {
      step1.push(line);
      continue;
    }
    const trimmed = line.trimEnd();
    if (!trimmed.startsWith("|")) {
      inTable = false;
      step1.push(line);
      continue;
    }

    let current = line;
    if (!endsWithUnescapedPipe(trimmed) && (inTable || hasInternalUnescapedPipe(trimmed))) {
      current = trimmed.endsWith(" ") ? `${trimmed}|` : `${trimmed} |`;
      changed = true;
      recordHit(report, {
        kind: "broken-table",
        repaired: true,
        line: i + 1,
        text: trimmed.slice(0, 80),
        detail: "closed missing trailing pipe",
      });
    }

    const curTrimmed = current.trimEnd();
    if (!SEPARATOR_LINE_RE.test(curTrimmed)) {
      const cells = splitTableCellsRaw(curTrimmed);
      if (cells && cells.length >= 2) {
        let cellChanged = false;
        const fixedCells = cells.map((c) => {
          const res = closeUnbalancedCellBackticks(c);
          if (res.changed) cellChanged = true;
          return res.text;
        });
        if (cellChanged) {
          current = `|${fixedCells.join("|")}|`;
          changed = true;
          recordHit(report, {
            kind: "broken-table",
            repaired: true,
            line: i + 1,
            text: curTrimmed.slice(0, 80),
            detail: "closed unclosed backtick in table cell",
          });
        }
      }
    }

    inTable = true;
    step1.push(current);
  }

  // Pass 1b: insert missing separator rows and align separator/row column counts.
  const out: string[] = [];
  inFence = false;
  let activeHeaderCols: number | null = null;
  let prevWasTable = false;

  for (let i = 0; i < step1.length; i += 1) {
    const line = step1[i] ?? "";
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      activeHeaderCols = null;
      prevWasTable = false;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const trimmed = line.trimEnd();
    if (!isTableLineStart(trimmed)) {
      activeHeaderCols = null;
      prevWasTable = false;
      out.push(line);
      continue;
    }

    const cells = splitTableCellsRaw(trimmed);
    const isSep = SEPARATOR_LINE_RE.test(trimmed);

    if (!prevWasTable && cells && cells.length >= 2 && !isSep) {
      activeHeaderCols = cells.length;
      out.push(line);
      prevWasTable = true;

      const next = step1[i + 1] ?? "";
      const nextTrimmed = next.trimEnd();
      if (isTableLineStart(nextTrimmed) && !SEPARATOR_LINE_RE.test(nextTrimmed)) {
        out.push(buildSeparatorLine(cells.length));
        changed = true;
        recordHit(report, {
          kind: "broken-table",
          repaired: true,
          line: i + 1,
          text: trimmed.slice(0, 80),
          detail: "inserted missing table separator",
        });
      }
      continue;
    }

    if (isSep && activeHeaderCols !== null && cells && cells.length !== activeHeaderCols) {
      out.push(buildSeparatorLine(activeHeaderCols));
      changed = true;
      prevWasTable = true;
      recordHit(report, {
        kind: "broken-table",
        repaired: true,
        line: i + 1,
        text: trimmed.slice(0, 80),
        detail: "aligned separator column count",
      });
      continue;
    }

    if (!isSep && activeHeaderCols !== null && cells && cells.length < activeHeaderCols) {
      if (cells.length >= 2) {
        const padded = [...cells];
        while (padded.length < activeHeaderCols) padded.push(" ");
        out.push(`|${padded.join("|")}|`);
        changed = true;
        recordHit(report, {
          kind: "broken-table",
          repaired: true,
          line: i + 1,
          text: trimmed.slice(0, 80),
          detail: "padded missing table cell(s)",
        });
      } else {
        out.push(line);
        recordHit(
          report,
          {
            kind: "broken-table",
            repaired: false,
            line: i + 1,
            text: trimmed.slice(0, 80),
            detail: "malformed table row",
          },
          `summary lint: unrepairable malformed table row at line ${i + 1}`,
        );
      }
      prevWasTable = true;
      continue;
    }

    if (!cells) {
      recordHit(
        report,
        {
          kind: "broken-table",
          repaired: false,
          line: i + 1,
          text: trimmed.slice(0, 80),
          detail: "unclosed table row",
        },
        `summary lint: unrepairable unclosed table row at line ${i + 1}`,
      );
    }

    out.push(line);
    prevWasTable = true;
  }

  return { lines: out, changed };
}

// --- Sentence context + ledger matching ---------------------------------

function splitIdentifierWords(raw: string): string[] {
  const words: string[] = [];
  for (const part of raw.split("_")) {
    if (!part) continue;
    let start = 0;
    for (let i = 1; i < part.length; i += 1) {
      const prev = part[i - 1]!;
      const cur = part[i]!;
      const next = part[i + 1];
      const isUpper = cur >= "A" && cur <= "Z";
      const prevLower = prev >= "a" && prev <= "z";
      const prevUpper = prev >= "A" && prev <= "Z";
      const nextLower = next !== undefined && next >= "a" && next <= "z";
      if (isUpper && (prevLower || (prevUpper && nextLower))) {
        words.push(part.slice(start, i));
        start = i;
      }
    }
    words.push(part.slice(start));
  }
  return words;
}

function tokenizeContext(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.match(/[A-Za-z0-9_]+/g) || [];
  for (const raw of matches) {
    const lower = raw.toLowerCase();
    if (lower.length >= 3 && !STOPWORDS.has(lower)) {
      tokens.add(lower);
    }
    for (const sub of splitIdentifierWords(raw)) {
      const s = sub.toLowerCase();
      if (s.length >= 3 && !STOPWORDS.has(s)) {
        tokens.add(s);
      }
    }
  }
  return tokens;
}

function tokenizePathSegments(filePath: string): Set<string> {
  const tokens = new Set<string>();
  for (const seg of filePath.split(/[/\\.-]/)) {
    const lower = seg.toLowerCase();
    if (lower.length >= 3 && !STOPWORDS.has(lower) && !GENERIC_PATH_PARTS.has(lower)) {
      tokens.add(lower);
    }
    for (const sub of splitIdentifierWords(seg)) {
      const s = sub.toLowerCase();
      if (s.length >= 3 && !STOPWORDS.has(s) && !GENERIC_PATH_PARTS.has(s)) {
        tokens.add(s);
      }
    }
  }
  return tokens;
}

function pathBasename(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

function containsWholeToken(haystackLower: string, needleLower: string): boolean {
  if (!needleLower) return false;
  let pos = haystackLower.indexOf(needleLower);
  while (pos >= 0) {
    const before = pos > 0 ? haystackLower[pos - 1]! : " ";
    const afterIdx = pos + needleLower.length;
    const after = afterIdx < haystackLower.length ? haystackLower[afterIdx]! : " ";
    const beforeOk = !/[a-z0-9_./-]/.test(before);
    const afterOk = !/[a-z0-9_-]/.test(after);
    if (beforeOk && afterOk) return true;
    pos = haystackLower.indexOf(needleLower, pos + 1);
  }
  return false;
}

function containsNarratorId(text: string, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`).test(text);
}

type EligibleFinding = {
  finding: Finding;
  pathLine: string;
  narratorTag: string | null;
  titleTokens: Set<string>;
  pathTokens: Set<string>;
};

function buildEligibleFindings(
  findings: Finding[] | null | undefined,
  inlineKeys: ReadonlySet<string> | null | undefined,
): EligibleFinding[] {
  if (!findings || findings.length === 0) return [];
  const tags = narratorTagIndex(findings);
  const eligible: EligibleFinding[] = [];
  for (const f of findings) {
    if (!f || f.kind === "non-issue") continue;
    if (typeof f.path !== "string" || !f.path || !Number.isInteger(f.line) || (f.line as number) <= 0) {
      continue;
    }
    const pathLine = `${f.path}:${f.line}`;
    if (inlineKeys && !inlineKeys.has(pathLine)) continue;
    const titleSource = (f.title || "").trim() || ((f.body || "").split("\n")[0] ?? "").trim();
    eligible.push({
      finding: f,
      pathLine,
      narratorTag: tags.get(f) ?? null,
      titleTokens: tokenizeContext(titleSource),
      pathTokens: tokenizePathSegments(f.path),
    });
  }
  return eligible;
}

function findMatchingCandidates(
  contextText: string,
  eligible: EligibleFinding[],
): EligibleFinding[] {
  if (!contextText || eligible.length === 0) return [];
  const contextTokens = tokenizeContext(contextText);
  const contextLower = contextText.toLowerCase();

  const matches: EligibleFinding[] = [];
  for (const cand of eligible) {
    if (cand.narratorTag && containsNarratorId(contextText, cand.narratorTag)) {
      matches.push(cand);
      continue;
    }
    const base = pathBasename(cand.finding.path as string).toLowerCase();
    if (
      containsWholeToken(contextLower, (cand.finding.path as string).toLowerCase()) ||
      (base.length >= 4 && containsWholeToken(contextLower, base))
    ) {
      matches.push(cand);
      continue;
    }
    let sharedCount = 0;
    let strongSingle = false;
    for (const t of cand.titleTokens) {
      if (contextTokens.has(t)) {
        sharedCount += 1;
        if (t.length >= 6) strongSingle = true;
      }
    }
    for (const t of cand.pathTokens) {
      if (!cand.titleTokens.has(t) && contextTokens.has(t)) {
        sharedCount += 1;
      }
    }
    if (sharedCount >= 2 || (sharedCount === 1 && strongSingle)) {
      matches.push(cand);
    }
  }
  return matches;
}

function extractSentenceAndClause(
  line: string,
  huskStart: number,
  huskEnd: number,
): { clause: string; sentence: string } {
  let sentStart = 0;
  let inCode = false;
  for (let i = 0; i < huskStart; i += 1) {
    const ch = line[i]!;
    if (ch === "`") inCode = !inCode;
    if (inCode) continue;
    if ((ch === "." || ch === "!" || ch === "?") && /\s/.test(line[i + 1] ?? "")) {
      sentStart = i + 2;
    }
  }
  let sentEnd = line.length;
  inCode = false;
  for (let i = huskEnd; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "`") inCode = !inCode;
    if (inCode) continue;
    if ((ch === "." || ch === "!" || ch === "?") && (i + 1 === line.length || /\s/.test(line[i + 1]!))) {
      sentEnd = i;
      break;
    }
  }
  const sentence = `${line.slice(sentStart, huskStart)} ${line.slice(huskEnd, sentEnd)}`.trim();

  // Clause within the sentence: split at comma, semicolon, em-dash, or " and "/" or ".
  let clauseStart = sentStart;
  inCode = false;
  for (let i = sentStart; i < huskStart; i += 1) {
    const ch = line[i]!;
    if (ch === "`") inCode = !inCode;
    if (inCode) continue;
    if (ch === "," || ch === ";" || ch === "—") {
      clauseStart = i + 1;
    } else if (
      (line.slice(i, i + 5) === " and " || line.slice(i, i + 4) === " or ") &&
      i + 4 <= huskStart
    ) {
      clauseStart = i + (line.slice(i, i + 5) === " and " ? 5 : 4);
    }
  }
  let clauseEnd = sentEnd;
  inCode = false;
  for (let i = huskEnd; i < sentEnd; i += 1) {
    const ch = line[i]!;
    if (ch === "`") inCode = !inCode;
    if (inCode) continue;
    if (ch === "," || ch === ";" || ch === "—") {
      clauseEnd = i;
      break;
    } else if (line.slice(i, i + 5) === " and " || line.slice(i, i + 4) === " or ") {
      clauseEnd = i;
      break;
    }
  }
  const clause = `${line.slice(clauseStart, huskStart)} ${line.slice(huskEnd, clauseEnd)}`.trim();
  return { clause, sentence };
}

function resolveHuskFromLedger(
  line: string,
  huskStart: number,
  huskEnd: number,
  eligible: EligibleFinding[],
): EligibleFinding | null {
  if (eligible.length === 0) return null;
  const { clause, sentence } = extractSentenceAndClause(line, huskStart, huskEnd);
  if (clause && clause !== sentence) {
    const clauseHits = findMatchingCandidates(clause, eligible);
    if (clauseHits.length === 1) return clauseHits[0]!;
    if (clauseHits.length > 1) return null;
  }
  const sentHits = findMatchingCandidates(sentence, eligible);
  return sentHits.length === 1 ? sentHits[0]! : null;
}

// --- Husk scanning & splicing -------------------------------------------

type HuskMatch = {
  start: number;
  end: number;
  kind: "empty-code-span" | "empty-parens";
  wrappedInParens: boolean;
  raw: string;
};

function findClosingBackticks(line: string, from: number, count: number): number {
  let i = from;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] === "`") j += 1;
    if (j - i === count) return i;
    i = j;
  }
  return -1;
}

function skipLinkOrImage(line: string, start: number): number {
  const bracketOpen = line[start] === "!" ? start + 1 : start;
  if (line[bracketOpen] !== "[") return -1;
  let closeBracket = -1;
  for (let i = bracketOpen + 1; i < line.length; i += 1) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === "]") {
      closeBracket = i;
      break;
    }
  }
  if (closeBracket < 0 || line[closeBracket + 1] !== "(") return -1;
  let depth = 1;
  for (let i = closeBracket + 2; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function skipHtmlComment(line: string, start: number): number {
  if (!line.startsWith("<!--", start)) return -1;
  const close = line.indexOf("-->", start + 4);
  return close >= 0 ? close + 3 : line.length;
}

function skipHtmlTag(line: string, start: number): number {
  if (line[start] !== "<") return -1;
  const next = line[start + 1];
  if (!next || !/[A-Za-z/]/.test(next)) return -1;
  const close = line.indexOf(">", start + 1);
  return close >= 0 ? close + 1 : -1;
}

function findHusksInLine(line: string): HuskMatch[] {
  const husks: HuskMatch[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;

    if (ch === "<") {
      const commentEnd = skipHtmlComment(line, i);
      if (commentEnd > i) {
        i = commentEnd;
        continue;
      }
      const tagEnd = skipHtmlTag(line, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "!" || ch === "[") {
      const linkEnd = skipLinkOrImage(line, i);
      if (linkEnd > i) {
        i = linkEnd;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "(") {
      const closeParen = line.indexOf(")", i + 1);
      if (closeParen > i) {
        const inner = line.slice(i + 1, closeParen);
        const trimmedInner = inner.trim();
        // Only the two empty-span shapes the ticket names (`(``)` and
        // `(` ``` ` ```` `)`) are husks here. A literal run of three or more
        // backticks, or a span whose content is spaces, is text the author
        // wrote, so it is never stripped.
        const isEmptyCode = trimmedInner === "``" || trimmedInner === "````";

        if (isEmptyCode) {
          husks.push({
            start: i,
            end: closeParen + 1,
            kind: "empty-code-span",
            wrappedInParens: true,
            raw: line.slice(i, closeParen + 1),
          });
          i = closeParen + 1;
          continue;
        }

        if (trimmedInner === "") {
          const prevChar = i > 0 ? line[i - 1]! : "";
          const hasInnerSpace = inner.length > 0;
          const looksLikeCallOrLink = /[A-Za-z0-9_$.\]]/.test(prevChar);
          if (hasInnerSpace || !looksLikeCallOrLink) {
            husks.push({
              start: i,
              end: closeParen + 1,
              kind: "empty-parens",
              wrappedInParens: true,
              raw: line.slice(i, closeParen + 1),
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
      i += 1;
      continue;
    }

    if (ch === "`") {
      let j = i;
      while (j < line.length && line[j] === "`") j += 1;
      const runLen = j - i;

      if (runLen === 2 || runLen === 4) {
        // A paired multi-backtick span is only a husk when its content is
        // empty (` `` ` / ` ```` `). A paired span WITH content (``foo``,
        // ````a``b````) is ordinary Markdown: skip past it untouched so
        // the delimiters are never mistaken for two empty spans.
        const close = findClosingBackticks(line, j, runLen);
        if (close > j) {
          const inner = line.slice(j, close);
          // Only a zero-width span is the husk the ticket names. A span whose
          // content is spaces is valid Markdown content (it renders as a
          // space), so it stays.
          if (inner === "") {
            husks.push({
              start: i,
              end: close + runLen,
              kind: "empty-code-span",
              wrappedInParens: false,
              raw: line.slice(i, close + runLen),
            });
          }
          i = close + runLen;
          continue;
        }
        // Unpaired delimiters: the residue a stripped reference leaves
        // behind (a standalone ` `` ` at the end of a clause).
        husks.push({
          start: i,
          end: j,
          kind: "empty-code-span",
          wrappedInParens: false,
          raw: line.slice(i, j),
        });
        i = j;
        continue;
      }

      if (runLen === 1) {
        // A single-backtick span is never a husk: two adjacent backticks are
        // a run of two (handled above), and a span whose content is spaces is
        // valid content. Skip the span so its content is not rescanned.
        const close = findClosingBackticks(line, j, 1);
        i = close >= j ? close + 1 : j;
        continue;
      }

      const close = findClosingBackticks(line, j, runLen);
      i = close >= j ? close + runLen : j;
      continue;
    }

    i += 1;
  }

  return husks;
}

function spliceOutRange(line: string, start: number, end: number): string {
  let before = line.slice(0, start);
  let after = line.slice(end);

  // If the stripped token sat inside `(foo, <husk>)` or `(<husk>, bar)`,
  // drop the comma separating it from its sibling inside the parens.
  // The lookbehinds keep each trailing-space run to a single attempt.
  if (/(?<![ \t])[ \t]*,[ \t]*$/.test(before) && /^[ \t]*[.,;:)]/.test(after)) {
    before = before.replace(/(?<![ \t])[ \t]*,[ \t]*$/, "");
  } else if (/\([ \t]*$/.test(before) && /^[ \t]*[,;][ \t]*/.test(after)) {
    after = after.replace(/^[ \t]*[,;][ \t]*/, "");
  }

  // If after starts with sentence/clause punctuation, drop trailing space before it.
  if (/^[ \t]*[.,;:!?)]/.test(after)) {
    before = stripTrailingChars(before, " \t");
    after = stripLeadingChars(after, " \t");
    return before + after;
  }

  // If after is empty (end of line), drop trailing spaces and trailing
  // dangling separators that only introduced the stripped token.
  if (after === "") {
    before = stripTrailingChars(before, " \t");
    before = before.replace(/(?<![ \t])[ \t]*[—–,:;][ \t]*$/, "");
    return before;
  }

  // Collapse double horizontal spaces around the splice while preserving
  // leading indentation on the line.
  const beforeEndedWithSpace = /[ \t]$/.test(before);
  const afterStartedWithSpace = /^[ \t]/.test(after);
  if (beforeEndedWithSpace && afterStartedWithSpace) {
    before = stripTrailingChars(before, " \t");
    after = " " + stripLeadingChars(after, " \t");
  } else if (!before && afterStartedWithSpace) {
    after = stripLeadingChars(after, " \t");
  }
  return before + after;
}

function isDroppedLineResidue(line: string): boolean {
  const t = line.trim();
  if (t === "" || /^[-*•.,;:—–`()[\]\s]+$/.test(t)) return true;
  return false;
}

function applyLineReplacements(
  line: string,
  edits: Array<{ start: number; end: number; replacement: string | null }>,
): string | null {
  if (edits.length === 0) return line;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let cur = line;
  let strippedSomething = false;
  for (const edit of sorted) {
    if (edit.replacement !== null) {
      cur = cur.slice(0, edit.start) + edit.replacement + cur.slice(edit.end);
    } else {
      strippedSomething = true;
      cur = spliceOutRange(cur, edit.start, edit.end);
    }
  }
  if (strippedSomething && isDroppedLineResidue(cur)) {
    return null;
  }
  return cur;
}

function lintHusks(
  lines: string[],
  eligible: EligibleFinding[],
  report: SummaryLintReport,
): { lines: string[]; changed: boolean } {
  let changed = false;
  const out: string[] = [];
  let inFence = false;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (inHtmlComment) {
      if (line.includes("-->")) inHtmlComment = false;
      out.push(line);
      continue;
    }
    if (line.trimStart().startsWith("<!--") && !line.includes("-->")) {
      inHtmlComment = true;
      out.push(line);
      continue;
    }

    const husks = findHusksInLine(line);
    if (husks.length === 0) {
      out.push(line);
      continue;
    }

    const edits: Array<{ start: number; end: number; replacement: string | null }> = [];
    for (const husk of husks) {
      const match = resolveHuskFromLedger(line, husk.start, husk.end, eligible);
      if (match) {
        const replacement = husk.wrappedInParens
          ? `(\`${match.pathLine}\`)`
          : `\`${match.pathLine}\``;
        edits.push({ start: husk.start, end: husk.end, replacement });
        recordHit(report, {
          kind: husk.kind,
          repaired: true,
          line: i + 1,
          text: husk.raw,
          detail: `restored ${match.pathLine}`,
        });
      } else {
        edits.push({ start: husk.start, end: husk.end, replacement: null });
        recordHit(
          report,
          {
            kind: husk.kind,
            repaired: false,
            line: i + 1,
            text: husk.raw,
            detail: "could not disambiguate against findings ledger",
          },
          `summary lint: unrepairable ${husk.kind} at line ${i + 1} (${husk.raw})`,
        );
      }
    }

    const updated = applyLineReplacements(line, edits);
    changed = true;
    if (updated !== null) {
      out.push(updated);
    }
  }

  return { lines: out, changed };
}

// --- Orphan finding IDs in prose ----------------------------------------

const BADGE_ID_RE = /^!\[([A-Za-z]+-?\d+)\b[^\]]*\]\(/;

function collectTabledIds(lines: string[]): Set<string> {
  const tabled = new Set<string>();
  let inFence = false;
  for (const line of lines) {
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || SEPARATOR_LINE_RE.test(trimmed)) continue;
    const rawRow = parseFindingsRow(trimmed);
    if (rawRow) {
      const norm = parseNarratorTag(rawRow.id);
      if (norm) tabled.add(norm);
      continue;
    }
    const cells = splitTableCellsRaw(trimmed);
    if (!cells || cells.length < 2) continue;
    const first = cells[0]!.trim();
    const badgeMatch = BADGE_ID_RE.exec(first);
    if (badgeMatch?.[1]) {
      const norm = parseNarratorTag(badgeMatch[1]);
      if (norm) tabled.add(norm);
      continue;
    }
    const direct = parseNarratorTag(first);
    if (direct) tabled.add(direct);
  }
  return tabled;
}

function buildFindingTagMap(findings: Finding[] | null | undefined): Map<string, Finding> {
  const map = new Map<string, Finding>();
  if (!findings || findings.length === 0) return map;
  const tags = narratorTagIndex(findings);
  for (const [f, tag] of tags) {
    map.set(tag, f);
  }
  for (const f of findings) {
    if (!f || f.kind === "non-issue") continue;
    const norm = parseNarratorTag(f.id);
    if (norm && !map.has(norm)) {
      map.set(norm, f);
    }
  }
  return map;
}

function makeTitleFragment(finding: Finding): string {
  const raw =
    (finding.title || "").trim() ||
    ((finding.body || "").split("\n")[0] ?? "").trim();
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const clean = stripTrailingChars(collapsed, ".!?;:");
  if (!clean) return "";
  if (clean.length <= TITLE_FRAGMENT_MAX) return clean;
  const slice = clean.slice(0, TITLE_FRAGMENT_MAX);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= 20 ? slice.slice(0, lastSpace) : slice;
  return `${stripTrailingChars(cut, ".,;:- ")}…`;
}

type OrphanIdMatch = {
  start: number;
  end: number;
  raw: string;
  normId: string;
  wrappedInParens: boolean;
  emphasis: "**" | "*" | "";
};

function detectEmphasisWrapper(
  line: string,
  start: number,
  end: number,
): "**" | "*" | "" {
  if (
    start >= 2 &&
    end + 2 <= line.length &&
    line.slice(start - 2, start) === "**" &&
    line.slice(end, end + 2) === "**"
  ) {
    return "**";
  }
  if (
    start >= 1 &&
    end + 1 <= line.length &&
    line[start - 1] === "*" &&
    line[end] === "*"
  ) {
    return "*";
  }
  return "";
}

function scanProseIds(
  line: string,
  startFrom: number,
  tabledIds: ReadonlySet<string>,
): OrphanIdMatch[] {
  const matches: OrphanIdMatch[] = [];
  let i = startFrom;

  while (i < line.length) {
    const ch = line[i]!;

    if (ch === "<") {
      const commentEnd = skipHtmlComment(line, i);
      if (commentEnd > i) {
        i = commentEnd;
        continue;
      }
      const tagEnd = skipHtmlTag(line, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "!" || ch === "[") {
      const linkEnd = skipLinkOrImage(line, i);
      if (linkEnd > i) {
        i = linkEnd;
        continue;
      }
    }

    if (ch === "`") {
      let j = i;
      while (j < line.length && line[j] === "`") j += 1;
      const runLen = j - i;
      const close = findClosingBackticks(line, j, runLen);
      if (close >= j) {
        if (runLen === 1) {
          const inner = line.slice(j, close);
          const idMatch = /^([BFOIQ])-?(\d+)$/.exec(inner);
          if (idMatch?.[1] && idMatch[2]) {
            const normId = `${idMatch[1]}${idMatch[2]}`;
            if (!tabledIds.has(normId)) {
              const spanStart = i;
              const spanEnd = close + 1;
              const wrapped =
                spanStart > 0 &&
                spanEnd < line.length &&
                line[spanStart - 1] === "(" &&
                line[spanEnd] === ")";
              const emphasis = wrapped
                ? ""
                : detectEmphasisWrapper(line, spanStart, spanEnd);
              const outerStart = wrapped
                ? spanStart - 1
                : spanStart - emphasis.length;
              const outerEnd = wrapped
                ? spanEnd + 1
                : spanEnd + emphasis.length;
              matches.push({
                start: outerStart,
                end: outerEnd,
                raw: line.slice(spanStart, spanEnd),
                normId,
                wrappedInParens: wrapped,
                emphasis,
              });
            }
          }
        }
        i = close + runLen;
        continue;
      }
      i = j;
      continue;
    }

    if (FINDING_ID_PREFIXES.has(ch)) {
      const before = i > 0 ? line[i - 1]! : "";
      if (/[A-Za-z0-9_./:-]/.test(before)) {
        i += 1;
        continue;
      }
      let cursor = i + 1;
      if (line[cursor] === "-") cursor += 1;
      const digitStart = cursor;
      while (cursor < line.length && line[cursor]! >= "0" && line[cursor]! <= "9") {
        cursor += 1;
      }
      if (cursor > digitStart) {
        const after = cursor < line.length ? line[cursor]! : "";
        const afterNext = cursor + 1 < line.length ? line[cursor + 1]! : "";
        const badAfter =
          /[A-Za-z0-9_/-]/.test(after) ||
          (after === "." && /[A-Za-z0-9_]/.test(afterNext)) ||
          (after === ":" && /[0-9]/.test(afterNext));
        if (!badAfter) {
          const digits = line.slice(digitStart, cursor);
          const normId = `${ch}${digits}`;
          if (!tabledIds.has(normId)) {
            const wrapped =
              i > 0 &&
              cursor < line.length &&
              ((line[i - 1] === "(" && line[cursor] === ")") ||
                (line[i - 1] === "[" && line[cursor] === "]"));
            const emphasis = wrapped ? "" : detectEmphasisWrapper(line, i, cursor);
            matches.push({
              start: wrapped ? i - 1 : i - emphasis.length,
              end: wrapped ? cursor + 1 : cursor + emphasis.length,
              raw: line.slice(i, cursor),
              normId,
              wrappedInParens: wrapped,
              emphasis,
            });
          }
          i = cursor;
          continue;
        }
      }
    }

    i += 1;
  }

  return matches;
}

function sentenceAlreadyNamesFragment(
  line: string,
  matchStart: number,
  matchEnd: number,
  fragment: string,
): boolean {
  const { sentence } = extractSentenceAndClause(line, matchStart, matchEnd);
  const sentLower = sentence.toLowerCase();
  const fragLower = fragment.toLowerCase();
  if (fragLower.length >= 10 && sentLower.includes(fragLower)) return true;
  const fragTokens = [...tokenizeContext(fragment)];
  if (fragTokens.length < 3) return false;
  const sentTokens = tokenizeContext(sentence);
  let shared = 0;
  for (const t of fragTokens) {
    if (sentTokens.has(t)) shared += 1;
  }
  return shared >= Math.min(3, fragTokens.length);
}

function tableCell0EndOffset(line: string): number {
  const trimmed = line.trimEnd();
  if (!trimmed.startsWith("|")) return 0;
  const cells = splitTableCellsRaw(trimmed);
  if (!cells || cells.length < 2) return 0;
  const firstPipe = line.indexOf("|");
  const secondPipe = line.indexOf("|", firstPipe + 1);
  return secondPipe >= 0 ? secondPipe + 1 : 0;
}

// A runner-owned section is registered in three places, and the first
// two cannot collapse into one predicate because they encode different
// rules:
//
//   1. this list (isExemptHeading), which keeps the orphan-id repair
//      out of the section's words;
//   2. RUNNER_OWNED_HEADINGS in github/comments.ts, which keeps the
//      inline-only strip off the section's ranges;
//   3. the summary stage that renders the section (the caller of
//      appendCoverageSection in summary_reconcile.ts).
//
// A new section needs all three. Missing 1 rewrites the section's
// prose, missing 2 strips its references, and missing 3 means the
// section never reaches the reader.
function isExemptHeading(trimmedLine: string): boolean {
  return (
    trimmedLine === `## ${PREEXISTING_HEADING}` ||
    trimmedLine === `## ${ALSO_FLAGGED_HEADING}` ||
    // BOOP-1379: the runner-owned coverage section. Its text is the
    // run's own: the concern bundle's name, a changed range, and the
    // concerns a packet could not settle. The orphan-id repair
    // rewrites an id-shaped token it finds in prose, and a concern's
    // question is the packet's own words — the repair would edit them.
    trimmedLine === `## ${COVERAGE_HEADING}`
  );
}

function lintOrphanIds(
  lines: string[],
  findings: Finding[] | null | undefined,
  report: SummaryLintReport,
): { lines: string[]; changed: boolean } {
  const tabledIds = collectTabledIds(lines);
  const findingByTag = buildFindingTagMap(findings);
  let changed = false;
  const out: string[] = [];
  let inFence = false;
  let inHtmlComment = false;
  let inExemptSection = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (inHtmlComment) {
      if (line.includes("-->")) inHtmlComment = false;
      out.push(line);
      continue;
    }
    if (line.trimStart().startsWith("<!--") && !line.includes("-->")) {
      inHtmlComment = true;
      out.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (isExemptHeading(trimmed)) {
      inExemptSection = true;
      out.push(line);
      continue;
    }
    if (inExemptSection) {
      if (/^##\s/.test(trimmed)) {
        inExemptSection = false;
      } else {
        out.push(line);
        continue;
      }
    }
    if (trimmed.startsWith("|") && SEPARATOR_LINE_RE.test(trimmed)) {
      out.push(line);
      continue;
    }

    const startFrom = trimmed.startsWith("|") ? tableCell0EndOffset(line) : 0;
    const matches = scanProseIds(line, startFrom, tabledIds);
    if (matches.length === 0) {
      out.push(line);
      continue;
    }

    const edits: Array<{ start: number; end: number; replacement: string | null }> = [];
    for (const m of matches) {
      const finding = findingByTag.get(m.normId);
      const fragment = finding ? makeTitleFragment(finding) : "";
      if (fragment) {
        if (
          m.wrappedInParens &&
          sentenceAlreadyNamesFragment(line, m.start, m.end, fragment)
        ) {
          edits.push({ start: m.start, end: m.end, replacement: null });
          recordHit(report, {
            kind: "orphan-id",
            repaired: true,
            line: i + 1,
            text: m.raw,
            detail: "dropped redundant parenthetical id",
          });
        } else {
          const replacement = m.wrappedInParens
            ? `(${fragment})`
            : `${m.emphasis}${fragment}${m.emphasis}`;
          edits.push({ start: m.start, end: m.end, replacement });
          recordHit(report, {
            kind: "orphan-id",
            repaired: true,
            line: i + 1,
            text: m.raw,
            detail: `rewrote to "${fragment}"`,
          });
        }
      } else {
        edits.push({ start: m.start, end: m.end, replacement: null });
        recordHit(
          report,
          {
            kind: "orphan-id",
            repaired: false,
            line: i + 1,
            text: m.raw,
            detail: `no finding in ledger for ${m.normId}`,
          },
          `summary lint: orphan finding id "${m.normId}" at line ${i + 1} has no table row or ledger entry`,
        );
      }
    }

    const updated = applyLineReplacements(line, edits);
    changed = true;
    if (updated !== null) {
      out.push(updated);
    }
  }

  return { lines: out, changed };
}

// --- Public entry point -------------------------------------------------

export function lintSummary(
  summary: string,
  options: SummaryLintOptions = {},
): SummaryLintResult {
  const report = emptyLintReport();
  if (!summary) {
    return { summary: summary || "", report };
  }

  let lines = summary.split("\n");
  let anyChanged = false;

  if (!options.husksOnly) {
    const tables = lintBrokenTables(lines, report);
    if (tables.changed) {
      lines = tables.lines;
      anyChanged = true;
    }
  }

  const eligible = buildEligibleFindings(options.findings, options.inlineKeys);
  const husks = lintHusks(lines, eligible, report);
  if (husks.changed) {
    lines = husks.lines;
    anyChanged = true;
  }

  if (!options.husksOnly) {
    const ids = lintOrphanIds(lines, options.findings, report);
    if (ids.changed) {
      lines = ids.lines;
      anyChanged = true;
    }
  }

  if (!anyChanged) {
    return { summary, report };
  }

  return {
    summary: lines.join("\n").replace(/\n{3,}/g, "\n\n"),
    report,
  };
}
