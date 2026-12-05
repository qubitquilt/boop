// Tests for the summary ↔ canonical findings reconciliation
// pass. The reconciler must (a) leave a clean summary alone,
// (b) patch rows whose severity / path:line disagree with the
// canonical finding, (c) drop rows whose id is out of range.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  reconcileSummary,
  dropFindingsRows,
  computeCanonicalFolded,
  narratorTagToCanonicalId,
  appendAdjacentObservations,
  appendAlsoFlaggedSection,
  appendCoverageSection,
  inlineRenderedCanonicalIds,
  OVERFLOW_MAX_ROWS,
} from "./summary_reconcile.ts";
import type { ReconcileLedger } from "./summary_reconcile.ts";
import type { Finding } from "../types.ts";

const TABLE_HEADER = [
  "| ID   | Tier            | File : Line                                       | Summary |",
  "|------|-----------------|---------------------------------------------------|---------|",
];

function canonicalFindings(): Finding[] {
  return [
    {
      id: "B-1",
      expert: "readability",
      severity: "blocking",
      title: "0-sentinel bug",
      body: "...",
      path: "apps/receiver/internal/store/installations.go",
      line: 191,
    },
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "magic number",
      body: "...",
      path: "apps/receiver/internal/store/installations.go",
      line: 184,
    },
    {
      id: "F-2",
      expert: "design-pattern",
      severity: "follow-up",
      title: "no-row silent noop",
      body: "...",
      path: "apps/receiver/internal/store/rate_limit.go",
      line: 98,
    },
  ];
}

test("reconcileSummary: clean summary is unchanged", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | no-row silent noop |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.equal(out, summary);
  assert.equal(report.rowsSeen, 3);
  assert.equal(report.rowsPatched, 0);
  assert.equal(report.rowsDropped, 0);
});

test("reconcileSummary: patches path:line when narrator misroutes a row (boop-210)", () => {
  // The boop-210 incident: summary B1 referenced handler.go:1213
  // with a Blocking tag, but the canonical B-1 is at
  // installations.go:191. The reconciler must rewrite the row to
  // point at installations.go:191.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1213` | legacy mode disables cap |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | silent noop |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  // B1 row should now point at installations.go:191.
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/);
  // F1 + F2 untouched.
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:184` \|/);
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/rate_limit\.go:98` \|/);
  // handler.go:1213 row must be gone.
  assert.equal(out.includes("handler.go:1213"), false);
  assert.equal(report.rowsPatched, 1);
  assert.equal(report.rowsDropped, 0);
});

test("reconcileSummary: reads a row whose path cell carries an escaped pipe", () => {
  // The narrator escaped a literal pipe inside the path cell (`\|`).
  // The old regex ended the cell at the raw pipe and shifted every
  // later cell; the row grammar's split keeps the row whole, so the
  // reconciler sees one well-formed row and reconciles it like any
  // other misrouted one.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `apps/x/a\\|b.go:184` | magic number |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.equal(report.rowsSeen, 1);
  assert.equal(report.rowsDropped, 0);
  // The drifted path:line does not match canonical F-1, so the row is
  // patched to the canonical location — proof the row parsed.
  assert.equal(report.rowsPatched, 1);
  assert.match(out, /apps\/receiver\/internal\/store\/installations\.go:184/);
  assert.doesNotMatch(out, /a\\\|b\.go/);
});

test("reconcileSummary: swaps severity tag when narrator mis-tagged a tier", () => {
  // The narrator put a Blocking tag on what is actually a
  // Follow-up (canonical F-2 at rate_limit.go:98).
  // The reconciler should swap the tier emoji.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | real |",
    "| F2 | 🔴 Blocking | `apps/receiver/internal/store/rate_limit.go:98` | silent noop |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/);
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/rate_limit\.go:98` \|/);
  assert.equal(report.rowsPatched, 1);
});

test("reconcileSummary: drops out-of-range id rows", () => {
  // The narrator invented an F3 that doesn't exist in the
  // canonical findings. The reconciler must drop it.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | real |",
    "| F3 | 🟡 Follow-up | `apps/no/such/file.go:42` | phantom |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.match(out, /installations\.go:191/);
  assert.equal(out.includes("apps/no/such/file.go"), false);
  assert.equal(report.rowsDropped, 1);
  assert.equal(report.droppedSamples.length, 1);
  assert.equal(report.droppedSamples[0]?.narratorId, "F3");
});

test("reconcileSummary: drops unknown-prefix rows (narrator used X1)", () => {
  // The narrator invented X1, which is not a canonical prefix.
  // The reconciler must drop the row.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | real |",
    "| X1 | 🔴 Blocking | `apps/no/such/file.go:42` | phantom |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.match(out, /installations\.go:191/);
  assert.equal(out.includes("X1"), false);
  assert.equal(out.includes("apps/no/such/file.go"), false);
  assert.equal(report.rowsDropped, 1);
  assert.equal(report.droppedSamples[0]?.narratorId, "X1");
});

test("reconcileSummary: leaves summary alone when no canonical findings", () => {
  const summary = "## Findings\n\n| B1 | Blocking | whatever |";
  const { summary: out, report } = reconcileSummary(summary, []);
  assert.equal(out, summary);
  assert.equal(report.rowsPatched, 0);
});

test("reconcileSummary: leaves summary alone when no table present", () => {
  const summary = "## TL;DR\n\nNo findings table here.\n";
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.equal(out, summary);
  assert.equal(report.rowsSeen, 0);
});

test("reconcileSummary: handles table without separator row (some markdown flavors)", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER.slice(0, 1),
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | real |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.match(out, /installations\.go:191/);
  assert.equal(report.rowsSeen, 1);
});

test("reconcileSummary: stops at the next heading", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | real |",
    "",
    "## Non-Issues",
    "",
    "| F2 | 🟡 Follow-up | `apps/no/such/file.go:42` | phantom |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  // The F2 row under Non-Issues is NOT a findings-table row
  // and the reconciler must NOT touch it.
  assert.match(out, /Non-Issues/);
  assert.match(out, /apps\/no\/such\/file\.go:42/);
  assert.equal(report.rowsSeen, 1);
});

// --- boop-210-5: inline path:line preference ---------------------------

// The boop-210-5 incident: the reconciler was rewriting table
// rows to the expert's path:line, then postReview's placement
// check stripped the cell because no inline comment matched.
// The fix: when inlines are supplied, prefer the inline's
// path:line over the expert's. The author sees the inline on
// the diff; the table must mirror that.

test("reconcileSummary: prefers inline path:line over expert pin when both differ (boop-210-5)", () => {
  // The narrator emits backticked path:lines (it picked lines
  // different from the expert pin). The reconciler normally
  // would rewrite to the expert's pin — but with inlines
  // supplied, prefer the inline's path:line so postReview's
  // placement check passes.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1212` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/webhook/handler.go:506` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:105` | no-row silent noop |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/webhook/handler.go", line: 1229, body: "cap webhook-boundary" },
    { path: "apps/receiver/internal/webhook/handler.go", line: 508, body: "rate-limit ack" },
    { path: "apps/receiver/internal/store/rate_limit.go", line: 101, body: "missing-row noop" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  // The B1 cell should mirror the first inline, NOT the
  // expert's installations.go:191. This is what the author
  // sees on the diff and what postReview's placement check
  // will accept.
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/webhook\/handler\.go:1229` \|/);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/webhook\/handler\.go:508` \|/);
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/rate_limit\.go:101` \|/);
  // The expert pins and the narrator's picked lines must NOT
  // appear in the table.
  assert.equal(out.includes("installations.go:191"), false);
  assert.equal(out.includes("installations.go:184"), false);
  assert.equal(out.includes("rate_limit.go:98"), false);
  assert.equal(out.includes("handler.go:1212"), false);
  assert.equal(out.includes("handler.go:506"), false);
  assert.equal(out.includes("rate_limit.go:105"), false);
  // All 3 rows patched via inline preference; none were
  // patched without an inline (no rowsPatchedNoInline).
  assert.equal(report.rowsPatched, 3);
  assert.equal(report.rowsPatchedNoInline, 0);
  assert.equal(report.rowsPatchedNoInlineSamples.length, 0);
});

test("reconcileSummary: an unanchored inline (line 0) is ignored, never a path:0 anchor (BOOP-438)", () => {
  // The inline carried a snippet that could not be anchored, so the
  // narrate stage left its line at the sentinel 0. The reconciler must
  // NOT prefer it (that would emit `path:0`), must fall back to the
  // expert pin, and must count the row as patched-without-inline so the
  // placement check's strip is visible in the run log.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1212` | 0-sentinel bug |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/webhook/handler.go", line: 0, body: "unanchored" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.equal(out.includes(":0"), false);
  assert.equal(out.includes("handler.go"), false);
  assert.match(out, /installations\.go:191/);
  assert.equal(report.rowsPatchedNoInline, 1);
});

test("reconcileSummary: a line-0 inline never becomes a path:0 cell even when its id matches a row (BOOP-438)", () => {
  // Outcome pin: an unanchorable id-bearing inline must never become a
  // `path:0` cell — the row falls back to the expert pin and the run log
  // counts the patch as patched-without-inline. The line-0 comment never
  // reaches the by-id index (buildInlineIndex skips non-positive lines),
  // so lookupById's own line check is defense-in-depth behind it; this
  // fixture pins the outcome, not either guard alone.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1212` | 0-sentinel bug |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "apps/receiver/internal/webhook/handler.go",
      line: 0,
      body: "unanchored",
      narratorId: "B1",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.equal(out.includes(":0"), false);
  assert.match(out, /installations\.go:191/);
  assert.equal(report.rowsPatchedNoInline, 1);
});

test("reconcileSummary: a correct row is untouched by an unanchored id-less inline (BOOP-438)", () => {
  // End-to-end outcome pin: a row that already matches its expert pin
  // must not be rewritten to the unanchored comment's location. The
  // positional index also skips line 0 (defense in depth), but this
  // assertion holds either way — lookupById refuses to build the
  // `path:0` cell, so removing the positional skip keeps this green.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/webhook/handler.go", line: 0, body: "unanchored" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.equal(out.includes(":0"), false);
  assert.match(out, /installations\.go:191/);
  assert.equal(report.rowsPatched, 0);
});

