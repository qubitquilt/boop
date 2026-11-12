// TL;DR severity-claim reconciliation (BOOP-80).
//
// The summary reconciler owns the `## Findings` table. The narrator's
// TL;DR is prose it deliberately left alone, and the 2026-09-17 canon#5
// retro (head `e7a4e3f`) is the failure: the TL;DR said "Two blocking
// bugs survive the pass" while findings.json recorded one blocking
// finding and one follow-up, and the follow-up was named as blocking
// again in the Inline comments paragraph with no table row at all. A
// maintainer read a two-bug story the ledger contradicted.
//
// This pass is the mechanical gate around that prose. It runs after the
// table walk and touches exactly two things:
//
//   1. a numeric blocking-count claim that disagrees with the canonical
//      count ("two blocking bugs" -> "one blocking bug"), and
//   2. a named finding the prose calls blocking that has no table row:
//      the canonical row is appended (id, tier, path:line, title).
//
// Everything else stays the narrator's. The pass never rewrites a
// finding's description, never touches the Inline comments paragraph,
// and never invents a ledger fact: a reference that resolves to nothing
// canonically becomes a coverage gap, not a row.
//
// A named finding resolves by its narrator id (`B1`), an exact
// path/path:line, or its title (or a four-token window of it) quoted in
// the prose. Those are the mechanical joins the narrator's output
// actually carries. A paraphrase with none of them is not guessed at —
// the count still gets fixed, and the unnamed claim is left to BOOP-83's
// render lint.
//
// The confidence header check (BOOP-216) is the same rule applied to a
// textual header when one is present. The current runner posts a
// derived badge, not a textual line, so the common path is a no-op; a
// legacy or narrator-written `Confidence: low — Blocking finding(s)
// present` line is repaired to match the canonical count instead of
// shipping a false presence claim.

import type { Finding } from "../types.ts";
import { stripLeadingChars, stripTrailingChars } from "./strings.ts";

// The number words the count grammar accepts. `both` is here because a
// TL;DR often says "both blocking bugs"; the noun still has to follow,
// so "both silent" never matches.
const NUMBER_WORDS: Readonly<Record<string, number>> = Object.freeze({
  no: 0,
  none: 0,
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  both: 2,
});

const NUMBER_PATTERN =
  "(?:\\d+|no|none|zero|one|two|three|four|five|six|seven|eight|nine|ten|both)";

// A count claim is a number followed by a blocking/blockers noun. The
// optional middle words cover the narrator's common qualifiers ("two
// surviving blocking bugs"). The noun is part of the match so the
// rewrite can fix its number on a singular result.
const COUNT_CLAIM_RE = new RegExp(
  `\\b(${NUMBER_PATTERN})\\s+` +
    `(?:(?:open|surviving|remaining|separate|distinct|other)\\s+)?` +
    `(?:blocking\\s+(?:bugs?|findings?|issues?|problems?|defects?)|blockers?)\\b`,
  "gi",
);

const LETTER_OR_DIGIT_RE = /\p{L}|\p{N}/u;

type ConfidenceHeader = {
  prefix: string;
  boldOpen: string;
  level: string;
  boldClose: string;
  rest: string;
};

// parseConfidenceHeader reads the legacy `Confidence: high` line. It is
// a scanner rather than one regex: the capture pattern mixed a Unicode
// class, optional bold markers, and a trailing `.*$`, which the analyzer
// read as a backtracking path.
function parseConfidenceHeader(line: string): ConfidenceHeader | null {
  let i = 0;
  while (
    i < line.length &&
    line[i] !== "\n" &&
    line[i] !== "*" &&
    !LETTER_OR_DIGIT_RE.test(line[i]!)
  ) {
    i += 1;
  }
  const prefix = line.slice(0, i);
  let boldOpen = "";
  while (boldOpen.length < 2 && line[i] === "*") {
    boldOpen += "*";
    i += 1;
  }
  while (line[i] === " " || line[i] === "\t") i += 1;
  if (line.slice(i, i + 10).toLowerCase() !== "confidence") return null;
  i += 10;
  while (line[i] === " " || line[i] === "\t") i += 1;
  if (line[i] !== ":") return null;
  i += 1;
  while (line[i] === " " || line[i] === "\t") i += 1;
  const word = line.slice(i, i + 6).toLowerCase();
  let level: string;
  if (word.startsWith("medium")) {
    level = "medium";
    i += 6;
  } else if (word.startsWith("high")) {
    level = "high";
    i += 4;
  } else if (word.startsWith("low")) {
    level = "low";
    i += 3;
  } else {
    return null;
  }
  let boldClose = "";
  while (boldClose.length < 2 && line[i] === "*") {
    boldClose += "*";
    i += 1;
  }
  return { prefix, boldOpen, level, boldClose, rest: line.slice(i) };
}

