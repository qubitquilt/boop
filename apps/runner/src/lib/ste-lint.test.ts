import { test } from "node:test";
import assert from "node:assert/strict";

import {
  countAdvisory,
  countDrift,
  isHeadingLine,
  lint,
  lintReview,
  proseLines,
  summarize,
} from "./ste-lint.ts";

// STE (Simplified Technical English) linter tests.
//
// The linter is a sanity check on the LLM's review output.
// The narrator is told to follow the rules in SKILL.md; the
// linter is the guard rail that catches drift. Tests pin
// the rule set so a future change is deliberate.

test("lint returns no violations for a clean sentence", () => {
  const r = lint("The runner parses the LLM output as a single block.");
  assert.equal(r.violations.length, 0);
});

test("lint flags contractions", () => {
  const r = lint("The runner doesn't crash. It's a small change.");
  // The matcher is greedy; both "doesn't" and "It's" should fire.
  const kinds = r.violations.map((v) => v.kind);
  assert.ok(kinds.includes("contraction"));
  // At least two contractions caught.
  const contractionViolations = r.violations.filter(
    (v) => v.kind === "contraction",
  );
  assert.ok(contractionViolations.length >= 2);
});

test("lint flags semicolons", () => {
  const r = lint("First clause; second clause.");
  const kinds = r.violations.map((v) => v.kind);
  assert.ok(kinds.includes("semicolon"));
});

test("the semicolon violation names the line it is in", () => {
  // Every other rule carries the offending text. The semicolon was
  // the only one that did not, and the polisher had to guess where
  // it was, so it could not fix one.
  const r = lint("The first clause; the second clause.");
  const semicolon = r.violations.find((v) => v.kind === "semicolon");
  assert.ok(semicolon, "the semicolon must be flagged");
  assert.equal(semicolon?.preview, "The first clause; the second clause.");
  assert.equal(semicolon?.count, 1);
});

test("the semicolon count spans every line, and the preview names the first", () => {
  // The count is the number of semicolons in the prose, not the
  // number of lines that carry one. The preview names the first
  // line, so the polisher gets one location for a count of two.
  const r = lint("First line; second thought.\n\nAnother line; more drift here.");
  const semicolon = r.violations.find((v) => v.kind === "semicolon");
  assert.ok(semicolon, "both semicolons must be flagged");
  assert.equal(semicolon?.count, 2);
  assert.equal(semicolon?.preview, "First line; second thought.");
});

test("a heading is a label, not a sentence", () => {
  // "## TL;DR" carries the semicolon of the abbreviation it is
  // ("too long; didn't read"). Counting it put every review at one
  // drift the loop could never clear: a heading has to survive the
  // rewrite, so the count never came down and the loop plateaued
  // with the draft unpolished.
  //
  // The prose line carries a semicolon of its own, so the fixture
  // fails in both directions: a filter that was dropped reports two,
  // and one that over-exempted (a filter that skipped the prose
  // after a heading) reports none.
  const r = lint("## TL;DR\n\nThe audit found two follow-ups; both shipped.");
  const semicolons = r.violations.filter((v) => v.kind === "semicolon");
  assert.equal(
    semicolons.length,
    1,
    "the heading's semicolon is the abbreviation, not prose",
  );
  assert.equal(
    semicolons[0]?.preview,
    "The audit found two follow-ups; both shipped.",
    "the prose line after the heading is still prose",
  );
});

test("isHeadingLine defines what counts as a heading", () => {
  // One definition, shared by the structural rules, the dash skip
  // and the semicolon skip.
  assert.equal(isHeadingLine("## TL;DR"), true);
  assert.equal(isHeadingLine("  ## Indented heading  "), true);
  assert.equal(isHeadingLine("#NotAHeading"), false, "a hash needs a space");
  assert.equal(isHeadingLine("####### Too deep"), false, "a heading is six hashes at most");
  assert.equal(isHeadingLine("- A bullet"), false);
});

test("the dash rule skips a heading too", () => {
  // The dash rule skips headings for the same reason the semicolon
  // rule does: a heading is a label rather than a sentence. Without
  // the skip, "## TL;DR — notes" put a review at one drift the
  // polisher could not clear.
  const r = lint("## TL;DR — notes");
  assert.equal(
    r.violations.filter((v) => v.kind === "dash").length,
    0,
    "the heading's dash is a label, not prose",
  );
  // The same dash in prose is still drift, so the skip is not the
  // rule getting weaker.
  assert.ok(
    lint("The migration — which took six weeks — is done.").violations.some(
      (v) => v.kind === "dash",
    ),
    "a dash in a sentence is still drift",
  );
});