test("reconcileSummary: line-0 inlines are never synthesized into rows (BOOP-438)", () => {
  // The step-6 backfill must skip line-0 inlines, or the table gets a
  // `path:0` row.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X9 | 🔴 Blocking | `src/x.ts:1` | invented |",
    "",
  ].join("\n");
  const inlines = [
    { path: "src/x.ts", line: 0, body: "unanchored", narratorId: "X9" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.equal(out.includes(":0"), false);
  assert.equal(report.rowsSynthesized, 0);
});

test("reconcileSummary: surfaces rowsPatchedNoInline when row has no matching inline (boop-210-5)", () => {
  // 3 canonical findings (1 blocking, 2 follow-ups) but the
  // narrator only emitted 2 inlines. The 3rd row (F-2) falls
  // back to the expert's path:line, which postReview will
  // strip because there's no matching inline. The reconciler
  // records this so the run log + dashboard can flag it.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1212` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/webhook/handler.go:506` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:105` | no-row silent noop |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 192, body: "x" },
    { path: "apps/receiver/internal/store/installations.go", line: 185, body: "y" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  // B1 + F1 use inline path:lines.
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:192` \|/);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:185` \|/);
  // F2 has no matching inline — falls back to expert pin.
  // postReview will strip this cell when posting.
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/rate_limit\.go:98` \|/);
  // 3 rows patched total, 1 of them without an inline.
  assert.equal(report.rowsPatched, 3);
  assert.equal(report.rowsPatchedNoInline, 1);
  assert.equal(report.rowsPatchedNoInlineSamples.length, 1);
  assert.equal(report.rowsPatchedNoInlineSamples[0]?.narratorId, "F2");
  assert.equal(
    report.rowsPatchedNoInlineSamples[0]?.expected,
    "apps/receiver/internal/store/rate_limit.go:98",
  );
});

test("reconcileSummary: falls back to expert pin when no inlines supplied (back-compat)", () => {
  // The existing boop-210 test covers this case. Confirm
  // the new optional arg doesn't break the old behaviour.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/webhook/handler.go:1213` | legacy mode disables cap |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | silent noop |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/);
  assert.equal(out.includes("handler.go:1213"), false);
  assert.equal(report.rowsPatched, 1);
  assert.equal(report.rowsPatchedNoInline, 1);
  assert.equal(report.rowsPatchedNoInlineSamples[0]?.narratorId, "B1");
});

test("reconcileSummary: matches by narratorId when narrator tags inlines (boop-210-5 contract)", () => {
  // The new SKILL.md contract: each inline carries a finding
  // id (`B1: path:line: body`). The reconciler maps by id
  // directly, no positional ambiguity. The boop-210-5 fix.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `` | magic number |",
    "| F2 | 🟡 Follow-up | `` | no-row silent noop |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/webhook/handler.go", line: 1229, body: "B1 inline", narratorId: "B1" },
    { path: "apps/receiver/internal/webhook/handler.go", line: 508, body: "F1 inline", narratorId: "F1" },
    { path: "apps/receiver/internal/store/rate_limit.go", line: 101, body: "F2 inline", narratorId: "F2" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/webhook\/handler\.go:1229` \|/);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/webhook\/handler\.go:508` \|/);
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/rate_limit\.go:101` \|/);
  assert.equal(report.rowsPatched, 3);
  assert.equal(report.rowsPatchedNoInline, 0);
});

test("reconcileSummary: mixed (some inlines tagged, some positional) works", () => {
  // Id-tagged inlines take precedence. Untagged inlines fall
  // back to positional matching in emit order. The two
  // strategies don't conflict for distinct rows.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `` | magic number |",
    "| F2 | 🟡 Follow-up | `` | no-row silent noop |",
    "",
  ].join("\n");
  const inlines = [
    // First inline is id-tagged (F2 even though it appears first
    // in emit order — id-based matching routes it to F2).
    { path: "apps/r2.go", line: 99, body: "x", narratorId: "F2" },
    // Untagged inlines walk in emit order: B1, F1.
    { path: "apps/r1.go", line: 1, body: "y" },
    { path: "apps/r1.go", line: 2, body: "z" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  // B1 + F1 came from positional fallback (untagged).
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/r1\.go:1` \|/);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/r1\.go:2` \|/);
  // F2 came from id-tagged.
  assert.match(out, /\| F2 \| 🟡 Follow-up \| `apps\/r2\.go:99` \|/);
  assert.equal(report.rowsPatched, 3);
  assert.equal(report.rowsPatchedNoInline, 0);
});

test("reconcileSummary: synthesizes rows from inlines when every narrator row was dropped", () => {
  // 2026-09-04 review-all, PR 23772 signature: the narrator's
  // only row (Q1 — an invented prefix) was dropped by the id
  // lookup, the table rendered empty, and the inline comment
  // posted anyway. The reconciler must backfill the table from
  // the inline so the posted summary does not carry an empty
  // Findings section.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| Q1 | ℹ️ Info | `lib/jobs/ingest.go:42` | queue depth unchecked |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "lib/jobs/ingest.go",
      line: 42,
      body: "Is the queue depth checked before the read?",
      // The narrator's invented prefix carried onto the inline
      // (the boop-210-5 tagging contract). Q is not a canonical
      // prefix, so the row keeps the Q1 id with the Info tier.
      narratorId: "Q1",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  // The row comes back: same id (unknown prefix → Info tier),
  // inline's own path:line, body flattened into the Summary cell.
  assert.match(
    out,
    /\| Q1 \| ℹ️ Info \| `lib\/jobs\/ingest\.go:42` \| Is the queue depth checked before the read\? \|/,
  );
  assert.equal(report.rowsDropped, 1);
  assert.equal(report.rowsSynthesized, 1);
});

test("reconcileSummary: synthesized row maps a tagged inline to its canonical tier", () => {
  // A narratorId-tagged inline resolves to the canonical
  // finding's tier, not Info. The narrator row is out of
  // range (B9), so the table kept nothing and the backfill
  // runs; the inline's B1 tag maps to the canonical first
  // blocking finding.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B9 | 🔴 Blocking | `` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 191, body: "zero sentinel", narratorId: "B1" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \| zero sentinel \|/,
  );
  assert.equal(report.rowsSynthesized, 1);
});

test("reconcileSummary: synthesizes a table under ## Findings when the narrator emitted none", () => {
  // 2026-09-04 review-all, PR 23964 signature: 8 inline comments
  // posted, zero table rows in the summary (no table at all).
  const summary = [
    "## TL;DR",
    "",
    "The PR swaps the cache key to a material hash.",
    "",
    "## Findings",
    "",
    "## Non-Issues (explicitly verified)",
    "",
    "- Verified the hash covers every slot.",
  ].join("\n");
  const inlines = [
    { path: "lib/cache/key.ts", line: 12, body: "hash input misses the locale field", narratorId: "F1" },
    { path: "lib/cache/key.ts", line: 30, body: "Q: is the old key still read anywhere?" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  // F1 resolves to the canonical first follow-up → Follow-up tier.
  assert.match(
    out,
    /\| F1 \| 🟡 Follow-up \| `lib\/cache\/key\.ts:12` \| hash input misses the locale field \|/,
  );
  // The untagged inline goes through buildInlineIndex's
  // position-based fallback (same contract the table-patching
  // path uses): emit order maps to canonical tier order, so it
  // lands on B1 → Blocking tier.
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `lib\/cache\/key\.ts:30` \| Q: is the old key still read anywhere\? \|/,
  );
  // The table sits between the heading and the next section.
  assert.match(out, /## Findings\n\n\| ID \| Tier \| File : Line \| Summary \|/);
  assert.match(out, /\|----\|------\|--------------\|---------\|\n\| F1 /);
  assert.equal(report.rowsSynthesized, 2);
  // The prose sections are untouched.
  assert.match(out, /## Non-Issues \(explicitly verified\)/);
});

test("reconcileSummary: does not synthesize when the table kept at least one row", () => {
  // 2026-09-04 review-all, PR 24003 signature: 4 rows seen,
  // 3 dropped, 1 kept, 4 inlines posted. The table survived
  // with a row, so the backfill must stay out of the way.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `lib/other.ts:9` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 184, body: "magic number", narratorId: "F1" },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:184` \|/);
  assert.doesNotMatch(out, /I1/);
  assert.equal(report.rowsSynthesized, 0);
});