const BLOCKING_ASSERTION_RE =
  /blocking\s+finding|\bblockers?\b|not safe to merge|changes requested/i;

const READY_ASSERTION_RE = /ready to merge|safe to merge|no blocking|without blocking/i;

// A count claim followed immediately by a file scope ("One blocking bug
// in `src/a.ts`") describes that scope, not the review-wide total. The
// rewrite only owns review-wide totals, so a scoped claim is never
// rewritten; the scoped branch below still validates it against the
// blocking findings at that path.
const SCOPED_CLAIM_RE =
  /^\s+(?:in|on|at|within|inside)\s+(?:the\s+)?`?([A-Za-z0-9_@./-]+)`?(?::(\d+))?/i;

// A clause boundary is a semicolon or an explicit contrast. The
// sentence's blocking claim does not reach into "the changes in
// src/b.ts are safe": scanning that clause for paths would invent a
// mismatch the prose never made.
const CLAUSE_BOUNDARY_RE = /;\s*|,\s*(?:but|while|whereas|although|though)\s+/i;

// A blocking sentence is the only place a finding reference earns a
// row. The word has to appear in the sentence itself; a TL;DR that
// merely mentions a finding while discussing coverage is prose, not a
// severity claim.
const BLOCKING_WORD_RE = /\bblocking\b|\bblockers?\b/i;

// Narrator id references. The canonical table writes `B1`; the
// normalized `B-1` and lowercase `b1` resolve through the same key.
const NARRATOR_ID_RE = /\b([A-Za-z]+)-?(\d+)\b/g;

// The prefixes the narrator mints. A random `A1` in prose is not a
// finding reference.
const ID_PREFIXES = new Set(["B", "F", "O", "I", "Q"]);

