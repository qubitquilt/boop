import { test } from "node:test";
import assert from "node:assert/strict";

import { lintSummary, mergeLintReports } from "./summary_lint.ts";
import type { Finding } from "../types.ts";

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    expert: "correctness",
    severity: "blocking",
    title: "Compile supersede drops the earlier declaration",
    body: "The earlier declaration is dropped instead of appended.",
    path: "internal/compile/compile.go",
    line: 88,
    ...over,
  };
}

test("lintSummary leaves clean summaries byte-identical", () => {
  const clean = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/compile/compile.go:88` (see B1). Calling render() or `getComments()` works, and [docs]() stays intact.",
    "",
    "Use ``git `status` `` inside prose without false positives.",
    "",
    "## Findings",
    "",
    "| ID | Finding |",
    "| -- | ------- |",
    "| ![B1 Blocking](https://shieldcn.dev/group/badge/B1-grey+badge/Blocking-critical.svg?size=xs) | **Compile supersede drops the earlier declaration**<br><sub>`internal/compile/compile.go:88`</sub> |",
    "",
    "```ts",
    "// inside fence: (``), (), B9, | unclosed",
    "```",
    "",
    "## Pre-existing code (unchanged at the base commit; this PR may still worsen its behavior)",
    "",
    "The mechanical gate matched the flagged code against the file at the base commit.",
    "",
    "- `F2` (src/old.ts) legacy note",
    "",
  ].join("\n");

  const { summary, report } = lintSummary(clean, {
    findings: [finding()],
    inlineKeys: new Set(["internal/compile/compile.go:88"]),
  });

  assert.equal(summary, clean);
  assert.equal(report.hits, 0);
  assert.equal(report.repaired, 0);
  assert.equal(report.unrepairable, 0);
  assert.deepEqual(report.samples, []);
  assert.deepEqual(report.gaps, []);
});

test("lintSummary restores canon#5 e7a4e3f husks unambiguously from the ledger", () => {
  const findings: Finding[] = [
    finding({
      id: "supersede-1",
      severity: "blocking",
      title: "Supersede is append-only in compiler",
      path: "internal/compile/supersede.go",
      line: 42,
    }),
    finding({
      id: "stale-2",
      severity: "follow-up",
      title: "StaleNodes merge semantics drop deletes",
      path: "internal/graph/stale.go",
      line: 117,
    }),
    finding({
      id: "legacy-3",
      severity: "follow-up",
      title: "Slugged legacy tenant shadows active rows",
      path: "internal/store/tenant.go",
      line: 63,
    }),
    finding({
      id: "prior-4",
      severity: "optional",
      title: "Unparsable prior value treated as no prior row",
      path: "internal/store/prior.go",
      line: 19,
    }),
    finding({
      id: "cache-5",
      severity: "optional",
      title: "Cache invalidation skips cold entries",
      path: "internal/cache/cold.go",
      line: 88,
    }),
  ];

  const seeded = [
    "## TL;DR",
    "",
    "Supersede itself (``) is append-only, and StaleNodes merge semantics (``) handle both paths.",
    "",
    "The lookup would shadow any tenant ever slugged legacy (), while the parser treats an unparsable prior value as no prior row ().",
    "",
    "Also note ```` for cold cache invalidation.",
  ].join("\n");

  const { summary, report } = lintSummary(seeded, { findings });

  assert.doesNotMatch(summary, /\(``\)|\(\)|````|``/);
  assert.match(summary, /Supersede itself \(`internal\/compile\/supersede\.go:42`\) is append-only/);
  assert.match(summary, /StaleNodes merge semantics \(`internal\/graph\/stale\.go:117`\) handle both paths/);
  assert.match(summary, /slugged legacy \(`internal\/store\/tenant\.go:63`\)/);
  assert.match(summary, /no prior row \(`internal\/store\/prior\.go:19`\)/);
  assert.match(summary, /Also note `internal\/cache\/cold\.go:88` for cold cache invalidation\./);
  assert.equal(report.hits, 5);
  assert.equal(report.repaired, 5);
  assert.equal(report.unrepairable, 0);
  assert.deepEqual(report.gaps, []);
});