test("reconcileSummary: synthesis caps long inline bodies in the Summary cell", () => {
  const summary = ["## Findings", "", ...TABLE_HEADER].join("\n");
  const longBody = "x".repeat(300);
  const inlines = [
    { path: "lib/a.ts", line: 1, body: longBody, narratorId: "F1" },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(out, /x{119}…/);
  assert.doesNotMatch(out, /x{120}/);
});

test("reconcileSummary: synthesis escapes pipes in inline bodies", () => {
  // A body containing an unescaped pipe would split the
  // synthesized row's cell structure. The runner escapes pipes
  // so the row stays a valid 4-cell GFM row.
  const summary = ["## Findings", "", ...TABLE_HEADER].join("\n");
  const inlines = [
    { path: "lib/a.ts", line: 1, body: "use `a | b` here", narratorId: "F1" },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  const rowLine = out.split("\n").find((l) => l.includes("lib/a.ts:1"));
  assert.ok(rowLine, "synthesized row present");
  // Exactly 4 unescaped pipes (the row's cell separators,
  // including the leading/trailing ones) — the body's pipe is
  // escaped to \|, so splitting on unescaped pipes yields
  // 4-cell structure.
  assert.equal(rowLine.replace(/\\\|/g, "").split("|").length, 6);
  assert.match(rowLine, /use `a \\\| b` here/);
});

test("reconcileSummary: separator-less empty table gets the separator synthesized", () => {
  // The walk anticipates a table header without a `|---|` row.
  // When every row of such a table drops, the synthesized rows
  // must arrive with the canonical separator — bare header +
  // data rows render as plain text, not a table.
  const summary = [
    "## Findings",
    "",
    "| ID   | Tier            | File : Line                                       | Summary |",
    "| Q1 | ℹ️ Info | `lib/jobs/ingest.go:42` | queue depth unchecked |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "lib/jobs/ingest.go",
      line: 42,
      body: "Is the queue depth checked before the read?",
      narratorId: "Q1",
    },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(
    out,
    /\| ID   \| Tier            \| File : Line +\| Summary \|\n\|----\|------\|--------------\|---------\|\n\| Q1 \| ℹ️ Info \|/,
  );
});

// --- folded-findings record (2026-09-16 retro, action item 4) -----------

// The retro: two experts (api-surface + cross-module-coupling)
// posted the same 1s-deadline finding for PR #233; the narrator's
// table showed one row and no artifact recorded the merge. The
// reconciler now reports every canonical finding the table does
// not represent, with the absorbing row when it is unambiguous.
test("reconcileSummary: records a folded finding with its absorbing row", () => {
  // Two follow-up findings on the same file; the narrator's
  // table only surfaces the first one.
  const findings: Finding[] = [
    {
      id: "coupling-1s-deadline",
      expert: "cross-module-coupling",
      severity: "follow-up",
      title: "1s deadline is an implicit cross-layer contract",
      body: "...",
      path: "apps/runner/src/lib/openrouter.test.ts",
      line: 91,
    },
    {
      id: "api-1s-deadline",
      expert: "api-surface",
      severity: "follow-up",
      title: "The fake's 1s abort deadline is a hardcoded contract",
      body: "...",
      path: "apps/runner/src/lib/openrouter.test.ts",
      line: 95,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `apps/runner/src/lib/openrouter.test.ts:91` | 1s deadline implicit contract |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, findings);
  assert.equal(report.canonicalFolded.length, 1);
  assert.deepEqual(report.canonicalFolded[0], {
    id: "api-1s-deadline",
    path: "apps/runner/src/lib/openrouter.test.ts",
    line: 95,
    foldedInto: "F1",
    method: "narrator-fold",
  });
});

test("reconcileSummary: folded finding with no unique sibling row gets a null anchor", () => {
  // Two kept rows share the dropped finding's path — the
  // mechanical record cannot say which one absorbed it, so
  // foldedInto stays null instead of guessing.
  const findings: Finding[] = canonicalFindings();
  // F-2 (rate_limit.go:98) is folded; the table keeps F1 only.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, findings);
  const folded = report.canonicalFolded.find((d) => d.id === "F-2");
  assert.ok(folded, "F-2 must be recorded as folded");
  assert.equal(folded.foldedInto, null);
  assert.equal(folded.method, "narrator-fold");
});

test("reconcileSummary: nothing folded when every canonical finding has a row", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | no-row silent noop |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, canonicalFindings());
  assert.deepEqual(report.canonicalFolded, []);
});

// --- fold accounting vs the synthesizer + reconciler drops (F1) ----------

test("reconcileSummary: synthesized rows keep their canonical findings out of the fold record", () => {
  // F1, step-6 path: the whole table dropped and rows were
  // re-synthesized from the inline comments. The B1/F1 rows DO
  // appear in the comment — recording those findings as
  // "narrator-fold" over-counts the ledger-vs-comment gap the
  // folded field exists to explain.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B9 | 🔴 Blocking | `` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 191, body: "zero sentinel", narratorId: "B1" },
    { path: "apps/receiver/internal/store/installations.go", line: 184, body: "magic number", narratorId: "F1" },
  ];
  const { report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.equal(report.rowsSynthesized, 2);
  // B-1 and F-1 have synthesized rows — not folded.
  assert.equal(
    report.canonicalFolded.some((d) => d.id === "B-1" || d.id === "F-1"),
    false,
  );
  // F-2 has no inline and no row — genuinely folded.
  const folded = report.canonicalFolded.find((d) => d.id === "F-2");
  assert.ok(folded, "F-2 must stay folded");
  assert.equal(folded.method, "narrator-fold");
});

test("reconcileSummary: an unrepresented finding whose anchor a dropped row claimed is a reconciler-drop", () => {
  // F1, dropped-row path: the narrator emitted a row for F-2's
  // exact location but with an unresolvable id; the walk dropped
  // it. The gap is real (no F-2 row in the comment) but the
  // cause is mechanical — method must say so, not blame the
  // narrator's prose choice.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| X7 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | no-row silent noop |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, canonicalFindings());
  const folded = report.canonicalFolded.find((d) => d.id === "F-2");
  assert.ok(folded, "F-2 must still be recorded as folded");
  assert.equal(folded.method, "reconciler-drop");
  // F-1 has no row and no dropped row claimed its anchor — the
  // narrator's prose fold, unchanged.
  const proseFolded = report.canonicalFolded.find((d) => d.id === "F-1");
  assert.ok(proseFolded, "F-1 must still be recorded as folded");
  assert.equal(proseFolded.method, "narrator-fold");
});

test("reconcileSummary: an unrepresented finding no dropped row claimed stays a narrator fold", () => {
  // The narrator never emitted a row at F-2's anchor — the
  // classic prose fold. Method stays narrator-fold.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, canonicalFindings());
  const folded = report.canonicalFolded.find((d) => d.id === "F-2");
  assert.ok(folded, "F-2 must be recorded as folded");
  assert.equal(folded.method, "narrator-fold");
});

// --- BOOP-438 review 3: dropFindingsRows ownership guards -----------------

test("dropFindingsRows: drops the row an unanchorable comment owns, by id", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "| F1 | 🟡 Follow-up | `b.ts:6` | two |",
    "",
  ].join("\n");
  const { summary: out, rowsDropped } = dropFindingsRows(
    summary,
    {
      unanchored: [{ path: "a.ts", line: 0, body: "lost", narratorId: "B1" }],
      anchored: [{ path: "b.ts", line: 6, body: "kept" }],
    },
  );
  assert.equal(rowsDropped, 1);
  assert.equal(/\|\s*B1\s*\|/.test(out), false);
  assert.match(out, /\|\s*F1\s*\|/);
});

test("dropFindingsRows: refuses a row an anchored inline claims by id", () => {
  // A duplicated narrator id: the same B1 on an anchored comment and an
  // unanchorable one. The row belongs to the anchored finding — the
  // reconciler pinned it to the anchored inline's path:line — so the id
  // drop must decline rather than delete a live row and re-fold it as
  // unanchorable.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "| F1 | 🟡 Follow-up | `b.ts:6` | two |",
    "",
  ].join("\n");
  const { summary: out, rowsDropped } = dropFindingsRows(
    summary,
    {
      unanchored: [{ path: "a.ts", line: 0, body: "lost", narratorId: "B1" }],
      anchored: [{ path: "a.ts", line: 5, body: "anchored", narratorId: "B1" }],
    },
  );
  assert.equal(rowsDropped, 0);
  assert.match(out, /\|\s*B1\s*\|/);
  assert.match(out, /\|\s*F1\s*\|/);
});

test("dropFindingsRows: an id-less comment is never a drop candidate", () => {
  // A shared path proves proximity, not ownership. Dropping by path can
  // delete a finding whose own inline never anchored, and nothing
  // guarantees that finding reaches the fold. The duplicate prose entry
  // the caller produces instead is recoverable.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "| F1 | 🟡 Follow-up | `b.ts:6` | two |",
    "",
  ].join("\n");
  const { summary: out, rowsDropped } = dropFindingsRows(
    summary,
    {
      unanchored: [{ path: "b.ts", line: 0, body: "lost" }],
      anchored: [{ path: "a.ts", line: 5, body: "kept" }],
    },
  );
  assert.equal(rowsDropped, 0);
  assert.match(out, /\|\s*B1\s*\|/);
  assert.match(out, /\|\s*F1\s*\|/);
});

test("dropFindingsRows: a lookalike row outside a Findings table is untouched", () => {
  // The scan is scoped to tables reconcileSummary walks (introduced by
  // ROW_HEADER_RE). A 4-cell row that matches ROW_RE in another section
  // is not a findings row, so an id match there deletes nothing.
  const summary = [
    "## Notes",
    "",
    "| Key | A | B | C |",
    "|-----|---|---|---|",
    "| B1 | x | y | z |",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "",
  ].join("\n");
  const { summary: out, rowsDropped } = dropFindingsRows(
    summary,
    {
      unanchored: [{ path: "a.ts", line: 0, body: "lost", narratorId: "B1" }],
      anchored: [],
    },
  );
  assert.equal(rowsDropped, 1);
  assert.match(out, /\| B1 \| x \| y \| z \|/);
  assert.equal(/\|\s*B1\s*\| 🔴 Blocking/.test(out), false);
});

// --- BOOP-438 review 5: non-row pipe-led lines inside a table -------------

test("dropFindingsRows: a pipe-led line that is not a findings row survives inside the table", () => {
  // The droppable set is built from table spans, so it contains every
  // pipe-led line in the row range, including lines ROW_RE does not
  // match. The `!rowMatch` guard is what keeps them; deleting it would
  // let a malformed line be dropped (or crash the match) during a drop.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "| F1 | 🟡 Follow-up |",
    "",
  ].join("\n");
  const { summary: out, rowsDropped } = dropFindingsRows(
    summary,
    {
      unanchored: [{ path: "a.ts", line: 0, body: "lost", narratorId: "B1" }],
      anchored: [],
    },
  );
  assert.equal(rowsDropped, 1);
  assert.equal(/\|\s*B1\s*\|/.test(out), false);
  assert.match(out, /\| F1 \| 🟡 Follow-up \|/);
});

test("reconcileSummary: a pipe-led line that is not a findings row is copied through inside the table", () => {
  // The walk counts every pipe-led line in a table as a row and copies
  // the ones ROW_RE does not match through unchanged. The drop pass
  // leans on the same shape: its droppable set is span-derived, so these
  // lines reach the drop filter and must survive it too.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "apps/receiver/internal/store/installations.go",
      line: 0,
      body: "unanchored",
      narratorId: "B1",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(out, /\| F1 \| 🟡 Follow-up \|/);
  assert.match(out, /installations\.go:191/);
  assert.equal(report.rowsSeen, 2);
});

// --- BOOP-346: ledger identity and the direct fold contract ---------------

test("reconcileSummary: two canonical findings that share an id are counted separately (BOOP-346)", () => {
  // A canonical id is minted by the expert model and nothing dedupes it,
  // so two findings can share one. The ledger keys representation on the
  // finding object, so the unkept twin still reaches the fold record
  // instead of being masked by its kept sibling.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "B-1", expert: "e", severity: "blocking", title: "two", body: "b", path: "b.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, findings);
  assert.equal(report.canonicalFolded.length, 1);
  assert.deepEqual(report.canonicalFolded[0], {
    id: "B-1",
    path: "b.ts",
    line: 9,
    foldedInto: null,
    method: "narrator-fold",
  });
});

test("computeCanonicalFolded: reconcilerDroppedIds attributes the gap to the reconciler (BOOP-346)", () => {
  // `reconcilerDroppedIds` is only written by the walk's defensive drop,
  // which indexBySeverity currently makes unreachable through the public
  // API. This direct ledger test pins its contract, so a future
  // relaxation of indexBySeverity cannot silently flip method attribution.
  const f: Finding = {
    id: "B-1",
    expert: "e",
    severity: "blocking",
    title: "t",
    body: "b",
    path: "a.ts",
    line: 5,
  };
  const ledger: ReconcileLedger = {
    keptRowList: [],
    keptCanonicalFindings: new Set(),
    droppedPathLines: new Set(),
    reconcilerDroppedIds: new Set(["B-1"]),
    adjacentFindings: new Set(),
  };
  assert.deepEqual(computeCanonicalFolded([f], ledger), [
    { id: "B-1", path: "a.ts", line: 5, foldedInto: null, method: "reconciler-drop" },
  ]);
});

test("computeCanonicalFolded: a kept finding object is not folded, a same-id twin is (BOOP-346)", () => {
  const kept: Finding = { id: "B-1", expert: "e", severity: "blocking", title: "k", body: "b", path: "a.ts", line: 5 };
  const twin: Finding = { id: "B-1", expert: "e", severity: "blocking", title: "t", body: "b", path: "b.ts", line: 9 };
  const ledger: ReconcileLedger = {
    keptRowList: [{ narratorId: "B1", path: "a.ts" }],
    keptCanonicalFindings: new Set([kept]),
    droppedPathLines: new Set(),
    reconcilerDroppedIds: new Set(),
    adjacentFindings: new Set(),
  };
  const folded = computeCanonicalFolded([kept, twin], ledger);
  assert.deepEqual(folded.map((e) => e.path), ["b.ts"]);
});