// A repo path or a backticked token. The backticked branch accepts a
// code span and the resolver decides whether it looks like a path.
const PATH_REFERENCE_RE =
  /`([^`\n]+)`|(\b[\w@./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|rb|md|yaml|yml|json|toml|sql|sh|bash|zsh)(?::\d+)?\b)/g;

const PATH_EXTENSION_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|rb|md|yaml|yml|json|toml|sql|sh|bash|zsh)(?::\d+)?$/;

export type SeverityClaimAppend = {
  finding: Finding;
  narratorId: string;
};

export type SeverityClaimReport = {
  // The blocking count the gate reconciles against: canonical blocking
  // findings that carry a path:line, minus the pre-existing findings
  // BOOP-471 demotes to a note (they are not blockers for this diff).
  canonicalBlocking: number;
  // Every numeric count claim the TL;DR carried, in reading order.
  claims: number[];
  countRewritten: number;
  // Textual confidence headers repaired (the derived badge is the
  // current header, so this is usually zero).
  headerRewritten: number;
  // Canonical rows the table pass must append. The caller owns the
  // ledger and the row grammar; this module owns the decision. The
  // full Finding objects ride the result's `append`; the report keeps
  // only the ids and anchors, because the report is logged.
  rowsAppended: number;
  appendedIds: string[];
  appendedRows: Array<{ path: string; line: number }>;
  // Mismatches the narrow rewrite cannot fix. The caller puts these on
  // the run's coverage gaps and logs them; the summary still posts.
  gaps: string[];
};

export type SeverityClaimInput = {
  canonicalBlocking: number;
  // Canonical narrator tag (`B1`, `F2`, ...) per finding, minted by the
  // reconciler's own positional index.
  tagByFinding: ReadonlyMap<Finding, string>;
  // Findings the posted table already represents, by object identity.
  represented: ReadonlySet<Finding>;
  // Findings already rendered under Adjacent observations (BOOP-361).
  adjacent: ReadonlySet<Finding>;
  // Resolves the finding's membership anchor. The reconciler passes the
  // snippet-resolved inline path when it has one, so the scoped count
  // uses the same path rule as the table walk and the review-wide count.
  // Defaults to the canonical path.
  anchorPath?: (finding: Finding) => string;
};

export type SeverityClaimResult = {
  summary: string;
  report: SeverityClaimReport;
  append: SeverityClaimAppend[];
};

// isCountedBlockerAt is the one "does this finding count as a blocker
// here?" rule. The review-wide count calls it with no target; the
// scoped-count check passes the path (and optional line) the prose
// scoped itself. Both use the same resolved anchor, so a renamed-file
// blocker cannot count for one caller and not the other.
export function isCountedBlockerAt(
  finding: Finding,
  anchorPath: string,
  target?: { path: string; line: number | null } | null,
): boolean {
  if (!finding || finding.kind === "non-issue") return false;
  if (finding.severity !== "blocking" || finding.preExisting === true) {
    return false;
  }
  if (!target) return true;
  if (anchorPath !== target.path) return false;
  return target.line === null || finding.line === target.line;
}

function numberValue(token: string): number | null {
  const lower = token.toLowerCase();
  if (lower in NUMBER_WORDS) return NUMBER_WORDS[lower] ?? null;
  const n = Number(token);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function formatNumber(value: number, original: string): string {
  const digitForm = /^\d+$/.test(original);
  if (value === 0) {
    if (digitForm) return "0";
    return /^[A-Z]/.test(original) ? "No" : "no";
  }
  if (digitForm) return String(value);
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
  const word = words[value];
  if (!word) return String(value);
  return original.charAt(0) === original.charAt(0).toUpperCase()
    ? word.charAt(0).toUpperCase() + word.slice(1)
    : word;
}

function singularize(word: string): string {
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

function pluralize(word: string): string {
  return word.endsWith("s") ? word : `${word}s`;
}

// isScopedCountClaim reports whether the count claim is immediately
// scoped to a file ("One blocking bug in `src/a.ts`"). Such a claim is
// a per-file statement; comparing it with the review-wide total would
// turn an accurate sentence into a wrong one.
function scopedCountClaim(
  restOfLine: string,
): { path: string; line: number | null } | null {
  const match = SCOPED_CLAIM_RE.exec(restOfLine);
  if (!match?.[1]) return null;
  if (!match[1].includes("/") && !PATH_EXTENSION_RE.test(match[1])) return null;
  return {
    path: match[1],
    line: match[2] ? Number(match[2]) : null,
  };
}

// blockingClauses narrows the reference scan to the clauses that carry
// a blocking word. "One blocking bug in src/a.ts; the changes in
// src/b.ts are safe" must not treat src/b.ts as a blocker reference.
function blockingClauses(sentence: string): string[] {
  const clauses = sentence.split(CLAUSE_BOUNDARY_RE);
  return clauses.filter((clause) => BLOCKING_WORD_RE.test(clause));
}

// idIsCalledBlocking reports an explicit blocking predicate on an id:
// "F1 is blocking", "F1 remains blocking", "blocking finding F1". A
// plain "F1 is a follow-up" in a blocking sentence is not a claim that
// F1 blocks.
function idIsCalledBlocking(sentence: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const after = new RegExp(
    `\\b${escaped}\\b[^.!?;]{0,30}\\b(?:is|are|remains?|still)\\s+(?:not\\s+)?blocking\\b`,
    "i",
  ).exec(sentence);
  if (after) return !/\bnot\s+blocking\b/i.test(after[0]);
  const before = new RegExp(
    `\\bblocking\\b[^.!?;]{0,30}\\b${escaped}\\b`,
    "i",
  ).exec(sentence);
  if (!before) return false;
  return !/\bnot\s+blocking\b/i.test(before[0]);
}

// stripBlockingAssertion removes every clause that asserts blocking
// presence, not just the exact "Blocking finding(s) present" wording.
// The old cleanup left "blockers remain" stranded after the corrected
// claim; the assertion is the whole clause, whatever its phrasing.
function stripBlockingAssertion(rest: string): string {
  // Boundaries: a spaced em/en dash, or `;` / `,` / sentence-ending
  // punctuation followed by whitespace. A period inside a path
  // (`compile.go:88`) is followed by `g`, not whitespace, so it stays
  // inside its clause instead of becoming a stray fragment.
  const parts = rest
    .split(/[—–]|;[ \t\n]+|,[ \t\n]+|(?<=[.!?])[ \t\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !BLOCKING_ASSERTION_RE.test(part));
  return parts.join(" ").trim();
}

// rewriteCountClaim fixes the number and the noun's number in one
// matched claim. The rest of the phrase (qualifiers, "blocking") is
// preserved, so the only prose the gate touches is the count.
function rewriteCountClaim(match: string, canonical: number): string {
  const numberMatch = new RegExp(`^(${NUMBER_PATTERN})`, "i").exec(match);
  if (!numberMatch?.[1]) return match;
  const originalNumber = numberMatch[1];
  const rest = match.slice(originalNumber.length).trimStart();
  const number = formatNumber(canonical, originalNumber);
  const words = rest.split(/\s+/);
  const last = words[words.length - 1] ?? "";
  if (last) {
    words[words.length - 1] = canonical === 1 ? singularize(last) : pluralize(last);
  }
  return `${number} ${words.join(" ")}`;
}

// normalizeForMatch is the one folding both the title and the prose go
// through: case, backticks/bold, punctuation that carries no identity,
// and whitespace. `/`, `.`, `_`, and `-` stay — they are path and word
// identity.
function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/[^\p{L}\p{N}/._\- ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// namedByTitle reports whether the prose quotes the finding's title, or
// a four-token window of it. Four tokens is the floor below which a
// title ("stale chunks") would match incidental prose; the exact-title
// branch also requires a non-trivial length.
function namedByTitle(sentence: string, finding: Finding): boolean {
  const title = normalizeForMatch(finding.title || "");
  if (!title) return false;
  const prose = normalizeForMatch(sentence);
  if (title.length >= 16 && prose.includes(title)) return true;
  const tokens = title.split(" ").filter(Boolean);
  if (tokens.length < 4) return false;
  for (let i = 0; i + 4 <= tokens.length; i += 1) {
    const window = tokens.slice(i, i + 4).join(" ");
    if (prose.includes(window)) return true;
  }
  return false;
}

// splitSentences is a small scanner that respects backticks. A path's
// period is followed by a letter, so it never ends a sentence; a real
// sentence break is punctuation followed by whitespace or the end.
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let buffer = "";
  let inCode = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "`") inCode = !inCode;
    buffer += ch;
    if (inCode || !/[.!?]/.test(ch)) continue;
    const next = text[i + 1];
    if (next === undefined || /\s/.test(next)) {
      const sentence = buffer.trim();
      if (sentence) out.push(sentence);
      buffer = "";
    }
  }
  const tail = buffer.trim();
  if (tail) out.push(tail);
  return out;
}