test("lint flags marketing adjectives", () => {
  const r = lint("This is a seamless and robust implementation.");
  const words = r.violations
    .filter((v) => v.kind === "marketing-adjective")
    .map((v) => v.match);
  assert.ok(words.includes("seamless"));
  assert.ok(words.includes("robust"));
});

test("lint flags long instructions at 22 words", () => {
  // "Read" opens an instruction, so the 22-word cap applies.
  const long = "Read the last block the runner finds and then parse the assistant text for the structured summary inline comments confidence and end markers before you surface the result to the operator log line";
  const r = lint(long);
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.ok(longSentences.length > 0, "expected long-sentence violation");
  assert.equal(longSentences[0].limit, MAX_INSTRUCTION_CAP);
});

test("lint flags long descriptions at 27 words, not 22", () => {
  // "The runner…" is a description, so the 27-word cap applies. This
  // pins the branch the old code never reached.
  const long = "The runner reads the last block it finds and then parses the assistant text for the structured summary inline comments confidence and end markers before it surfaces the result to the operator log line";
  const r = lint(long);
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.ok(longSentences.length > 0, "expected long-sentence violation");
  assert.equal(longSentences[0].limit, 27);
});

test("lint allows short sentences under the cap", () => {
  const r = lint("The runner parses the output. It lints the prose.");
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.equal(longSentences.length, 0);
});

test("lint skips list items in the sentence-length check", () => {
  const text = [
    "- The runner is small.",
    "- The linter runs on the summary and the inline comments before posting.",
    "- The status thread is the existing surface for pull request triggers.",
  ].join("\n");
  const r = lint(text);
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.equal(longSentences.length, 0);
});

test("lint skips markdown headings in the sentence-length check", () => {
  const r = lint("## A heading that is also a very long sentence about the structure of the linter and its rules and its application to the LLM output");
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.equal(longSentences.length, 0);
});

test("lintReview reports the summary + each inline comment", () => {
  const review = {
    summary: "The runner is fast. It's correct.",
    inlineComments: [
      { path: "a.ts", line: 1, body: "Don't do this." },
      { path: "b.ts", line: 2, body: "This is a seamless fix." },
    ],
  };
  const reports = lintReview(review);
  // 1 summary + 2 inlines = 3 reports.
  assert.equal(reports.length, 3);
  // The summary has a contraction.
  assert.ok(
    reports[0].violations.some((v) => v.kind === "contraction"),
    "summary should have a contraction flag",
  );
  // The first inline has a contraction.
  assert.ok(
    reports[1].violations.some((v) => v.kind === "contraction"),
    "inline 1 should have a contraction flag",
  );
  // The second inline has a marketing adjective.
  assert.ok(
    reports[2].violations.some((v) => v.kind === "marketing-adjective"),
    "inline 2 should have a marketing flag",
  );
});

test("lintReview handles empty / missing fields gracefully", () => {
  assert.equal(lintReview({}).length, 0);
  assert.equal(lintReview({ summary: "" }).length, 0);
  assert.equal(lintReview({ inlineComments: [] }).length, 0);
  assert.equal(lintReview(null).length, 0);
  assert.equal(lintReview(undefined).length, 0);
});

test("summarize flattens reports into one violation list", () => {
  const reports = [
    { surface: "summary", violations: [{ kind: "contraction" }] },
    { surface: "inline-1", violations: [{ kind: "semicolon" }] },
  ];
  const flat = summarize(reports);
  assert.equal(flat.length, 2);
  assert.equal(flat[0].surface, "summary");
  assert.equal(flat[1].surface, "inline-1");
});

// --- Pass 1: AI tells ----------------------------------------------------

test("lint flags the not-X-but-Y contrast and names its rule", () => {
  const r = lint("This is not just a cache, it is a new layer.");
  const tell = r.violations.find((v) => v.kind === "ai-tell");
  assert.ok(tell, "expected an ai-tell violation");
  assert.equal(tell.rule, "§1");
  assert.equal(tell.weight, "hard");
});

test("lint flags a run-up, a dramatic closer, and chatbot residue", () => {
  assert.ok(
    lint("Let's dive into the retry logic.").violations.some(
      (v) => v.kind === "ai-tell" && v.rule === "§4",
    ),
  );
  assert.ok(
    lint("That's the real win.").violations.some(
      (v) => v.kind === "ai-tell" && v.rule === "§2",
    ),
  );
  assert.ok(
    lint("Great question! The runner retries.").violations.some(
      (v) => v.kind === "ai-tell" && v.rule === "§22",
    ),
  );
});

test("lint flags a shallow -ing rider and a stacked hedge", () => {
  assert.ok(
    lint("The runner retries the write, ensuring the line lands.").violations.some(
      (v) => v.kind === "ai-tell" && v.rule === "§15",
    ),
  );
  assert.ok(
    lint("This could potentially drop the tail.").violations.some(
      (v) => v.kind === "ai-tell" && v.rule === "§9",
    ),
  );
});