test("reconcileSummary: a same-id twin on the kept row's path records foldedInto (BOOP-346)", () => {
  // The 2026-09-16 retro shape: two experts post the same finding and the
  // narrator merges them into one row. The twin shares the kept row's
  // path, so the fold record names that row as the merge target.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "B-1", expert: "e", severity: "blocking", title: "two", body: "b", path: "a.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `a.ts:5` | one |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, findings);
  assert.equal(report.canonicalFolded.length, 1);
  assert.deepEqual(report.canonicalFolded[0], {
    id: "B-1",
    path: "a.ts",
    line: 9,
    foldedInto: "B1",
    method: "narrator-fold",
  });
});

test("reconcileSummary: a backfill-kept twin's same-id sibling still reaches the fold record (BOOP-346)", () => {
  // The reachable masking shape on the backfill path: the same canonical
  // id on two findings, one kept through a `narratorId`-tagged inline (the
  // synthesized row) while the narrator's own rows drop under an invented
  // prefix. Reverting the backfill identity write to id keying masks the
  // twin and empties the fold record; this pins that write.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "B-1", expert: "e", severity: "blocking", title: "two", body: "b", path: "b.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X1 | 🔴 Blocking | `a.ts:5` | invented |",
    "",
  ].join("\n");
  const inlines = [
    { path: "a.ts", line: 5, body: "anchor this", narratorId: "B1" },
  ];
  const { report } = reconcileSummary(summary, findings, inlines);
  assert.equal(report.rowsSynthesized, 1);
  assert.equal(report.canonicalFolded.length, 1);
  assert.deepEqual(report.canonicalFolded[0], {
    id: "B-1",
    path: "b.ts",
    line: 9,
    foldedInto: null,
    method: "narrator-fold",
  });
});

test("reconcileSummary: the positional fallback never overwrites a narrator tag (BOOP-346)", () => {
  // Mixed output: one tagged inline and one untagged. The fallback used to
  // map the untagged inline onto the tagged finding's label, moving that
  // row to the wrong anchor — the misattribution shape this reconciler
  // exists to prevent.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 191, body: "tagged B1", narratorId: "B1" },
    { path: "apps/receiver/internal/store/installations.go", line: 200, body: "untagged" },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  // B1 keeps its tag's anchor...
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/,
  );
  // ...and the untagged inline maps to the next UNCLAIMED finding (F1),
  // moving its row to the inline's anchor. The inline sits off F1's expert
  // pin on purpose: were the fallback reverted, F1 would keep `:184`, so
  // this assertion proves the map-to-next-unclaimed half.
  assert.match(
    out,
    /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:200` \|/,
  );
});

test("reconcileSummary: a lowercase narrator tag is normalized, not overwritten (BOOP-346)", () => {
  // The parser preserves the tag verbatim, so the legacy `b1:` form
  // arrives lowercase while lookupById reads the index uppercased. The
  // guard must compare in the same space, or the fallback overwrites the
  // tag and moves the blocking row to the untagged anchor.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 191, body: "tagged b1", narratorId: "b1" },
    { path: "apps/receiver/internal/store/installations.go", line: 200, body: "untagged" },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/,
  );
  assert.match(
    out,
    /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:200` \|/,
  );
});

test("reconcileSummary: an identical comment's tagged twin wins in either emission order (BOOP-346)", () => {
  // The narrator emitted the same comment twice, once tagged and once not.
  // It renders once, and the tagged twin — the narrator's explicit label —
  // survives regardless of which came first.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "F-1", expert: "e", severity: "follow-up", title: "two", body: "b", path: "b.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X1 | 🔴 Blocking | `a.ts:5` | invented |",
    "",
  ].join("\n");
  const tagged = { path: "a.ts", line: 5, body: "same body", narratorId: "B1" };
  const untagged = { path: "a.ts", line: 5, body: "same body" };
  for (const inlines of [
    [tagged, untagged],
    [untagged, tagged],
  ]) {
    const { summary: out, report } = reconcileSummary(summary, findings, inlines);
    assert.equal(report.rowsSynthesized, 1, "one row for the identical comment");
    assert.match(out, /\| B1 \|/, "the tagged twin's label survives");
    assert.equal(/\|\s*F1\s*\|/.test(out), false);
    // The blocking finding keeps its row, so it is not recorded as folded.
    assert.deepEqual(report.canonicalFolded.map((e) => e.id), ["F-1"]);
  }
});

test("reconcileSummary: a canonical-shaped tag like `B-1` folds into the lookup key space (BOOP-346)", () => {
  // The parser preserves the JSON `id` verbatim, so the canonical
  // `Finding.id` shape reaches the tag. It resolves through the same
  // `<letters><digits>` key lookupById reads instead of being stored under
  // a key nothing looks up.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "",
  ].join("\n");
  const inlines = [
    { path: "apps/receiver/internal/store/installations.go", line: 191, body: "tagged B-1", narratorId: "B-1" },
    { path: "apps/receiver/internal/store/installations.go", line: 200, body: "untagged" },
  ];
  const { summary: out } = reconcileSummary(summary, canonicalFindings(), inlines);
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/,
  );
  assert.match(
    out,
    /\| F1 \| 🟡 Follow-up \| `apps\/receiver\/internal\/store\/installations\.go:200` \|/,
  );
});

test("reconcileSummary: a `B-1` tag folds in the synthesis backfill too (BOOP-346)", () => {
  // The backfill re-parses the inline's own tag, so it must use the same
  // normalization as the walk. Otherwise a zero-kept table renders the
  // pre-fix Info row and folds the blocking finding.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "F-1", expert: "e", severity: "follow-up", title: "two", body: "b", path: "b.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X1 | 🔴 Blocking | `a.ts:5` | invented |",
    "",
  ].join("\n");
  const inlines = [{ path: "a.ts", line: 5, body: "anchored", narratorId: "B-1" }];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines);
  assert.equal(report.rowsSynthesized, 1);
  assert.match(out, /\| B1 \| 🔴 Blocking \|/);
  assert.equal(/ℹ️ Info/.test(out), false);
  // The blocking finding keeps its row, so it is not recorded as folded.
  assert.deepEqual(report.canonicalFolded.map((e) => e.id), ["F-1"]);
});

test("reconcileSummary: an unresolvable or malformed tagged twin does not suppress the correct untagged one (BOOP-346)", () => {
  // The identical comment is emitted once tagged and once untagged. The
  // tag resolves to nothing (`B9` is out of range; `B-1a` fits no shape),
  // so the untagged twin's positional mapping is the only correct one —
  // it must win in either order rather than degrade the blocking finding.
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "one", body: "b", path: "a.ts", line: 5 },
    { id: "F-1", expert: "e", severity: "follow-up", title: "two", body: "b", path: "b.ts", line: 9 },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X1 | 🔴 Blocking | `a.ts:5` | invented |",
    "",
  ].join("\n");
  const untagged = { path: "a.ts", line: 5, body: "same body" };
  for (const tag of ["B9", "B-1a"]) {
    const tagged = { path: "a.ts", line: 5, body: "same body", narratorId: tag };
    for (const inlines of [
      [tagged, untagged],
      [untagged, tagged],
    ]) {
      const { summary: out, report } = reconcileSummary(summary, findings, inlines);
      assert.equal(report.rowsSynthesized, 1, `one row for tag ${tag}`);
      assert.match(out, /\| B1 \| 🔴 Blocking \|/, `untagged twin wins for tag ${tag}`);
      assert.equal(/ℹ️ Info/.test(out), false, `no Info row for tag ${tag}`);
      // The blocking finding keeps its row, so it is not recorded as folded.
      assert.deepEqual(report.canonicalFolded.map((e) => e.id), ["F-1"], `fold ledger for tag ${tag}`);
    }
  }
});

// --- BOOP-361: the Adjacent observations section --------------------------
//
// The scope's changedFiles set is the bucket's definition (BOOP-358): a
// finding whose path sits outside it is not this PR's code and cannot
// carry a PR tier (ADR-RETRO-C-03). The reconciler moves such a row out
// of the Findings table and renders it under "Adjacent observations" —
// no tier cell, no tier-prefixed id — a section that appears only when
// something lands in it.

// The scope fixture: one finding inside the changed-file set, one
// outside it. The out-of-scope one is the retro's F1/F2 shape — a real
// observation about a file this PR does not touch.
function scopedFindings(): Finding[] {
  return [
    {
      id: "B-1",
      expert: "readability",
      severity: "blocking",
      title: "0-sentinel bug",
      body: "The 0-sentinel read breaks the first page.",
      path: "apps/receiver/internal/store/installations.go",
      line: 191,
    },
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "magic number",
      body: "The retry deadline is hardcoded at 1s.",
      path: "docs/elsewhere.md",
      line: 7,
    },
  ];
}

test("reconcileSummary: an out-of-scope row renders under Adjacent observations, never as a tier (BOOP-361)", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, scopedFindings(), undefined, [
    "apps/receiver/internal/store/installations.go",
  ]);
  // The in-scope finding tiers as today.
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \|/);
  // The out-of-scope row left the table: no tier cell, no tier-prefixed id.
  assert.doesNotMatch(out, /\|\s*F1\s*\|/);
  assert.doesNotMatch(out, /🟡/);
  assert.doesNotMatch(out, /Follow-up/);
  // It renders under the section, with the canonical pin and body.
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /- `docs\/elsewhere\.md` — The retry deadline is hardcoded at 1s\./);
  assert.equal(report.rowsAdjacent, 1);
  assert.deepEqual(report.adjacentRows, [{ narratorId: "F1", path: "docs/elsewhere.md" }]);
  // The section sits beside the Findings table, after the in-scope rows.
  const findingsAt = out.indexOf("## Findings");
  const rowAt = out.indexOf("installations.go:191");
  const adjacentAt = out.indexOf("## Adjacent observations");
  assert.ok(findingsAt < rowAt && rowAt < adjacentAt, "Adjacent observations follows the Findings table");
});

test("reconcileSummary: the Adjacent observations section renders only when something moved (BOOP-361)", () => {
  // Exit criterion 3: the section appears only when there is something
  // to put in it.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, scopedFindings(), undefined, [
    "apps/receiver/internal/store/installations.go",
    "docs/elsewhere.md",
  ]);
  assert.match(out, /\| B1 \| 🔴 Blocking \|/);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.equal(report.rowsAdjacent, 0);
  assert.deepEqual(report.adjacentRows, []);
});

test("reconcileSummary: no changedFiles set keeps today's tiering (BOOP-361)", () => {
  // The scope is the bucket's definition. Without one — a scope the run
  // could not establish — nothing is demoted: a set nobody established
  // must not strip tiers.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, scopedFindings());
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `docs\/elsewhere\.md:7` \|/);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.equal(report.rowsAdjacent, 0);
});

