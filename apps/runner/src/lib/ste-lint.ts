// STE (Simplified Technical English) linter.
//
// Runs the mechanical STE rules against the LLM's review output
// before the runner posts it. The linter is a sanity check, not a
// compliance checker: it finds places to look at. It does not
// modify the output. The LLM is the source of truth; the linter
// surfaces drift so the polisher can rewrite it.
//
// The rule set follows the two-pass STE80 method
// (github.com/Dodaios/ste80-humanizer, MIT; the rule catalog is
// adapted from it, not copied):
//
//   Pass 1 — AI tells (§1 to §26). Habits a reader recognizes as
//   machine writing: staged contrasts, closers, run-ups, borrowed
//   authority, dashes used as glue.
//
//   Pass 2 — STE80 structure (S1 to S15). Sentences that carry
//   several ideas, run long, or hide the actor.
//
// Two weights. A "hard" rule is one a careful writer rarely breaks
// on purpose, so one sighting counts toward the drift budget. An
// "advisory" rule is the method's "weak alone": a single sighting
// proves nothing, and the polisher fixes it only when it is already
// rewriting that span. Advisory violations never move the drift
// count, so a style opinion cannot burn a polish iteration.
//
// The 80% calibration is deliberate. ASD-STE100 caps instructions at
// 20 words and descriptions at 25, and bans contractions. This repo
// allows a two-word overrun (22 / 27). "May" and "should" stay: they
// carry real uncertainty. The vocabulary is not restricted to the STE
// dictionary.
//
// The weights follow the upstream table's own 80% column
// (github.com/Dodaios/ste80-humanizer): the rules it marks "weak
// alone" are advisory here, so one sighting never moves the drift
// count. Three rules moved on that reading:
//
//   - S15 contractions. Upstream's 80% column allows contractions
//     ("Yes, in casual text"); only strict mode bans them. The
//     semicolon half of S15 stays hard — upstream bans semicolons
//     at both columns.
//   - §21 curly quotes. Upstream marks them "weak alone".
//   - §9 stacked hedges. Upstream marks them "weak alone".
//
// Nothing was hardened. The Pass 1 tells that make prose read as
// machine-written (§1, §3, §4, §12, §22…) stay hard, so the polish
// still happens — it just stops costing an iteration for a style
// opinion the reviewer may legitimately keep.
//
// Markdown is protected. Code fences, inline code, links, and URLs
// are masked before any rule runs, so a `don't` inside a code span or
// a dash in a URL is never drift. Table rows are prose and are
// linted; table rows are skipped by the sentence-length rule, which
// measures prose, not cells.

export type SteWeight = "hard" | "advisory";

export type ViolationKind =
  | "contraction"
  | "semicolon"
  | "marketing-adjective"
  | "long-sentence"
  | "paragraph-length"
  | "dash"
  | "curly-quotes"
  | "ai-tell";

export type Violation = {
  kind: ViolationKind;
  // The rule the violation names, so the polisher can report an edit
  // by number and a reader can look it up. Pass 1 uses the source
  // method's §n; Pass 2 uses its Sn.
  rule: string;
  // "hard" counts toward drift; "advisory" is a judgment call.
  weight: SteWeight;
  match?: string;
  count?: number;
  words?: number;
  limit?: number;
  preview?: string;
  // The rule's one-line instruction, carried for the polisher prompt.
  hint?: string;
};

const CONTRACTIONS =
  /\b(don't|doesn't|didn't|isn't|aren't|wasn't|weren't|won't|wouldn't|can't|couldn't|shouldn't|mustn't|needn't|it's|that's|there's|here's|what's|who's|where's|when's|how's|I'm|you're|he's|she's|we're|they're|I've|you've|we've|they've|I'd|you'd|he'd|she'd|we'd|they'd|I'll|you'll|he'll|she'll|we'll|they'll|let's)\b/gi;

const SEMICOLONS = /;/g;

// Pass 1 §12. The AI-word and sales list. These are the words that
// dress an ordinary fact as something more; each has a plain
// replacement or is removable.
const AI_WORDS = [
  "seamless",
  "seamlessly",
  "robust",
  "robustly",
  "powerful",
  "powerfully",
  "cutting-edge",
  "cutting edge",
  "effortless",
  "effortlessly",
  "world-class",
  "world class",
  "next-generation",
  "next generation",
  "revolutionary",
  "revolutionize",
  "game-changing",
  "game changing",
  "state-of-the-art",
  "state of the art",
  "leverage",
  "leveraging",
  "synergy",
  "synergies",
  "best-in-class",
  "best in class",
  "groundbreaking",
  "renowned",
  "stunning",
  "breathtaking",
  "transformative",
  "holistic",
  "pivotal",
  "vibrant",
  "intricate",
  "meticulous",
  "elevate",
  "unlock",
  "testament",
  "tapestry",
] as const;