test("lintSummary strips unrepairable and ambiguous husks with dangling punctuation and records gaps", () => {
  const ambiguousFindings: Finding[] = [
    finding({
      id: "t1",
      title: "Slugged legacy tenant collision in lookup",
      path: "internal/store/a.go",
      line: 10,
    }),
    finding({
      id: "t2",
      title: "Slugged legacy tenant shadow in insert",
      path: "internal/store/b.go",
      line: 20,
    }),
  ];

  const seeded = [
    "## TL;DR",
    "",
    "Supersede itself (``) is append-only.",
    "It would shadow any tenant ever slugged legacy ().",
    "It treats an unparsable prior value as no prior row ().",
    "Check (foo, ````) and (``): fails on null.",
    "- ()",
  ].join("\n");

  const { summary, report } = lintSummary(seeded, {
    findings: ambiguousFindings,
    inlineKeys: new Set(),
  });

  assert.doesNotMatch(summary, /``/);
  assert.doesNotMatch(summary, /\(\)/);
  assert.match(summary, /Supersede itself is append-only\./);
  assert.match(summary, /slugged legacy\./);
  assert.match(summary, /no prior row\./);
  assert.match(summary, /Check \(foo\) and: fails on null\./);
  assert.equal(summary.includes("- ()"), false);
  assert.equal(report.hits, 6);
  assert.equal(report.repaired, 0);
  assert.equal(report.unrepairable, 6);
  assert.equal(report.gaps.length, 6);
});

test("lintSummary resolves or drops orphan finding ids without touching tabled ids or path tokens", () => {
  const findings: Finding[] = [
    finding({
      id: "b-1",
      severity: "blocking",
      title: "Null pointer in handler",
      path: "handler.go",
      line: 10,
    }),
    finding({
      id: "b-2",
      severity: "blocking",
      title: "Compile supersede drops the earlier declaration",
      path: "internal/compile/compile.go",
      line: 88,
    }),
  ];

  const body = [
    "## TL;DR",
    "",
    "B1 is tabled, while B2 also needs a fix before merge. See `src/B2/file.ts` and B9 for context.",
    "",
    "The Compile supersede drops the earlier declaration issue (B2) is critical, and **F5** is unrelated.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `handler.go:10` | Null pointer in handler |",
  ].join("\n");

  const { summary, report } = lintSummary(body, { findings });

  // B1 has a table row -> kept untouched.
  assert.match(summary, /^B1 is tabled/m);
  // Path token src/B2/file.ts -> kept untouched.
  assert.match(summary, /`src\/B2\/file\.ts`/);
  // Orphan B2 resolved to title fragment; redundant (B2) dropped.
  assert.doesNotMatch(summary.replace("src/B2/file.ts", ""), /\bB2\b/);
  assert.match(summary, /Compile supersede drops the earlier declaration also needs a fix/);
  assert.match(summary, /The Compile supersede drops the earlier declaration issue is critical/);
  // Unresolvable B9 and **F5** dropped cleanly without **** residue.
  assert.doesNotMatch(summary, /\bB9\b/);
  assert.doesNotMatch(summary, /\bF5\b/);
  assert.equal(summary.includes("****"), false);
  assert.equal(report.hits, 4);
  assert.equal(report.repaired, 2);
  assert.equal(report.unrepairable, 2);
  assert.equal(report.gaps.length, 2);
});

test("lintSummary repairs malformed table shapes: missing separator, unclosed pipe, unclosed backtick", () => {
  const broken = [
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "| B1 | 🔴 Blocking | `a.ts:1 | Missing check",
  ].join("\n");

  const { summary, report } = lintSummary(broken);
  const lines = summary.split("\n");

  assert.equal(lines[2], "| ID | Tier | File : Line | Summary |");
  assert.equal(lines[3], "| --- | --- | --- | --- |");
  assert.equal(lines[4], "| B1 | 🔴 Blocking | `a.ts:1` | Missing check |");
  assert.ok(report.hits >= 3);
  assert.equal(report.unrepairable, 0);
});