test("reconcileSummary: an empty changedFiles set keeps today's tiering (BOOP-361)", () => {
  // An empty set names no files, so it says nothing about membership —
  // the same rule the validator's mechanical pass applies.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, scopedFindings(), undefined, []);
  assert.match(out, /\| F1 \| 🟡 Follow-up \|/);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.equal(report.rowsAdjacent, 0);
});

test("reconcileSummary: a moved adjacent finding is not recorded as folded (BOOP-361)", () => {
  // The finding renders under the Adjacent observations section, so the
  // dedupe record must not misreport the move as a narrator merge. The
  // in-scope row keeps the table honest, so nothing else is folded.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, scopedFindings(), undefined, [
    "apps/receiver/internal/store/installations.go",
  ]);
  assert.equal(report.rowsAdjacent, 1);
  assert.deepEqual(report.canonicalFolded, []);
});

test("reconcileSummary: an adjacent move still lets the inline comments backfill an emptied table (BOOP-361)", () => {
  // One row moves adjacent, one row is a phantom the walk drops. The
  // table kept nothing, so the backfill must still run — the adjacent
  // move is not a kept row and must not suppress the synthesis. The
  // in-scope finding reaches the table only through its inline comment.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "| X1 | ℹ️ Info | `lib/nowhere.ts:1` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "apps/receiver/internal/store/installations.go",
      line: 191,
      body: "zero sentinel",
      narratorId: "B1",
    },
  ];
  const { summary: out, report } = reconcileSummary(
    summary,
    scopedFindings(),
    inlines,
    ["apps/receiver/internal/store/installations.go"],
  );
  assert.match(out, /\| B1 \| 🔴 Blocking \| `apps\/receiver\/internal\/store\/installations\.go:191` \| zero sentinel \|/);
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /- `docs\/elsewhere\.md` — The retry deadline is hardcoded at 1s\./);
  assert.equal(report.rowsSynthesized, 1);
  assert.equal(report.rowsAdjacent, 1);
  // Ordering, not presence (BOOP-361 review, F1): the synthesized row
  // sits inside the rebuilt table and the adjacent section follows the
  // table — the coupled splice-offset invariant the pieces-in-isolation
  // assertions above cannot pin. A section spliced inside the table, or
  // synthesized rows landing after it, would invert these indexes.
  const headerAt = out.indexOf(TABLE_HEADER[0]);
  const synthAt = out.indexOf(
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | zero sentinel |",
  );
  const adjacentAt = out.indexOf("## Adjacent observations");
  const bulletAt = out.indexOf(
    "- `docs/elsewhere.md` — The retry deadline is hardcoded at 1s.",
  );
  assert.ok(headerAt > -1, "table header present");
  assert.ok(headerAt < synthAt, "the synthesized row sits inside the rebuilt table");
  assert.ok(synthAt < adjacentAt, "the adjacent section follows the rebuilt table");
  assert.ok(adjacentAt < bulletAt, "the bullet follows the section heading");
});

test("reconcileSummary: a synthesized comment mapping to an out-of-scope finding becomes an adjacent bullet (BOOP-361)", () => {
  // The table kept nothing, and a legacy inline maps to the canonical
  // out-of-scope finding. The synthesis route must not mint a tiered
  // row for it. B-1 has no row and no inline, so the fold record
  // honestly names it as the narrator's own merge — the assertion pins
  // that the moved finding is the one thing absent from the record.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| Q1 | ℹ️ Info | `lib/nowhere.ts:1` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    { path: "docs/elsewhere.md", line: 7, body: "The retry deadline is hardcoded at 1s.", narratorId: "F1" },
  ];
  const { summary: out, report } = reconcileSummary(summary, scopedFindings(), inlines, [
    "apps/receiver/internal/store/installations.go",
  ]);
  assert.doesNotMatch(out, /\|\s*F1\s*\|/);
  assert.doesNotMatch(out, /🟡/);
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /- `docs\/elsewhere\.md` — The retry deadline is hardcoded at 1s\./);
  assert.equal(report.rowsAdjacent, 1);
  assert.deepEqual(
    report.canonicalFolded.map((e) => e.id),
    ["B-1"],
  );
});

test("reconcileSummary: the adjacent section merges into the section the narrator already wrote (BOOP-361)", () => {
  // The prompt asks the narrator to write out-of-scope findings under
  // the section itself. A stray tiered row for another out-of-scope
  // finding must join that section, not mint a second heading.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | magic number |",
    "",
    "## Adjacent observations",
    "",
    "- `docs/other.md` — the checklist the narrator wrote itself.",
    "",
    "## What this PR does well",
    "",
    "- The store layer reads clearly.",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, scopedFindings(), undefined, [
    "apps/receiver/internal/store/installations.go",
  ]);
  assert.equal(out.split("## Adjacent observations").length - 1, 1, "one heading");
  assert.match(out, /- `docs\/other\.md` — the checklist the narrator wrote itself\./);
  assert.match(out, /- `docs\/elsewhere\.md` — The retry deadline is hardcoded at 1s\./);
  // The narrator's own bullets keep their order ahead of the moved row.
  const narratorAt = out.indexOf("docs/other.md");
  const movedAt = out.indexOf("docs/elsewhere.md");
  const wellAt = out.indexOf("## What this PR does well");
  assert.ok(narratorAt >= 0 && narratorAt < movedAt && movedAt < wellAt, "merged inside the section");
  assert.equal(report.rowsAdjacent, 1);
});

// --- BOOP-360 / ADR-RETRO-C-04: verified non-issues ------------------------

// The k6 observation from #25551: an expert verified something and the
// only artifact of that work was a kill-filter rejection. The reconciler
// owns the Non-Issues section the way it owns Adjacent observations: the
// finding never enters the severity index (no narrator id, no table row,
// no fold record), and the section is where the author reads it.

function nonIssueFindings(): Finding[] {
  return [
    {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop, so nothing is filed here.",
      kind: "non-issue",
    },
  ];
}

test("reconcileSummary: a verified non-issue renders under Non-Issues, never as a tier (BOOP-360)", () => {
  // The narrator's I1 row was its numbering for the non-issue. The
  // index excludes non-issues, so the row cannot resolve onto a real
  // finding and the content renders in the section instead.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| I1 | ℹ️ Info | `apps/receiver/internal/store/installations.go:191` | load output byte-identical |",
    "",
  ].join("\n");
  const findings = [...canonicalFindings(), ...nonIssueFindings()];
  const { summary: out, report } = reconcileSummary(summary, findings);
  // The tiered table keeps only real findings; the non-issue row is
  // gone and no info tier is minted for the non-issue.
  assert.match(out, /\| B1 \| 🔴 Blocking \|/);
  assert.doesNotMatch(out, /load output byte-identical/);
  assert.doesNotMatch(out, /ℹ️ Info/);
  // The row the walk dropped is visible in the report — the observation
  // survives in the section, not as a silently-kept table row.
  assert.equal(report.rowsDropped, 1);
  // The section carries the verification statement, tier-free.
  assert.match(out, /## Non-Issues \(explicitly verified\)/);
  assert.match(
    out,
    /- The k6 run finished byte-identical to develop, so nothing is filed here\./,
  );
  assert.equal(report.nonIssuesRendered, 1);
  // Reading order: the section follows the Findings table.
  const findingsAt = out.indexOf("## Findings");
  const nonIssuesAt = out.indexOf("## Non-Issues");
  assert.ok(findingsAt < nonIssuesAt, "Non-Issues follows the Findings table");
});

