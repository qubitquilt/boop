// Tests for the summary ↔ canonical findings reconciliation
// pass. The reconciler must (a) leave a clean summary alone,
// (b) patch rows whose severity / path:line disagree with the
// canonical finding, (c) drop rows whose id is out of range.

import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileSummary } from "./summary_reconcile.ts";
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
  assert.equal(report.droppedSamples[0]?.id, "F3");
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
  assert.equal(report.droppedSamples[0]?.id, "X1");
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
  assert.equal(report.rowsPatchedNoInlineSamples[0]?.id, "F2");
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
  assert.equal(report.rowsPatchedNoInlineSamples[0]?.id, "B1");
});

test("reconcileSummary: matches by findingId when narrator tags inlines (boop-210-5 contract)", () => {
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
    { path: "apps/receiver/internal/webhook/handler.go", line: 1229, body: "B1 inline", findingId: "B1" },
    { path: "apps/receiver/internal/webhook/handler.go", line: 508, body: "F1 inline", findingId: "F1" },
    { path: "apps/receiver/internal/store/rate_limit.go", line: 101, body: "F2 inline", findingId: "F2" },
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
    { path: "apps/r2.go", line: 99, body: "x", findingId: "F2" },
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