test("lint flags a dash used as glue and a curly quote", () => {
  const dash = lint("The migration — which took six weeks — is done.");
  assert.ok(dash.violations.some((v) => v.kind === "dash" && v.rule === "§8"));
  const quote = lint('The flag is “true” by default.');
  assert.ok(
    quote.violations.some((v) => v.kind === "curly-quotes" && v.rule === "§21"),
  );
});

test("lint flags AI words with the §12 rule", () => {
  const r = lint("This is a seamless and pivotal change.");
  const words = r.violations
    .filter((v) => v.kind === "marketing-adjective")
    .map((v) => v.match);
  assert.ok(words.includes("seamless"));
  assert.ok(words.includes("pivotal"));
  assert.ok(
    r.violations
      .filter((v) => v.kind === "marketing-adjective")
      .every((v) => v.rule === "§12"),
  );
});

test("lint treats avoiding is/has as advisory, not hard drift (§18)", () => {
  const r = lint("The probe serves as the readiness gate.");
  const word = r.violations.find((v) => v.kind === "marketing-adjective");
  assert.ok(word, "expected an ai-word violation");
  assert.equal(word.rule, "§18");
  assert.equal(word.weight, "advisory");
  assert.equal(countDrift([r]), 0, "an accurate technical use must not force a rewrite");
});

test("lint flags a dash inside a table cell and a bullet", () => {
  const table = lint("| F1 | Follow-up | `a.ts:1` | The write — which is async — drops. |");
  assert.ok(table.violations.some((v) => v.kind === "dash"));
  const bullet = lint("- The retry — after the timeout — drops the line.");
  assert.ok(bullet.violations.some((v) => v.kind === "dash"));
});

// --- Pass 2: STE80 structure --------------------------------------------

test("lint flags a paragraph over six sentences (S13)", () => {
  const paragraph = [
    "The runner reads the config.",
    "It checks the schema.",
    "It starts the server.",
    "It waits for the port.",
    "It logs the address.",
    "It serves the request.",
    "It stops on a signal.",
  ].join(" ");
  const r = lint(paragraph);
  const p = r.violations.find((v) => v.kind === "paragraph-length");
  assert.ok(p, "expected a paragraph-length violation");
  assert.equal(p.rule, "S13");
  assert.equal(p.limit, 6);
});

test("lint keeps the sentence caps and names the S2 rule", () => {
  const long =
    "The runner reads the last block it finds, then parses the assistant text for the structured summary inline comments confidence and end markers before it surfaces the result to the operator log line";
  const r = lint(long);
  const longSentences = r.violations.filter((v) => v.kind === "long-sentence");
  assert.ok(longSentences.length > 0, "expected long-sentence violation");
  assert.equal(longSentences[0].rule, "S2");
  // A description gets the 27-word cap.
  assert.equal(longSentences[0].limit, 27);
});

// --- Markdown is protected ----------------------------------------------

test("proseLines masks inline code, links, and URLs", () => {
  const [line] = proseLines("Set `it's` in [the guide](https://example.com/a—b).");
  assert.ok(line);
  assert.doesNotMatch(line, /it's/);
  assert.doesNotMatch(line, /—/);
  assert.match(line, /the guide/);
});

test("lint ignores code spans, fenced blocks, and URLs", () => {
  assert.equal(
    countDrift([lint("Set `don't` as the default.")]),
    0,
    "a contraction inside inline code is not prose",
  );
  assert.equal(
    countDrift([lint("```\nconst x = 'seamless'; // don't\n```")]),
    0,
    "a fenced block is not prose",
  );
  assert.equal(
    countDrift([lint("See https://example.com/a—b for the detail.")]),
    0,
    "a dash inside a URL is not a dash",
  );
});

// --- Weights -------------------------------------------------------------

test("countDrift counts hard rules only; advisories are reported separately", () => {
  const review = lint("The outage was linked to the DNS change.");
  assert.equal(countDrift([review]), 0, "§14 is weak alone and must not count");
  assert.equal(countAdvisory([review]), 1);
  // A hard tell in the same prose counts; the contraction beside it
  // does not — upstream's 80% column allows contractions, so S15's
  // contraction half is advisory too.
  assert.equal(countDrift([lint("Great question! It's fine.")]), 1, "§22 is hard; the contraction is advisory");
  assert.equal(countAdvisory([lint("Great question! It's fine.")]), 1);
});

test("summarize still returns both weights for the dashboard and log", () => {
  const flat = summarize([lint("The outage was linked to the DNS change.")]);
  assert.equal(flat.length, 1);
  assert.equal(flat[0]?.weight, "advisory");
});

const MAX_INSTRUCTION_CAP = 22;