test("reconcileSummary: a non-issue with a verified file carries the path as its anchor (BOOP-360)", () => {
  const findings: Finding[] = [
    {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop.",
      path: "scripts/k6.smoke.ts",
      kind: "non-issue",
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
  ].join("\n");
  const { summary: out } = reconcileSummary(summary, [
    ...canonicalFindings(),
    ...findings,
  ]);
  // The bullet carries the file the check verified — the anchor the
  // kill filter's no-anchor exemption rides on — and no line: the
  // anchor is a file, not a diff line.
  assert.match(
    out,
    /- `scripts\/k6\.smoke\.ts` — The k6 run finished byte-identical to develop\./,
  );
});

test("reconcileSummary: an anchored non-issue stays out of the tier index and the fold record (BOOP-360)", () => {
  // The kind exclusion in indexBySeverity is doing real work here: a
  // non-issue that carries a FULL path:line anchor would otherwise be
  // a perfectly ordinary info finding — numbered, tabbed, and fold-
  // tracked. The kind flag must outrank the anchor: it stays out of
  // the index (no narrator id can resolve to it) and out of the fold
  // record, and renders only under Non-Issues.
  const findings: Finding[] = [
    {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop.",
      path: "scripts/k6.smoke.ts",
      line: 10,
      kind: "non-issue",
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| I1 | ℹ️ Info | `scripts/k6.smoke.ts:10` | load output byte-identical |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, [
    // Only B-1: every tiered finding in the list has its table row, so
    // the fold record's emptiness is meaningful — the only unrepresented
    // finding is the non-issue, and it must not appear there.
    ...canonicalFindings().slice(0, 1),
    ...findings,
  ]);
  // The anchored non-issue never becomes a table row: the narrator's
  // I1 row is a phantom (the index holds no info findings) and drops.
  assert.doesNotMatch(out, /\|\s*I1\s*\|/);
  assert.doesNotMatch(out, /ℹ️ Info/);
  assert.match(out, /## Non-Issues \(explicitly verified\)/);
  assert.match(
    out,
    /- `scripts\/k6\.smoke\.ts` — The k6 run finished byte-identical to develop\./,
  );
  assert.equal(report.rowsDropped, 1);
  assert.equal(report.nonIssuesRendered, 1);
  assert.deepEqual(report.canonicalFolded, []);
});

test("reconcileSummary: non-issues merge into the narrator's own Non-Issues section (BOOP-360)", () => {
  // The prompt-compliant narrator writes Non-Issues prose. The
  // reconciler merges into it rather than emitting a second heading —
  // the same contract the Adjacent observations section keeps. The
  // narrator's prose and the structured bullet can describe the same
  // verification in different words; the reconciler does not rewrite
  // narrator prose (module header), so both stay.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
    "## Non-Issues (explicitly verified)",
    "",
    "- Verified the guard terminates for any input.",
    "",
    "## What this PR does well",
    "",
    "The guard reads clearly.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, [
    ...canonicalFindings(),
    ...nonIssueFindings(),
  ]);
  assert.equal(out.split("## Non-Issues").length - 1, 1, "one heading");
  assert.match(out, /- Verified the guard terminates for any input\./);
  assert.match(
    out,
    /- The k6 run finished byte-identical to develop, so nothing is filed here\./,
  );
  // The structured bullet lands inside the narrator's section.
  const nonIssuesAt = out.indexOf("## Non-Issues");
  const wellAt = out.indexOf("## What this PR does well");
  const bulletAt = out.indexOf("byte-identical");
  assert.ok(nonIssuesAt < bulletAt && bulletAt < wellAt, "merged inside the section");
  assert.equal(report.nonIssuesRendered, 1);
});

test("reconcileSummary: a non-issue-only run still renders the section (BOOP-360)", () => {
  // No tiered findings at all — the severity index holds nothing. This
  // is exactly the run shape whose verified non-issues must not vanish:
  // the early return renders the section anyway.
  const summary = [
    "## TL;DR",
    "",
    "The review verified the load path and found nothing to flag.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, nonIssueFindings());
  assert.match(out, /## Non-Issues \(explicitly verified\)/);
  assert.match(
    out,
    /- The k6 run finished byte-identical to develop, so nothing is filed here\./,
  );
  // A created section carries the one-line explainer.
  assert.match(out, /These checks were run during this review and passed\./);
  assert.equal(report.nonIssuesRendered, 1);
  assert.deepEqual(report.canonicalFolded, []);
});

test("reconcileSummary: a verified non-issue is never recorded as folded (BOOP-360)", () => {
  // The non-issue IS rendered — under Non-Issues — so a fold entry
  // would misreport a verified observation as a narrator merge. Every
  // tiered finding has its row, so the fold record's emptiness is
  // meaningful: the only unrepresented finding is the non-issue, and
  // it must not appear there.
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "| F1 | 🟡 Follow-up | `apps/receiver/internal/store/installations.go:184` | magic number |",
    "| F2 | 🟡 Follow-up | `apps/receiver/internal/store/rate_limit.go:98` | no-row silent noop |",
    "",
  ].join("\n");
  const { report } = reconcileSummary(summary, [
    ...canonicalFindings(),
    ...nonIssueFindings(),
  ]);
  assert.equal(report.nonIssuesRendered, 1);
  assert.deepEqual(report.canonicalFolded, []);
});

test("reconcileSummary: no non-issues means no section (BOOP-360)", () => {
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, canonicalFindings());
  assert.doesNotMatch(out, /Non-Issues/);
  assert.equal(report.nonIssuesRendered, 0);
});

test("reconcileSummary: a real info finding resolves on its own id beside a non-issue (BOOP-360)", () => {
  // The narrate stage never shows non-issues to the narrator (the
  // positional id contract), so a narrator row resolves against the
  // tiered findings only. This pins the reconciler side: the real info
  // finding keeps its row and anchor while the non-issue renders in
  // the section.
  const realInfo: Finding = {
    id: "I-1",
    expert: "readability",
    severity: "info",
    title: "comment typo",
    body: "The comment spells the flag name wrong.",
    path: "apps/receiver/internal/store/rate_limit.go",
    line: 99,
  };
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| I1 | ℹ️ Info | `apps/receiver/internal/store/rate_limit.go:99` | comment typo |",
    "",
  ].join("\n");
  const { summary: out } = reconcileSummary(summary, [
    realInfo,
    ...nonIssueFindings(),
  ]);
  assert.match(
    out,
    /\|\s*I1\s*\| ℹ️ Info \| `apps\/receiver\/internal\/store\/rate_limit\.go:99` \|/,
  );
  assert.match(out, /## Non-Issues \(explicitly verified\)/);
});

test("reconcileSummary: a finding whose inline anchors on a changed line keeps its tier (BOOP-361 review F2)", () => {
  // Rename/relocation: the canonical pin names a path outside the set,
  // but the postable inline's resolved path — the anchoring layer's
  // rename-followed, relocation-aware membership — sits on a changed
  // line. The row keeps its tier at the inline's anchor: demoting it
  // would post an inline on a changed line beside a bullet calling the
  // file unchanged. The inline carries its snippet, mirroring the real
  // narrate flow: a snippet-carrying postable inline is one the
  // anchoring layer judged.
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "renamed",
      body: "The guard disappears on the renamed path.",
      path: "docs/old-name.md",
      line: 7,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `docs/old-name.md:7` | renamed |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "docs/new-name.md",
      line: 5,
      body: "renamed",
      narratorId: "F1",
      existingCode: "const guard = true;",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines, [
    "docs/new-name.md",
  ]);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `docs\/new-name\.md:5` \| renamed \|/);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.equal(report.rowsAdjacent, 0);
  assert.deepEqual(report.adjacentRows, []);
});

test("reconcileSummary: the synthesis route reads the same anchor-based membership (BOOP-361 review round 2, F1)", () => {
  // The twin of the walk-branch rename test: the table keeps nothing,
  // so the backfill runs, and the snippet-carrying inline the anchoring
  // layer resolved onto the renamed file's new path must keep its tier
  // there. A canonical-path check would demote it through this route
  // and post the old-path bullet beside the inline.
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "renamed",
      body: "The guard disappears on the renamed path.",
      path: "docs/old-name.md",
      line: 7,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| X1 | ℹ️ Info | `lib/nowhere.ts:1` | narrator invented this |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "docs/new-name.md",
      line: 5,
      body: "renamed",
      narratorId: "F1",
      existingCode: "const guard = true;",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines, [
    "docs/new-name.md",
  ]);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `docs\/new-name\.md:5` \| renamed \|/);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.doesNotMatch(out, /old-name\.md/);
  assert.equal(report.rowsAdjacent, 0);
  assert.equal(report.rowsSynthesized, 1);
});

test("reconcileSummary: a matching legacy inline does not exempt a row from demotion (BOOP-361 review round 2, O1)", () => {
  // The third quadrant of the membership predicate: an inline whose
  // path sits outside the changed set. This one carries no snippet, so
  // the anchoring layer never judged it — the canonical pin stays the
  // membership signal and the row demotes. A regression that exempts
  // rows with a matching inline from the demotion would keep this test
  // from pinning the predicate's out-of-scope answer.
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "renamed",
      body: "The guard disappears on the renamed path.",
      path: "docs/elsewhere.md",
      line: 7,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | renamed |",
    "",
  ].join("\n");
  const inlines = [
    { path: "docs/elsewhere.md", line: 7, body: "renamed", narratorId: "F1" },
  ];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines, [
    "apps/receiver/internal/store/installations.go",
  ]);
  assert.doesNotMatch(out, /\|\s*F1\s*\|/);
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /- `docs\/elsewhere\.md` — The guard disappears on the renamed path\./);
  // Single render (the twin fixture exposed the walk-demotion +
  // backfill re-render): the legacy inline's own body does not join the
  // canonical body in the section.
  assert.doesNotMatch(out, /— renamed/);
  assert.equal(report.rowsAdjacent, 1);
});

test("reconcileSummary: a whitespace-only snippet is not anchoring evidence (BOOP-361 review round 3, F1)", () => {
  // The resolver trims the snippet and treats a whitespace-only one as
  // absent: the inline was never judged, so the canonical pin stays the
  // membership signal in both directions.
  //
  // Out-of-scope finding + a whitespace-snippet inline whose path sits
  // inside the set: the inline's unvalidated path must not rescue the
  // finding — it demotes on the canonical pin. The untrimmed gate would
  // have kept the tier beside an inline the resolver never judged.
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "elsewhere",
      body: "The guard disappears on that path.",
      path: "docs/elsewhere.md",
      line: 7,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `docs/elsewhere.md:7` | elsewhere |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "docs/new-name.md",
      line: 5,
      body: "elsewhere",
      narratorId: "F1",
      existingCode: "   ",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines, [
    "docs/new-name.md",
  ]);
  assert.doesNotMatch(out, /\|\s*F1\s*\|/);
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /- `docs\/elsewhere\.md` — The guard disappears on that path\./);
  assert.equal(report.rowsAdjacent, 1);
});

test("reconcileSummary: a whitespace-only snippet does not demote an in-scope finding (BOOP-361 review round 3, F1)", () => {
  // The mirror quadrant: an in-scope finding whose whitespace-snippet
  // inline points outside the set. The inline's unvalidated path must
  // not demote the finding; the canonical pin keeps it in scope, and
  // the row still mirrors the inline's location for display (the
  // inline-preference rule is about the anchor, not the membership).
  const findings: Finding[] = [
    {
      id: "B-1",
      expert: "readability",
      severity: "blocking",
      title: "0-sentinel bug",
      body: "The 0-sentinel read breaks the first page.",
      path: "apps/receiver/internal/store/installations.go",
      line: 191,
    },
  ];
  const summary = [
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `apps/receiver/internal/store/installations.go:191` | 0-sentinel bug |",
    "",
  ].join("\n");
  const inlines = [
    {
      path: "docs/elsewhere.md",
      line: 3,
      body: "0-sentinel bug",
      narratorId: "B1",
      existingCode: "\t",
    },
  ];
  const { summary: out, report } = reconcileSummary(summary, findings, inlines, [
    "apps/receiver/internal/store/installations.go",
  ]);
  assert.doesNotMatch(out, /Adjacent observations/);
  assert.equal(report.rowsAdjacent, 0);
  assert.deepEqual(report.adjacentRows, []);
  // The row keeps its tier and mirrors the inline's anchor for display.
  assert.match(out, /\| B1 \| 🔴 Blocking \| `docs\/elsewhere\.md:3` \| 0-sentinel bug \|/);
});

test("appendAdjacentObservations inserts before the first prose heading when no Findings table exists (BOOP-361 review round 2, F3)", () => {
  // The table-less fallback: the route's create path lands the section
  // between the TL;DR and the prose sections — the reading order the
  // table-derived path enforces — instead of below the praise sections.
  const summary = [
    "## TL;DR",
    "",
    "The PR swaps the cache key to a material hash.",
    "",
    "## Non-Issues (explicitly verified)",
    "",
    "- Verified the hash covers every slot.",
    "",
    "## What this PR does well",
    "",
    "- The change is focused.",
  ].join("\n");
  const out = appendAdjacentObservations(summary, [
    { path: "docs/elsewhere.md", body: "The retry deadline is hardcoded at 1s." },
  ]);
  const tldrAt = out.indexOf("## TL;DR");
  const adjacentAt = out.indexOf("## Adjacent observations");
  const nonIssuesAt = out.indexOf("## Non-Issues");
  const wellAt = out.indexOf("## What this PR does well");
  assert.ok(
    tldrAt > -1 && tldrAt < adjacentAt && adjacentAt < nonIssuesAt && nonIssuesAt < wellAt,
    "the section lands between the TL;DR and the prose sections",
  );
  assert.match(out, /- `docs\/elsewhere\.md` — The retry deadline is hardcoded at 1s\./);
});

test("narratorTagToCanonicalId resolves through the walk's own index (BOOP-361 review F4)", () => {
  // The route's record filter resolves a routed comment's tag through
  // the same severity index the walk reads, so the entry it drops is
  // the finding the routed bullet renders — not a path guess.
  const findings = scopedFindings();
  assert.equal(narratorTagToCanonicalId("B1", findings), "B-1");
  assert.equal(narratorTagToCanonicalId("b-1", findings), "B-1");
  assert.equal(narratorTagToCanonicalId("F1", findings), "F-1");
  // Out of range and unknown prefixes name no finding.
  assert.equal(narratorTagToCanonicalId("F9", findings), null);
  assert.equal(narratorTagToCanonicalId("Q1", findings), null);
  assert.equal(narratorTagToCanonicalId(undefined, findings), null);
});


