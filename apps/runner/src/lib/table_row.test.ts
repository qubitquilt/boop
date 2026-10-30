import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAlsoFlaggedRow, parseFindingsRow } from "./table_row.ts";

// The table-row grammar moved from a regex with several lazy
// quantifiers into a hand-written cell split (SonarQube
// typescript:S8786). These tests pin the grammar's acceptance and
// refusal, plus linear-time parsing of a long row.

test("parseFindingsRow reads a canonical backticked row", () => {
  assert.deepEqual(parseFindingsRow("| F1 | 🟡 Follow-up | `src/x.ts:10` | nit on naming |"), {
    id: "F1",
    idPrefix: "F",
    idNumber: "1",
    tierCell: "🟡 Follow-up",
    path: "src/x.ts",
    line: "10",
    summary: "nit on naming",
  });
});

test("parseFindingsRow reads a bare location cell", () => {
  const row = parseFindingsRow("| B2 | Blocking | src/a.ts:3 | broken |");
  assert.equal(row?.path, "src/a.ts");
  assert.equal(row?.line, "3");
});

test("parseFindingsRow accepts an empty location cell", () => {
  const row = parseFindingsRow("| O1 | Optional |  | nit |");
  assert.equal(row?.path, "");
  assert.equal(row?.line, "");
});

test("parseFindingsRow keeps the last :digits as the line anchor", () => {
  const row = parseFindingsRow("| F1 | Follow-up | `src/a:12:34` | nit |");
  assert.equal(row?.path, "src/a:12");
  assert.equal(row?.line, "34");
});

test("parseFindingsRow rejoins raw pipes into the summary", () => {
  const row = parseFindingsRow("| F1 | Follow-up | `p:1` | a | b |");
  assert.equal(row?.summary, "a | b");
});

test("parseFindingsRow keeps an escaped pipe inside the path cell", () => {
  // Drift from the old regex, pinned on purpose: the old `[^|`]*?`
  // capture stopped at the raw pipe and shifted every later cell; the
  // split treats `\|` as content, so the row parses as one row with
  // the pipe inside the path.
  const row = parseFindingsRow("| F1 | Follow-up | `apps/x/a\\|b.go:184` | nit |");
  assert.equal(row?.path, "apps/x/a\\|b.go");
  assert.equal(row?.line, "184");
  assert.equal(row?.summary, "nit");
});

test("parseFindingsRow keeps an escaped pipe inside the tier cell", () => {
  // The old grammar ended the tier cell at the raw pipe and read the
  // rest as the location; the split keeps the cell whole.
  const row = parseFindingsRow("| F1 | a\\|b | `p:1` | nit |");
  assert.equal(row?.tierCell, "a\\|b");
  assert.equal(row?.path, "p");
  assert.equal(row?.line, "1");
});

test("parseFindingsRow keeps a backslash that leans on the closing border", () => {
  // A `\` immediately before the row's closing pipe is a literal
  // backslash, not an escape of the border: the pipe still closes the
  // cell instead of leaking into it. The backslash must touch the
  // pipe — a space between them never reaches the `i + 1 < last`
  // guard, so the reverted escape branch passed that shape too.
  const row = parseFindingsRow("| F1 | Follow-up | `p:1` | ends with \\|");
  assert.equal(row?.summary, "ends with \\");
});

test("parseFindingsRow refuses an empty tier cell", () => {
  // `[^|]+?` required one character: adjacent pipes made the line a
  // non-row.
  assert.equal(parseFindingsRow("| F1 || `p:1` | nit |"), null);
});

test("parseFindingsRow accepts a whitespace-only tier cell as the old capture did", () => {
  const row = parseFindingsRow("| F1 |   | `p:1` | nit |");
  assert.equal(row?.tierCell, "");
  assert.equal(row?.path, "p");
});

test("parseFindingsRow rejects headers, separators, and non-rows", () => {
  assert.equal(parseFindingsRow("| ID | Tier | File : Line | Summary |"), null);
  assert.equal(parseFindingsRow("|----|------|-------------|---------|"), null);
  assert.equal(parseFindingsRow("plain prose"), null);
  assert.equal(parseFindingsRow("| F1 | Follow-up | `p:1` |"), null);
});

test("parseAlsoFlaggedRow reads a runner-written row", () => {
  assert.deepEqual(parseAlsoFlaggedRow("| F1 | Blocking | `src/x.ts:10` | title |"), {
    id: "F1",
    tier: "Blocking",
    location: "src/x.ts:10",
    title: "title",
  });
});

test("parseAlsoFlaggedRow rejects a tier outside the canonical four", () => {
  assert.equal(parseAlsoFlaggedRow("| F1 | blocking | `src/x.ts:10` | title |"), null);
  assert.equal(parseAlsoFlaggedRow("| F1 | Maybe | `src/x.ts:10` | title |"), null);
});

test("parseAlsoFlaggedRow keeps an escaped pipe in the title", () => {
  const row = parseAlsoFlaggedRow("| F1 | Info | `p:1` | a \\| b |");
  assert.equal(row?.title, "a \\| b");
});

test("parsing a 1 MB row stays linear", { timeout: 30_000 }, () => {
  // Four cells, one of them a megabyte long. This is a guard against
  // future super-linear edits to the parser, not a revert tripwire:
  // the old regex measured 8 ms on this exact input (its `$`-anchored
  // tails fail fast, so it never backtracked here). No input was found
  // where the old regex is super-linear — see the PR reply for the
  // five measured shapes.
  const row = `| F1 | Follow-up | \`src/x.ts:10\` | ${"a".repeat(1_000_000)} |`;
  const start = process.hrtime.bigint();
  const parsed = parseFindingsRow(row);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(parsed?.path, "src/x.ts");
  assert.equal(parsed?.summary.length, 1_000_000);
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});