function parsePathReference(raw: string): { path: string; line: number | null } | null {
  let cleaned = stripTrailingChars(stripLeadingChars(raw.trim(), "`"), "`");
  cleaned = stripTrailingChars(cleaned, ".,;:!?");
  if (!cleaned) return null;
  const lineMatch = /^(.*):(\d+)$/.exec(cleaned);
  const path = lineMatch?.[1] ?? cleaned;
  const line = lineMatch?.[2] ? Number(lineMatch[2]) : null;
  const looksLikePath = path.includes("/") || PATH_EXTENSION_RE.test(path);
  if (!looksLikePath) return null;
  return { path, line };
}

function referencesPath(
  finding: Finding,
  ref: { path: string; line: number | null },
  anchorPath?: (finding: Finding) => string,
): boolean {
  const path = anchorPath
    ? anchorPath(finding)
    : typeof finding.path === "string"
      ? finding.path
      : "";
  if (path !== ref.path) return false;
  if (ref.line === null) return true;
  return finding.line === ref.line;
}

// repairConfidenceHeader applies the BOOP-216 check to one textual
// header line. The current runner derives the badge, so this only fires
// on legacy/narrator-written lines. Returns the repaired line and
// whether it changed.
function repairConfidenceHeader(
  line: string,
  canonicalBlocking: number,
): { line: string; changed: boolean } {
  const parsed = parseConfidenceHeader(line);
  if (!parsed) return { line, changed: false };
  const { prefix, boldOpen, level, boldClose, rest } = parsed;
  const assertsBlocking = BLOCKING_ASSERTION_RE.test(rest);

  if (canonicalBlocking > 0) {
    const needsLevel = level !== "low";
    const needsClause = !assertsBlocking || READY_ASSERTION_RE.test(rest);
    if (!needsLevel && !needsClause) return { line, changed: false };
    const nextRest = needsClause
      ? " — Blocking finding(s) present, not safe to merge."
      : rest;
    return {
      line: `${prefix}${boldOpen}Confidence: low${boldClose}${nextRest}`,
      changed: true,
    };
  }

  if (!assertsBlocking) return { line, changed: false };
  const cleaned = stripBlockingAssertion(rest);
  const nextRest = cleaned
    ? ` — no Blocking finding present. ${cleaned}`
    : " — no Blocking finding present.";
  return {
    line: `${prefix}${boldOpen}Confidence: ${level}${boldClose}${nextRest}`,
    changed: true,
  };
}