// --- the Also flagged (not inlined) section (BOOP-82) ---------------------

const overflowEntry = (over: Partial<{ id: string; severity: string; path: string; line: number; title: string }> = {}) => ({
  id: "api-1s-deadline",
  severity: "follow-up",
  path: "apps/runner/src/lib/openrouter.test.ts",
  line: 95,
  title: "The fake's 1s abort deadline is a hardcoded contract",
  ...over,
});

const sectionSummary = (extra: string[] = []): string =>
  [
    "## TL;DR",
    "",
    "Solid change with one deadline risk.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| F1 | 🟡 Follow-up | `apps/runner/src/lib/openrouter.test.ts:91` | 1s deadline implicit contract |",
    "",
    "## Inline comments",
    "",
    "F1 is the one to fix first.",
    "",
    ...extra,
    "## What this PR does well",
    "",
    "Reads clearly.",
  ].join("\n");

test("appendAlsoFlaggedSection: slots between Inline comments and Non-Issues (BOOP-82)", () => {
  const summary = sectionSummary(["## Non-Issues", "", "- verified.", ""]);
  const out = appendAlsoFlaggedSection(summary, [overflowEntry()]);
  const inlineAt = out.indexOf("## Inline comments");
  const overflowAt = out.indexOf("## Also flagged (not inlined)");
  const nonIssuesAt = out.indexOf("## Non-Issues");
  assert.ok(inlineAt > -1, "the summary carries an Inline comments section");
  assert.ok(
    inlineAt < overflowAt && overflowAt < nonIssuesAt,
    `the section must sit between Inline comments (${inlineAt}) and Non-Issues (${nonIssuesAt}); got ${overflowAt}`,
  );
  assert.match(
    out,
    /\| api-1s-deadline \| Follow-up \| `apps\/runner\/src\/lib\/openrouter\.test\.ts:95` \| The fake's 1s abort deadline is a hardcoded contract \|/,
    "the row carries id, severity, anchor, and title",
  );
});

test("appendAlsoFlaggedSection: falls back before does-well when the narrator wrote no Non-Issues", () => {
  const summary = sectionSummary();
  const out = appendAlsoFlaggedSection(summary, [overflowEntry()]);
  const overflowAt = out.indexOf("## Also flagged (not inlined)");
  const wellAt = out.indexOf("## What this PR does well");
  assert.ok(overflowAt > -1 && overflowAt < wellAt, "the section lands before the praise section");
});

test("appendAlsoFlaggedSection: falls back to the body's end when no prose heading exists", () => {
  const summary = ["## TL;DR", "", "Short body, no sections.", ""].join("\n");
  const out = appendAlsoFlaggedSection(summary, [overflowEntry()]);
  assert.ok(out.trimEnd().endsWith("| api-1s-deadline | Follow-up | `apps/runner/src/lib/openrouter.test.ts:95` | The fake's 1s abort deadline is a hardcoded contract |"));
});

test("appendAlsoFlaggedSection: merges into a heading the narrator already wrote", () => {
  const summary = [
    "## TL;DR",
    "",
    "Body.",
    "",
    "## Also flagged (not inlined)",
    "",
    "The narrator wrote this section itself.",
    "",
    "## Non-Issues",
    "",
    "- verified.",
  ].join("\n");
  const out = appendAlsoFlaggedSection(summary, [overflowEntry()]);
  assert.equal(out.split("## Also flagged (not inlined)").length, 2, "no second heading");
  const headingAt = out.indexOf("## Also flagged (not inlined)");
  const nextHeadingAt = out.indexOf("## Non-Issues");
  const rowAt = out.indexOf("| api-1s-deadline |");
  assert.ok(headingAt < rowAt && rowAt < nextHeadingAt, "the row appends at the existing section's end");
});

test("appendAlsoFlaggedSection: past the cap the section points at the bundle", () => {
  const entries = Array.from({ length: OVERFLOW_MAX_ROWS + 2 }, (_, i) =>
    overflowEntry({ id: `extra-${i + 1}`, path: `src/f${i + 1}.go`, line: i + 1 }),
  );
  const out = appendAlsoFlaggedSection(sectionSummary(), entries, 2);
  assert.match(out, /…and 2 more in the artifact bundle's findings ledger \(findings\.json\)\./);
  assert.equal(
    out.split("\n").filter((l) => /^\| extra-/.test(l)).length,
    OVERFLOW_MAX_ROWS,
    "exactly OVERFLOW_MAX_ROWS rows render",
  );
});

test("appendAlsoFlaggedSection: a missing anchor renders the no-anchor cell, pipes and ids escape", () => {
  const out = appendAlsoFlaggedSection(sectionSummary(), [
    overflowEntry({ id: "has | pipe", path: "", line: 0, title: "use `a | b` here" }),
  ]);
  assert.match(out, /\| has \\\| pipe \|/);
  assert.match(out, /\| `no anchor` \|/);
  assert.match(out, /use `a \\\| b` here/);
});

test("appendAlsoFlaggedSection: zero entries never renders a heading", () => {
  const summary = sectionSummary();
  const out = appendAlsoFlaggedSection(summary, [], 0);
  assert.equal(out, summary, "an empty invisible set leaves the summary byte-identical");
});

test("inlineRenderedCanonicalIds: tagged, untagged, and unanchorable inlines (BOOP-82)", () => {
  const findings: Finding[] = [
    { id: "B-1", expert: "e", severity: "blocking", title: "t", body: "body", path: "a.go", line: 1 },
    { id: "F-1", expert: "e", severity: "follow-up", title: "t", body: "body", path: "a.go", line: 2 },
    { id: "F-2", expert: "e", severity: "follow-up", title: "t", body: "body", path: "b.go", line: 3 },
  ];
  // A tagged inline renders its finding.
  assert.deepEqual(
    [...inlineRenderedCanonicalIds(findings, [{ path: "a.go", line: 1, body: "b", narratorId: "B1" }])],
    ["B-1"],
  );
  // The canonical-shaped tag normalizes to the same finding.
  assert.deepEqual(
    [...inlineRenderedCanonicalIds(findings, [{ path: "a.go", line: 2, body: "b", narratorId: "f-1" }])],
    ["F-1"],
  );
  // An untagged inline maps positionally to the first unclaimed finding.
  assert.deepEqual(
    [...inlineRenderedCanonicalIds(findings, [{ path: "a.go", line: 1, body: "b" }])],
    ["B-1"],
  );
  // A line-0 (unanchorable) inline is never a posted inline: it renders
  // nothing visible on the diff.
  assert.deepEqual(
    [...inlineRenderedCanonicalIds(findings, [{ path: "a.go", line: 0, body: "b", narratorId: "F2" }])],
    [],
  );
  // No inlines at all: nothing is inline-rendered.
  assert.deepEqual([...inlineRenderedCanonicalIds(findings, [])], []);
  assert.deepEqual([...inlineRenderedCanonicalIds(findings, undefined)], []);
});

// --- BOOP-80: TL;DR severity claims ------------------------------------

function canon5Claims(): Finding[] {
  return [
    {
      id: "supersede-1",
      expert: "coupled-invariants",
      severity: "blocking",
      title: "Compile supersede drops the earlier declaration",
      body: "The earlier declaration is dropped.",
      path: "internal/compile/compile.go",
      line: 88,
    },
    {
      id: "scenario-walk-2",
      expert: "scenario-walk",
      severity: "follow-up",
      title: "Stats reports stale chunk embeddings as a constant 0",
      body: "The /stats endpoint reports stale chunk embeddings as a constant 0.",
      path: "internal/api/stats.go",
      line: 42,
    },
  ];
}

const CANON5_SUMMARY = [
  "## TL;DR",
  "",
  "Two blocking bugs survive the pass, both silent: compile supersede at " +
    "`internal/compile/compile.go:88` and tenant-wide `internal/api/stats.go` " +
    "reports stale chunk embeddings as a constant 0.",
  "",
  "## Findings",
  "",
  "| ID | Tier | File : Line | Summary |",
  "|----|------|-------------|---------|",
  "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
  "",
  "## Inline comments",
  "",
  "B1 is the one to look at first. The stats path is a follow-up: `internal/api/stats.go:42` reports stale chunk embeddings as a constant 0.",
  "",
].join("\n");

test("reconcileSummary: the canon#5 TL;DR claim is fixed and the named follow-up earns a row (BOOP-80)", () => {
  const { summary: out, report } = reconcileSummary(
    CANON5_SUMMARY,
    canon5Claims(),
  );
  assert.match(out, /^One blocking bug survive the pass/m);
  assert.equal(out.includes("Two blocking bugs"), false);
  // The blocking row is the original; the follow-up row is appended at
  // its canonical tier, not promoted to blocking.
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/,
  );
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `internal\/api\/stats\.go:42` \| Stats reports stale chunk embeddings as a constant 0 \|/);
  assert.equal(report.severityClaims.rowsAppended, 1);
  assert.deepEqual(report.severityClaims.appendedIds, ["scenario-walk-2"]);
  assert.deepEqual(report.severityClaims.gaps, []);
  assert.equal(
    report.canonicalFolded.some((f) => f.id === "scenario-walk-2"),
    false,
  );
  // The inline-comments paragraph is the narrator's prose and is not
  // part of the gate.
  assert.match(out, /The stats path is a follow-up:/);
});

test("reconcileSummary: a named blocking finding with no row gets the canonical row appended (BOOP-80)", () => {
  const findings = canon5Claims().slice(0, 1);
  const summary = [
    "## TL;DR",
    "",
    "The blocking bug is the compile supersede at `internal/compile/compile.go:88`.",
    "",
    "## Inline comments",
    "",
    "B1 is the one to look at first.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, findings);
  assert.match(
    out,
    /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/,
  );
  assert.equal(report.severityClaims.rowsAppended, 1);
  assert.deepEqual(report.severityClaims.gaps, []);
  assert.match(out, /B1 is the one to look at first\./);
});

test("reconcileSummary: a proxy that cannot be resolved is a coverage gap, not an invented row (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs remain: B9 and `src/missing.ts:44`.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    canon5Claims().slice(0, 1),
  );
  assert.match(out, /^One blocking bug remain/m);
  assert.equal(report.severityClaims.rowsAppended, 0);
  const gaps = report.severityClaims.gaps.join("\n");
  assert.match(gaps, /B9/);
  assert.match(gaps, /src\/missing\.ts:44/);
});

test("reconcileSummary: agreeing severity claims leave the body byte-identical (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug: `internal/compile/compile.go:88`.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    canon5Claims().slice(0, 1),
  );
  assert.equal(out, summary);
  assert.equal(report.severityClaims.countRewritten, 0);
  assert.equal(report.severityClaims.rowsAppended, 0);
  assert.deepEqual(report.severityClaims.gaps, []);
});