test("lintSummary leaves legitimate paired multi-backtick spans untouched (PR #998 TRAP-1)", () => {
  // A paired multi-backtick span WITH content is ordinary Markdown. Reading
  // its two delimiters as separate empty spans and stripping them rewrites
  // valid prose and can splice a ledger reference into the delimiter gaps.
  const clean = [
    "## TL;DR",
    "",
    "Use ``foo`` and ````a``b```` and `` `x` `` inside prose without losing them.",
    "An empty pair `` stays a husk.",
  ].join("\n");

  const { summary, report } = lintSummary(clean, {
    findings: [finding()],
  });

  assert.match(summary, /Use ``foo`` and ````a``b```` and `` `x` `` inside prose/);
  assert.doesNotMatch(summary, /`` stays a husk/);
  assert.equal(report.hits, 1, "only the empty pair is a hit");
  assert.equal(report.unrepairable, 1);
});

test("lintSummary aligns a separator's column count to its header (PR #998 F2)", () => {
  const broken = [
    "| ID | Tier | File : Line | Summary |",
    "| --- | --- |",
    "| B1 | 🔴 Blocking | `a.ts:1` | Missing check |",
  ].join("\n");

  const { summary, report } = lintSummary(broken);
  const lines = summary.split("\n");
  assert.equal(lines[1], "| --- | --- | --- | --- |");
  assert.equal(lines[2], "| B1 | 🔴 Blocking | `a.ts:1` | Missing check |");
  assert.equal(report.repaired, 1);
  assert.equal(report.unrepairable, 0);
});

test("lintSummary pads a short table row to the header's column count (PR #998 F2)", () => {
  const broken = [
    "| ID | Tier | File : Line | Summary |",
    "| --- | --- | --- | --- |",
    "| B1 | 🔴 Blocking |",
  ].join("\n");

  const { summary, report } = lintSummary(broken);
  const lines = summary.split("\n");
  assert.equal(lines[2], "| B1 | 🔴 Blocking | | |");
  assert.equal(report.repaired, 1);
  assert.equal(report.unrepairable, 0);
});

test("lintSummary keeps space-only code spans, parenthesized ones too (PR #998 re-review TRAP-1)", () => {
  // A span containing only spaces is valid Markdown content: it renders as a
  // space. Only a zero-width span (or an unpaired delimiter) is a husk.
  const clean = [
    "## TL;DR",
    "",
    "A ` ` content span stays, and so does ``  `` (two spaces between).",
    "Even inside parentheses ( ` ` ) and ( ``  `` ) it stays.",
    "",
    "An empty pair `` alone is still a husk.",
  ].join("\n");

  const { summary, report } = lintSummary(clean, { findings: [finding()] });

  assert.match(summary, /A ` ` content span stays/);
  assert.match(summary, /``  `` \(two spaces between\)/);
  assert.match(summary, /Even inside parentheses \( ` ` \) and \( ``  `` \) it stays\./);
  assert.match(summary, /An empty pair alone is still a husk\./);
  assert.equal(report.hits, 1, "only the zero-width pair is a hit");
  assert.equal(report.unrepairable, 1);
});

test("lintSummary leaves a literal three-backtick run alone, parenthesized or not (PR #998 re-review F1)", () => {
  // The ticket's husk shapes are exactly ` `` ` and ` ```` `. A longer run
  // is literal text, so the parenthesized check must not claim it.
  const clean = [
    "## TL;DR",
    "",
    "A literal (```) run and a standalone ``` stay as written.",
  ].join("\n");

  const { summary, report } = lintSummary(clean, { findings: [finding()] });

  assert.equal(summary, clean);
  assert.equal(report.hits, 0);
  assert.deepEqual(report.samples, []);
});

test("mergeLintReports aggregates counts, samples, and gaps", () => {
  const a = lintSummary("Supersede (``) fails.").report;
  const b = lintSummary("Legacy ().").report;
  const merged = mergeLintReports(a, b);
  assert.equal(merged.hits, 2);
  assert.equal(merged.unrepairable, 2);
  assert.equal(merged.samples.length, 2);
  assert.equal(merged.gaps.length, 2);
});