// §18 "avoiding is/has" words. These are accurate in a technical
// sense ("the probe serves as the readiness gate"), so they are
// advisory: the polisher fixes one only when it is already rewriting
// the span, and a hard drift count never forces the rewrite.
const ADVISORY_AI_WORDS = ["serves as", "stands as", "boasts"] as const;

// Pass 1 §n patterns. Each pattern is a tell a careful writer rarely
// produces on purpose, so it is hard by default. §14 is the method's
// "weak alone": a real relation can use "linked to", so it is
// advisory and never moves the drift count.
const TELLS: Array<{
  rule: string;
  weight: SteWeight;
  re: RegExp;
  hint: string;
}> = [
  {
    rule: "§1",
    weight: "hard",
    re: /\b(?:it'?s|it is|this is|that'?s|is)\s+not\s+(?:just|only|merely|simply|about)\b/i,
    hint: "state the point instead of the not-X-but-Y contrast",
  },
  {
    rule: "§1",
    weight: "hard",
    re: /\bnot\s+(?:just|only|merely)\b[^.]{0,80}\bbut\b/i,
    hint: "state the point instead of the not-X-but-Y contrast",
  },
  {
    rule: "§1",
    weight: "hard",
    re: /\bisn'?t\s+(?:just\s+)?about\b/i,
    hint: "state the point instead of the not-X-but-Y contrast",
  },
  {
    rule: "§22",
    weight: "hard",
    re: /^(?:great question|certainly|of course|sure|absolutely)[!,.]/i,
    hint: "delete the chatbot opener",
  },
  {
    rule: "§22",
    weight: "hard",
    re: /\bi hope this helps\b|\blet me know if\b|\bwould you like me to\b|\bfeel free to\b|\bhappy to help\b/i,
    hint: "delete the chatbot closer",
  },
  {
    rule: "§4",
    weight: "hard",
    re: /\blet'?s (?:dive|delve|break (?:this|it) down|explore|unpack)\b|\bhere'?s the thing\b|\bwithout further ado\b/i,
    hint: "start with the point; delete the run-up",
  },
  {
    rule: "§3",
    weight: "hard",
    re: /\bat its core\b|\bthe real question is\b|\bfundamentally\b|\bat the end of the day\b/i,
    hint: "say the plain claim instead of the deep-sounding saying",
  },
  {
    rule: "§2",
    weight: "hard",
    re: /\blet that sink in\b|\band that changes everything\b|\bthat'?s the real (?:win|story)\b|\bread that again\b/i,
    hint: "cut the dramatic closer; it adds no fact",
  },
  {
    rule: "§5",
    weight: "hard",
    re: /\bdon'?t get me wrong\b|\bto be clear\b|\bone might be tempted\b/i,
    hint: "remove the objection that appears nowhere else",
  },
  {
    rule: "§23",
    weight: "hard",
    re: /\bas of my (?:last|latest) (?:update|training)\b|\bbased on (?:the )?available information\b/i,
    hint: "delete the knowledge-limit hedge",
  },
  {
    // Upstream marks stacked qualifiers "weak alone": a real
    // writer stacks hedges rarely, but one sighting proves
    // nothing. Advisory, so it never moves the drift count.
    rule: "§9",
    weight: "advisory",
    re: /\b(?:could|may|might) (?:potentially|possibly|arguably)\b/i,
    hint: "keep one hedge, not two",
  },
  {
    rule: "§17",
    weight: "hard",
    re: /\b(?:experts|studies|many people|observers) (?:say|agree|show|believe|suggest)\b/i,
    hint: "name the source or delete the claim",
  },
  {
    rule: "§15",
    weight: "hard",
    re: /,\s+(?:highlighting|underscoring|emphasizing|ensuring|reflecting|showcasing|fostering|cultivating|contributing to)\b/i,
    hint: "delete the shallow -ing rider or make it a sentence",
  },
  {
    rule: "§13",
    weight: "hard",
    re: /\b(?:plays|play|played) a (?:pivotal|crucial|key|vital) role\b|\bmarks? a (?:significant|major) milestone\b|\bthe future looks bright\b/i,
    hint: "say what happened instead of inflating it",
  },
  {
    rule: "§14",
    weight: "advisory",
    re: /\b(?:is|are|was|were) associated with\b|\b(?:in connection with|linked to|tied to)\b/i,
    hint: "name the relation: caused, part of, follows",
  },
  {
    rule: "§2",
    weight: "hard",
    re: /^(?:that'?s|this is) (?:the real|why it|what) /i,
    hint: "cut the closer if it repeats the point",
  },
];

// Sentence-length caps. The mechanical linter is the source of truth
// for STE drift counts. The narrator contract (SKILL.md) and the
// polisher prompt (agents/ste-polisher.md) MUST agree with these
// numbers, otherwise the polisher will rewrite sentences the linter
// does not flag (wasted tokens) or will not converge on the linter's
// threshold (skipped rewrites). If you change these values, change
// the docs and the prompt in lockstep.
//
// The caps are the STE80 setting: ASD-STE100 says 20 / 25, and this
// repo allows a two-word overrun before a split would break meaning.
const MAX_SENTENCE_WORDS_INSTRUCTION = 22;
const MAX_SENTENCE_WORDS_DESCRIPTIVE = 27;

// Pass 2 S13: one topic per paragraph, six sentences at most.
const MAX_PARAGRAPH_SENTENCES = 6;

export type LintReport = {
  surface: string;
  violations: Violation[];
};

const FENCE_RE = /^\s*(?:```|~~~)/;

// maskMarkdownLinks leaves each link's label and drops its destination.
// A scanner rather than a regex: the link pattern had nested quantifiers
// and the analyzer read it as super-linear. Brackets do not nest in the
// shapes the narrator writes, so the first `]` and `)` close the span.
function maskMarkdownLinks(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    let start = -1;
    if (line[i] === "!" && line[i + 1] === "[") start = i + 1;
    else if (line[i] === "[") start = i;
    if (start < 0) {
      out += line[i];
      i += 1;
      continue;
    }
    const closeBracket = line.indexOf("]", start + 1);
    if (closeBracket < 0 || line[closeBracket + 1] !== "(") {
      out += line[i];
      i += 1;
      continue;
    }
    const closeParen = line.indexOf(")", closeBracket + 2);
    if (closeParen < 0) {
      out += line[i];
      i += 1;
      continue;
    }
    out += line.slice(start + 1, closeBracket);
    i = closeParen + 1;
  }
  return out;
}

// proseLines returns each line that carries prose, with the Markdown
// that must not be linted masked out. A fenced block is skipped
// entirely. Inline code, link targets, and URLs become placeholders,
// so `don't` in a code span is not a contraction and a dash in a URL
// is not a dash. A link keeps its label because the label is prose.
export function proseLines(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const raw of text.split("\n")) {
    if (FENCE_RE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const masked = maskMarkdownLinks(raw.replace(/`[^`]*`/g, " CODE ")).replace(
      /https?:\/\/\S+/g,
      " URL ",
    );
    out.push(masked);
  }
  return out;
}

// isHeadingLine reports whether a line is an ATX heading. A heading
// is a label, not a sentence: the dash rule and the semicolon rule
// skip it, and the structural rules treat it as a block. One
// definition, so a change to what counts as a heading lands in one
// place instead of a copy per rule.
export function isHeadingLine(line: string): boolean {
  return /^#{1,6}\s/.test(line.trim());
}

function isStructuralLine(line: string): boolean {
  const t = line.trim();
  return (
    t === "" ||
    isHeadingLine(t) ||
    /^\|/.test(t) ||
    /^[-*+]\s/.test(t) ||
    /^\d+[.)]\s/.test(t) ||
    /^>/.test(t)
  );
}

function countWords(sentence: string): number {
  return sentence.split(/\s+/).filter(Boolean).length;
}

function sentencesOf(line: string): string[] {
  return line
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// The imperative openers STE treats as an instruction. The distinction
// is what makes the two caps meaningful: an instruction gets 22 words,
// a description 27. Without it the 27 branch is unreachable.
const IMPERATIVE_OPENERS = new Set([
  "add",
  "apply",
  "attach",
  "click",
  "close",
  "configure",
  "connect",
  "copy",
  "create",
  "delete",
  "disconnect",
  "do",
  "download",
  "edit",
  "enter",
  "examine",
  "find",
  "get",
  "give",
  "install",
  "keep",
  "let",
  "make",
  "measure",
  "monitor",
  "move",
  "open",
  "push",
  "pull",
  "put",
  "read",
  "remove",
  "replace",
  "restart",
  "run",
  "select",
  "send",
  "set",
  "start",
  "stop",
  "turn",
  "type",
  "update",
  "upload",
  "use",
  "write",
]);

function isInstruction(sentence: string): boolean {
  const first = (sentence.match(/[A-Za-z][A-Za-z'-]*/)?.[0] ?? "").toLowerCase();
  return IMPERATIVE_OPENERS.has(first);
}

// Pass 2 S2. Table rows, headings, and list items are skipped
// because their length is a layout fact, not a prose fact.
function lintSentenceLength(lines: string[]): Violation[] {
  const violations: Violation[] = [];
  for (const line of lines) {
    if (isStructuralLine(line)) continue;
    for (const sentence of sentencesOf(line)) {
      const words = countWords(sentence);
      const limit = isInstruction(sentence)
        ? MAX_SENTENCE_WORDS_INSTRUCTION
        : MAX_SENTENCE_WORDS_DESCRIPTIVE;
      if (words > limit) {
        violations.push({
          kind: "long-sentence",
          rule: "S2",
          weight: "hard",
          words,
          limit,
          preview: sentence.slice(0, 80),
          hint: "split the sentence at its natural break",
        });
      }
    }
  }
  return violations;
}

// Pass 2 S13. A paragraph is a run of prose lines between blank
// lines. Structural blocks (a table, a list, a heading) are not
// paragraphs and are skipped.
function lintParagraphLength(lines: string[]): Violation[] {
  const violations: Violation[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    if (run.some((l) => isStructuralLine(l))) {
      run = [];
      return;
    }
    const sentences = run.flatMap(sentencesOf);
    if (sentences.length > MAX_PARAGRAPH_SENTENCES) {
      violations.push({
        kind: "paragraph-length",
        rule: "S13",
        weight: "hard",
        words: sentences.length,
        limit: MAX_PARAGRAPH_SENTENCES,
        preview: sentences.slice(0, 2).join(" ").slice(0, 80),
        hint: "split the paragraph; one topic, six sentences at most",
      });
    }
    run = [];
  };
  for (const line of lines) {
    if (line.trim() === "") flush();
    else run.push(line);
  }
  flush();
  return violations;
}

// Pass 1 §8. A dash lets the writer skip the choice of how two
// clauses relate, so models use it everywhere. One violation per
// line bounds the drift on a dash-heavy draft.
function lintDashes(lines: string[]): Violation[] {
  const out: Violation[] = [];
  for (const line of lines) {
    // A dash in a table cell or a bullet is prose and counts. Only a
    // heading is a label rather than a sentence.
    if (isHeadingLine(line)) continue;
    if (/[—–]|\s--\s/.test(line)) {
      out.push({
        kind: "dash",
        rule: "§8",
        weight: "hard",
        preview: line.trim().slice(0, 80),
        hint: "replace the dash with a period, comma, colon, or parentheses",
      });
    }
  }
  return out;
}

function lintCurlyQuotes(lines: string[]): Violation[] {
  const out: Violation[] = [];
  for (const line of lines) {
    if (/[“”‘’]/.test(line)) {
      out.push({
        // Upstream marks curly quotes "weak alone". A straight
        // quote is a house style, not a claim about the code, so
        // one sighting never moves the drift count.
        kind: "curly-quotes",
        rule: "§21",
        weight: "advisory",
        preview: line.trim().slice(0, 80),
        hint: "use straight quotes",
      });
    }
  }
  return out;
}

function lintTells(lines: string[]): Violation[] {
  const out: Violation[] = [];
  for (const raw of lines) {
    // Trim before matching: the anchored tells must fire on an
    // indented list item or a quoted paragraph, not only on a line
    // that starts at column zero.
    const line = raw.trim();
    if (!line) continue;
    for (const tell of TELLS) {
      const m = tell.re.exec(line);
      if (!m) continue;
      out.push({
        kind: "ai-tell",
        rule: tell.rule,
        weight: tell.weight,
        match: m[0],
        preview: line.slice(0, 80),
        hint: tell.hint,
      });
    }
  }
  return out;
}

function lintAiWords(
  text: string,
): Array<{ match: string; weight: SteWeight; rule: string }> {
  const found: Array<{ match: string; weight: SteWeight; rule: string }> = [];
  const scan = (
    words: readonly string[],
    weight: SteWeight,
    rule: string,
  ): void => {
    for (const word of words) {
      const escaped = word.replace(/\s+/g, "\\s+");
      const re = new RegExp(`\\b${escaped}\\b`, "gi");
      const matches = text.match(re);
      if (matches) {
        for (const m of matches) found.push({ match: m, weight, rule });
      }
    }
  };
  scan(AI_WORDS, "hard", "§12");
  scan(ADVISORY_AI_WORDS, "advisory", "§18");
  return found;
}

export function lint(text: string | null | undefined, surface: string = "text"): LintReport {
  if (typeof text !== "string" || !text) {
    return { surface, violations: [] };
  }
  const prose = proseLines(text);
  const joined = prose.join("\n");
  const violations: Violation[] = [];

  const contractions = joined.match(CONTRACTIONS) || [];
  for (const c of contractions) {
    violations.push({
      // Upstream's 80% column allows contractions; only strict
      // mode bans them. The semicolon below stays hard, because
      // upstream bans semicolons at both columns.
      kind: "contraction",
      rule: "S15",
      weight: "advisory",
      match: c,
      hint: "expand the contraction: do not, is not, it is",
    });
  }

  // The semicolon rule names the line it is in, and it does not
  // count a heading. Every other rule carries the offending text,
  // and the semicolon was the only one that did not: the polisher
  // was told "1 occurrence(s)" and had to guess where. A heading is
  // a label rather than a sentence — the same rule the dash check
  // already follows — and "## TL;DR" carries the semicolon of the
  // abbreviation it is ("too long; didn't read"). Counting it put
  // every review at one drift the loop could never clear: the
  // heading has to survive the rewrite, so the number never came
  // down and the loop plateaued with the draft unpolished.
  const semicolonLines = prose.filter((line) => {
    if (isHeadingLine(line)) return false;
    return line.includes(";");
  });
  if (semicolonLines.length > 0) {
    const semicolonCount = semicolonLines.reduce(
      (n, line) => n + (line.match(SEMICOLONS) || []).length,
      0,
    );
    violations.push({
      kind: "semicolon",
      rule: "S15",
      weight: "hard",
      count: semicolonCount,
      preview: semicolonLines[0]!.trim().slice(0, 80),
      hint: "write two sentences or a list",
    });
  }

  for (const m of lintAiWords(joined)) {
    violations.push({
      kind: "marketing-adjective",
      rule: m.rule,
      weight: m.weight,
      match: m.match,
      hint: "cut the word or replace it with the plain fact",
    });
  }

  violations.push(...lintTells(prose));
  violations.push(...lintDashes(prose));
  violations.push(...lintCurlyQuotes(prose));
  violations.push(...lintSentenceLength(prose));
  violations.push(...lintParagraphLength(prose));
  return { surface, violations };
}

/**
 * Lint every surface of a review.
 *
 * The surface prefix says which stage the report came from, and it is
 * how the dashboard's drift report and the run log name the same
 * surface. An EMPTY prefix yields the bare names — "summary",
 * "inline-3" — which is what the polisher's own report uses: the
 * polisher copies a surface name into its rewrite blocks, so the name
 * it is given has to be the name the contract uses.
 */
export function lintReview(review: import("../types.ts").Review | null | undefined, surfacePrefix: string = "review"): LintReport[] {
  const reports: LintReport[] = [];
  const surface = (name: string): string =>
    surfacePrefix ? `${surfacePrefix}.${name}` : name;
  if (review && typeof review.summary === "string" && review.summary) {
    reports.push(lint(review.summary, surface("summary")));
  }
  if (review && Array.isArray(review.inlineComments)) {
    for (let i = 0; i < review.inlineComments.length; i++) {
      const c = review.inlineComments[i];
      if (!c) continue;
      if (typeof c.body === "string" && c.body) {
        reports.push(lint(c.body, surface(`inline-${i + 1}`)));
      }
    }
  }
  return reports;
}

export function summarize(reports: LintReport[] | null | undefined): Array<{ surface: string } & Violation> {
  const out: Array<{ surface: string } & Violation> = [];
  for (const r of reports || []) {
    for (const v of r.violations || []) {
      out.push({ surface: r.surface, ...v });
    }
  }
  return out;
}

// countDrift is the number the polisher loop and the dashboard
// compare against the threshold. Only hard rules count: an advisory
// tell is the method's "weak alone", and a single sighting must not
// spend an iteration. A violation with no weight (legacy callers and
// tests) counts as hard.
export function countDrift(reports: LintReport[] | null | undefined): number {
  let n = 0;
  for (const r of reports || []) {
    for (const v of r.violations || []) {
      if (v.weight !== "advisory") n += 1;
    }
  }
  return n;
}

// countAdvisory reports the advisory tells, for the run log. They do
// not move the threshold but the operator should see them.
export function countAdvisory(reports: LintReport[] | null | undefined): number {
  let n = 0;
  for (const r of reports || []) {
    for (const v of r.violations || []) {
      if (v.weight === "advisory") n += 1;
    }
  }
  return n;
}