// --- BOOP-80: TL;DR severity claims derive from the ledger ---------------

const BOOP80_FINDINGS: Finding[] = [
  {
    id: "supersede-1",
    expert: "correctness",
    severity: "blocking",
    title: "Compile supersede drops the earlier declaration",
    body: "...",
    path: "internal/compile/compile.go",
    line: 88,
  },
  {
    id: "scenario-walk-2",
    expert: "scenario-walk",
    severity: "follow-up",
    title: "Stats reports stale chunk embeddings as a constant 0",
    body: "...",
    path: "internal/api/stats.go",
    line: 42,
  },
];

test("reconcileSummary: the canon#5 e7a4e3f shape fixes the count and tables the named follow-up (BOOP-80)", () => {
  // The replayed summary: two blocking bugs in the TL;DR against one
  // canonical blocking finding. The /stats follow-up is named in the
  // same sentence and has no table row. The gate rewrites only the
  // count and appends the follow-up's canonical row; the Inline
  // comments paragraph is out of scope.
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs survive the pass, both silent: the compile supersede at " +
      "`internal/compile/compile.go:88` and tenant-wide `internal/api/stats.go` " +
      "reports stale chunk embeddings as a constant 0.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
    "## Inline comments",
    "",
    "The stats finding is also follow-up: `internal/api/stats.go:42`. " +
      "B1 is the one to look at first.",
    "",
  ].join("\n");

  const { summary: out, report } = reconcileSummary(summary, BOOP80_FINDINGS);
  assert.match(out, /^One blocking bug survive the pass/m);
  assert.equal(out.includes("Two blocking bugs"), false);
  assert.match(out, /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/);
  assert.match(out, /\| F1 \| 🟡 Follow-up \| `internal\/api\/stats\.go:42` \| Stats reports stale chunk embeddings as a constant 0 \|/);
  assert.equal(report.severityClaims.countRewritten, 1);
  assert.equal(report.severityClaims.rowsAppended, 1);
  assert.deepEqual(report.severityClaims.appendedIds, ["scenario-walk-2"]);
  assert.deepEqual(report.severityClaims.gaps, []);
  assert.deepEqual(report.appendedRows, [{ path: "internal/api/stats.go", line: 42 }]);
  assert.equal(
    report.canonicalFolded.some((entry) => entry.id === "scenario-walk-2"),
    false,
  );
});

test("reconcileSummary: a named blocking finding with no table row gets the row appended (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "The blocking bug is the compile supersede at `internal/compile/compile.go:88`.",
    "",
    "## Inline comments",
    "",
    "The compile supersede is the one to look at first.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    BOOP80_FINDINGS.slice(0, 1),
  );
  assert.match(out, /## Findings/);
  assert.match(out, /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/);
  assert.match(out, /The compile supersede is the one to look at first\./);
  assert.equal(report.severityClaims.rowsAppended, 1);
  assert.deepEqual(report.severityClaims.gaps, []);
});

test("reconcileSummary: an unresolvable severity claim lands in the gap report, not the table (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs remain: B9 in `src/missing.ts:44`.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    BOOP80_FINDINGS.slice(0, 1),
  );
  assert.match(out, /^One blocking bug remain/m);
  assert.equal(report.severityClaims.rowsAppended, 0);
  const gaps = report.severityClaims.gaps.join("\n");
  assert.match(gaps, /B9/);
  assert.match(gaps, /src\/missing\.ts:44/);
  // The summary still returns (BOOP-53 is the fallback); the mismatch is
  // visible in the report for the narrate stage to mirror.
  assert.equal(out.includes("src/missing.ts"), true);
});

test("reconcileSummary: a summary whose claims already agree is byte-identical (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug survives the pass: `internal/compile/compile.go:88`.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    BOOP80_FINDINGS.slice(0, 1),
  );
  assert.equal(out, summary);
  assert.equal(report.severityClaims.countRewritten, 0);
  assert.equal(report.severityClaims.rowsAppended, 0);
  assert.deepEqual(report.severityClaims.gaps, []);
});

test("reconcileSummary: an empty ledger still refuses a blocking claim the ledger cannot back (BOOP-80)", () => {
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs survive the pass.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(summary, []);
  assert.match(out, /^No blocking bugs survive the pass/m);
  assert.deepEqual(report.severityClaims.gaps, []);
});

test("reconcileSummary: a TL;DR-named blocker outside the changed set routes to Adjacent (BOOP-80/BOOP-361)", () => {
  const inScope: Finding = {
    id: "in-scope-1",
    expert: "correctness",
    severity: "blocking",
    title: "Compile supersede drops the earlier declaration",
    body: "The earlier declaration is dropped.",
    path: "internal/compile/compile.go",
    line: 88,
  };
  const outOfScope: Finding = {
    id: "out-of-scope-1",
    expert: "correctness",
    severity: "blocking",
    title: "An unchanged-file concern",
    body: "The unchanged file has a concern.",
    path: "internal/unchanged.go",
    line: 10,
  };
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs: `internal/compile/compile.go:88` and `internal/unchanged.go:10`.",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    [inScope, outOfScope],
    undefined,
    ["internal/compile/compile.go"],
  );
  // The out-of-scope finding is not a blocker for this PR, so it does
  // not count toward the total and does not become a Findings row.
  assert.match(out, /^One blocking bug:/m);
  assert.match(out, /## Findings/);
  assert.match(out, /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/);
  assert.equal(out.includes("| B2 |"), false);
  assert.match(out, /## Adjacent observations/);
  assert.match(out, /`internal\/unchanged\.go` — The unchanged file has a concern\./);
  assert.equal(report.rowsAdjacent, 1);
  assert.deepEqual(report.appendedRows, [{ path: "internal/compile/compile.go", line: 88 }]);
  assert.equal(report.severityClaims.rowsAppended, 1);
});

test("reconcileSummary: a renamed-file blocker stays in the severity count (BOOP-80/BOOP-361)", () => {
  const renamed: Finding = {
    id: "renamed-1",
    expert: "correctness",
    severity: "blocking",
    title: "Compile supersede drops the earlier declaration",
    body: "The earlier declaration is dropped.",
    path: "internal/old.go",
    line: 10,
  };
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug: `internal/renamed.go:10`.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `internal/renamed.go:10` | Compile supersede drops the earlier declaration |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    [renamed],
    [
      {
        path: "internal/renamed.go",
        line: 10,
        body: "the supersede drops the earlier declaration",
        narratorId: "B1",
        existingCode: "const x = 1;",
      },
    ],
    ["internal/renamed.go"],
  );
  // The inline's snippet resolved onto the changed file, so the walk
  // keeps the row. The count must use the same anchor, not the stale
  // canonical path.
  assert.match(out, /^One blocking bug:/m);
  assert.equal(out.includes("No blocking bugs"), false);
  assert.equal(report.rowsAdjacent, 0);
  assert.equal(report.severityClaims.canonicalBlocking, 1);
});

test("reconcileSummary: a TL;DR-appended renamed blocker routes by its resolved anchor (BOOP-80/BOOP-361)", () => {
  const kept: Finding = {
    id: "kept-1",
    expert: "correctness",
    severity: "blocking",
    title: "A kept blocker",
    body: "This row keeps the table non-empty.",
    path: "internal/keep.go",
    line: 5,
  };
  const renamed: Finding = {
    id: "renamed-1",
    expert: "correctness",
    severity: "blocking",
    title: "Compile supersede drops the earlier declaration",
    body: "The earlier declaration is dropped.",
    path: "internal/old.go",
    line: 10,
  };
  const summary = [
    "## TL;DR",
    "",
    "B2 is blocking.",
    "",
    "## Findings",
    "",
    ...TABLE_HEADER,
    "| B1 | 🔴 Blocking | `internal/keep.go:5` | A kept blocker |",
    "",
  ].join("\n");
  const { summary: out, report } = reconcileSummary(
    summary,
    [kept, renamed],
    [
      {
        path: "internal/renamed.go",
        line: 10,
        body: "the supersede drops the earlier declaration",
        narratorId: "B2",
        existingCode: "const x = 1;",
      },
    ],
    ["internal/keep.go", "internal/renamed.go"],
  );
  assert.match(out, /\| B1 \| 🔴 Blocking \| `internal\/keep\.go:5` \|/);
  assert.match(
    out,
    /\| B2 \| 🔴 Blocking \| `internal\/renamed\.go:10` \|/,
  );
  assert.equal(out.includes("## Adjacent observations"), false);
  assert.deepEqual(report.appendedRows, [{ path: "internal/renamed.go", line: 10 }]);
  assert.equal(report.rowsAdjacent, 0);
});

// --- the Review coverage section (BOOP-1379) -----------------------------
//
// appendCoverageSection has three placement branches: before the
// Non-Issues heading, before the praise section when there is no
// Non-Issues heading, and at the body's end when neither exists. Each
// case asserts the whole resulting summary, so the order the author
// actually reads is pinned rather than just the presence of the heading.

const COVERAGE_LINES = [
  '- `performance`: read 1 of 1 owned range (verdict: clear). Asked: "Does the work cost what the change makes it cost?"',
  "- (missing-context) at `src/billing.ts:12`: Which fixture covers the retry path?",
];

const COVERAGE_BLOCK = ["## Review coverage", "", ...COVERAGE_LINES];

test("appendCoverageSection: lands before Non-Issues, even ahead of an earlier praise section", () => {
  const summary = [
    "## TL;DR",
    "",
    "A review.",
    "",
    "## What this PR does well",
    "",
    "Reads clearly.",
    "",
    "## Non-Issues",
    "",
    "- nothing",
  ].join("\n");
  const out = appendCoverageSection(summary, COVERAGE_LINES);
  assert.equal(
    out,
    [
      "## TL;DR",
      "",
      "A review.",
      "",
      "## What this PR does well",
      "",
      "Reads clearly.",
      "",
      ...COVERAGE_BLOCK,
      "## Non-Issues",
      "",
      "- nothing",
    ].join("\n"),
  );
});

test("appendCoverageSection: without Non-Issues it lands before the praise section", () => {
  const summary = [
    "## TL;DR",
    "",
    "A review.",
    "",
    "## What this PR does well",
    "",
    "Reads clearly.",
  ].join("\n");
  const out = appendCoverageSection(summary, COVERAGE_LINES);
  assert.equal(
    out,
    [
      "## TL;DR",
      "",
      "A review.",
      "",
      ...COVERAGE_BLOCK,
      "## What this PR does well",
      "",
      "Reads clearly.",
    ].join("\n"),
  );
});

test("appendCoverageSection: with neither heading it lands at the body's end", () => {
  const summary = ["## TL;DR", "", "Short body, no sections."].join("\n");
  const out = appendCoverageSection(summary, COVERAGE_LINES);
  assert.equal(
    out,
    ["## TL;DR", "", "Short body, no sections.", "", ...COVERAGE_BLOCK].join("\n"),
  );
});
