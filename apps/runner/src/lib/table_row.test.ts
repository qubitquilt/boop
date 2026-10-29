import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAlsoFlaggedRow, parseFindingsRow } from "./table_row.ts";

// The table-row grammar moved from a regex with several lazy
// quantifiers into a hand-written cell split (SonarQube
// typescript:S8786). These tests pin the grammar's acceptance and
// refusal, plus linear-time parsing of a long row.

test("parseFindingsRow reads a canonical backticked row", () => {
  assert.deepEqual(parseFindingsRow("| F1 | 🟡 Follow-up | `src/x.ts:10` | nit on naming |"), {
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

test("parsing a 1 MB row stays linear", () => {
  // Six cells, one of them a megabyte long: the old `(.+?)` capture
  // rescanned from every pipe boundary it could not settle.
  const row = `| F1 | Follow-up | \`src/x.ts:10\` | ${"a".repeat(1_000_000)} |`;
  const start = process.hrtime.bigint();
  const parsed = parseFindingsRow(row);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(parsed?.path, "src/x.ts");
  assert.equal(parsed?.summary.length, 1_000_000);
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});