// summarizeFinding is the appended row's Summary cell: the title when
// the finding has one, else the body's first line. The caller escapes
// it for the table.
export function severityClaimRowTitle(finding: Finding): string {
  const title = (finding.title || "").trim();
  if (title) return title;
  return ((finding.body || "").split("\n")[0] ?? "").trim();
}

// reconcileSeverityClaims is the pure pass. It never mutates its
// inputs; the caller applies the returned summary and appends the
// returned rows to its own table + ledger.
export function reconcileSeverityClaims(
  summary: string,
  findings: Finding[],
  input: SeverityClaimInput,
): SeverityClaimResult {
  const report: SeverityClaimReport = {
    canonicalBlocking: input.canonicalBlocking,
    claims: [],
    countRewritten: 0,
    headerRewritten: 0,
    rowsAppended: 0,
    appendedIds: [],
    appendedRows: [],
    gaps: [],
  };
  const append: SeverityClaimAppend[] = [];
  if (!summary) return { summary: summary || "", report, append };

  const lines = summary.split("\n");
  const firstHeading = lines.findIndex((line) => /^##\s/.test(line));
  const headerEnd = firstHeading >= 0 ? firstHeading : lines.length;
  const tldrStart = lines.findIndex((line) => /^##\s+TL;DR\b/i.test(line.trim()));
  let tldrEnd = -1;
  if (tldrStart >= 0) {
    tldrEnd = lines.length;
    for (let i = tldrStart + 1; i < lines.length; i += 1) {
      if (/^##\s/.test(lines[i] ?? "")) {
        tldrEnd = i;
        break;
      }
    }
  }

  // Candidate prose: the leading header region (a legacy confidence
  // line lives there) and the TL;DR section. The Findings table and
  // every other section stay untouched.
  const candidateIndexes = new Set<number>();
  for (let i = 0; i < headerEnd; i += 1) candidateIndexes.add(i);
  if (tldrStart >= 0) {
    for (let i = tldrStart + 1; i < tldrEnd; i += 1) candidateIndexes.add(i);
  }

  // 1. Numeric count claims and the textual confidence header.
  for (const index of [...candidateIndexes].sort((a, b) => a - b)) {
    let line = lines[index] ?? "";
    const header = repairConfidenceHeader(line, input.canonicalBlocking);
    if (header.changed) {
      line = header.line;
      report.headerRewritten += 1;
    }
    line = line.replace(
      COUNT_CLAIM_RE,
      (match: string, _number: string, offset: number, whole: string) => {
        const numberToken = new RegExp(`^(${NUMBER_PATTERN})`, "i").exec(match)?.[1];
        const value = numberToken ? numberValue(numberToken) : null;
        if (value === null) return match;
        report.claims.push(value);
        const scoped = scopedCountClaim(whole.slice(offset + match.length));
        if (scoped) {
          // A scoped count is not compared with the review-wide total,
          // but it is still checked against the findings at that path.
          // Leaving a false "one blocking bug in src/a.ts" untouched
          // would contradict the ledger exactly like a global claim.
          const anchorFor =
            input.anchorPath ??
            ((finding: Finding) =>
              typeof finding.path === "string" ? finding.path : "");
          const localBlockers = (findings || []).filter((finding) =>
            isCountedBlockerAt(finding, anchorFor(finding), scoped),
          ).length;
          if (localBlockers !== value) {
            const where =
              scoped.line === null
                ? scoped.path
                : `${scoped.path}:${scoped.line}`;
            report.gaps.push(
              `summary severity claims: the TL;DR claims ${value} blocking finding(s) at ${where}, but findings.json records ${localBlockers}`,
            );
          }
          return match;
        }
        if (value === input.canonicalBlocking) return match;
        report.countRewritten += 1;
        return rewriteCountClaim(match, input.canonicalBlocking);
      },
    );
    lines[index] = line;
  }

  const claimText = [...candidateIndexes]
    .sort((a, b) => a - b)
    .map((i) => lines[i] ?? "")
    .join(" ");
  const tagToFinding = new Map<string, Finding>();
  for (const [finding, tag] of input.tagByFinding) tagToFinding.set(tag, finding);

  // 2. Findings the prose names as blocking. The scan is clause-local:
  // a blocking claim in one clause does not vouch for a path or id in
  // the next one.
  const named = new Set<Finding>();
  for (const sentence of splitSentences(claimText)) {
    if (!BLOCKING_WORD_RE.test(sentence)) continue;
    for (const clause of blockingClauses(sentence)) {
      // Narrator ids. B ids are blocking by construction; another
      // prefix counts only when the clause itself calls it blocking
      // ("F1 is blocking"). "F1 is a follow-up" stays clean prose.
      NARRATOR_ID_RE.lastIndex = 0;
      let idMatch: RegExpExecArray | null;
      while ((idMatch = NARRATOR_ID_RE.exec(clause))) {
        const prefix = (idMatch[1] ?? "").toUpperCase();
        const num = idMatch[2] ?? "";
        if (!ID_PREFIXES.has(prefix)) continue;
        const key = `${prefix}${num}`;
        const finding = tagToFinding.get(key);
        const explicit = prefix === "B" || idIsCalledBlocking(clause, idMatch[0]);
        if (!explicit) continue;
        if (!finding) {
          report.gaps.push(
            `summary severity claims: prose names blocking finding "${idMatch[0]}", which findings.json does not record`,
          );
          continue;
        }
        named.add(finding);
        if (finding.severity !== "blocking") {
          report.gaps.push(
            `summary severity claims: prose names ${key} as blocking, but findings.json records it as ${finding.severity}`,
          );
        }
      }

      // Path references, including backticked path:line spans.
      PATH_REFERENCE_RE.lastIndex = 0;
      let pathMatch: RegExpExecArray | null;
      while ((pathMatch = PATH_REFERENCE_RE.exec(clause))) {
        const raw = pathMatch[1] ?? pathMatch[2] ?? "";
        const ref = parsePathReference(raw);
        if (!ref) continue;
        const matches = (findings || []).filter((f) =>
          referencesPath(f, ref, input.anchorPath),
        );
        if (matches.length === 0) {
          report.gaps.push(
            `summary severity claims: prose names blocking path "${raw}", which findings.json does not record`,
          );
          continue;
        }
        for (const finding of matches) named.add(finding);
      }

      // Quoted titles (or a distinctive window of one).
      for (const finding of findings || []) {
        if (finding && namedByTitle(clause, finding)) named.add(finding);
      }
    }
  }

  // 3. Append a canonical row for each named finding the table does
  // not represent. A named finding that is already tabled or adjacent
  // stays untouched; one without a path:line cannot become a row and is
  // reported instead of invented.
  for (const finding of named) {
    if (!finding || finding.kind === "non-issue") continue;
    if (input.represented.has(finding) || input.adjacent.has(finding)) continue;
    if (typeof finding.path !== "string" || !Number.isInteger(finding.line)) {
      report.gaps.push(
        `summary severity claims: "${finding.id}" is named as blocking but has no path:line in findings.json`,
      );
      continue;
    }
    const narratorId = input.tagByFinding.get(finding);
    if (!narratorId) {
      report.gaps.push(
        `summary severity claims: "${finding.id}" is named as blocking but has no canonical narrator id`,
      );
      continue;
    }
    append.push({ finding, narratorId });
    report.appendedIds.push(finding.id);
  }
  report.rowsAppended = append.length;
  report.appendedRows = append.map((entry) => ({
    path: entry.finding.path as string,
    line: entry.finding.line as number,
  }));

  return { summary: lines.join("\n"), report, append };
}
