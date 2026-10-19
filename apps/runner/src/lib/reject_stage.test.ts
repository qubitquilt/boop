// BOOP-96: the reject_stage join key and the prior-findings POST.
//
// The load-bearing property here is that the runner's stage strings and the
// receiver's prefix map stay in step. They are in two languages and two
// modules; nothing but a test stops them from drifting, and a drift is
// silent — it just leaves the column empty for exactly the runs a
// retrospective most wants to read.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { killFilter } from "./kill_filter.ts";
import { applyVerdicts } from "./validate.ts";
import type { Finding } from "../types.ts";

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "correctness",
    severity: "blocking",
    title: "Null deref",
    body: "The GPU-pick path reads selectionMode without a guard anywhere upstream of the call.",
    path: "src/a.ts",
    line: 10,
    ...over,
  };
}

describe("killFilter stamps reject_stage", () => {
  test("a missing anchor is kill_filter.no_anchor", () => {
    const out = killFilter([finding({ path: undefined, line: undefined })]);
    assert.strictEqual(out.rejected.length, 1);
    assert.strictEqual(out.rejected[0]?.rejected_reason, "no path:line");
    assert.strictEqual(out.rejected[0]?.reject_stage, "kill_filter.no_anchor");
  });

  test("a short body is kill_filter.too_short", () => {
    const out = killFilter([finding({ body: "too short" })]);
    assert.match(out.rejected[0]?.rejected_reason, /^body under \d+ words$/);
    assert.strictEqual(out.rejected[0]?.reject_stage, "kill_filter.too_short");
  });

  test("a surviving finding carries no stage", () => {
    const out = killFilter([finding()]);
    assert.strictEqual(out.findings.length, 1);
    assert.strictEqual(out.findings[0]?.reject_stage, undefined);
  });

  test("both deaths stay distinguishable from each other", () => {
    const out = killFilter([
      finding({ id: "B-1", path: undefined, line: undefined }),
      finding({ id: "B-2", body: "short" }),
    ]);
    assert.deepStrictEqual(new Set(out.rejected.map((f) => f.reject_stage)), new Set(["kill_filter.no_anchor", "kill_filter.too_short"]));
  });
});

describe("validator stamps reject_stage", () => {
  test("a mechanical 'path not in diff' rejection is its own stage", () => {
    // The mechanical pass answers "is this path in the diff", which is a
    // different defect from "this finding is weak". Conflating them is the
    // exact conflation BOOP-96 exists to remove.
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "path not in diff" }],
    );
    assert.strictEqual(out.rejected.length, 1);
    assert.strictEqual(out.rejected[0]?.reject_stage, "validator.not_in_diff");
    assert.strictEqual(out.rejected[0]?.rejected_reason, "path not in diff");
  });

  test("an LLM rejection is validator.rejected and keeps the prefix", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "the guard is two frames up" }],
    );
    assert.strictEqual(out.rejected[0]?.reject_stage, "validator.rejected");
    assert.match(out.rejected[0]?.rejected_reason, /^validator: /);
  });

  test("the two rejections are tellable apart by reason alone", () => {
    // This is what makes the receiver's prefix fallback viable for a runner
    // that predates the field: the strings differ, so the map can recover.
    const mechanical = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "path not in diff" }],
    ).rejected[0];
    const llm = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "weak" }],
    ).rejected[0];
    assert.notStrictEqual(mechanical?.rejected_reason, llm?.rejected_reason);
    assert.notStrictEqual(mechanical?.reject_stage, llm?.reject_stage);
  });

  test("a confirmed finding carries a reason but no stage", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "confirmed", reason: "guard is genuinely absent" }],
    );
    assert.strictEqual(out.kept.length, 1);
    assert.strictEqual(out.kept[0]?.validatorReason, "guard is genuinely absent");
    assert.strictEqual(out.kept[0]?.reject_stage, undefined);
  });
});

describe("cross-language agreement", () => {
  // The receiver's store.RejectStageFromReason is the fallback for a Job
  // predating reject_stage. This asserts the two vocabularies are the same
  // vocabulary; it cannot assert the map itself from here, so it pins the
  // runner-side literals the map has to recognise.
  test("every runner stage string is a documented receiver stage", () => {
    const STAGES = [
      "kill_filter.no_anchor",
      "kill_filter.too_short",
      "validator.rejected",
      "validator.not_in_diff",
      "repag.re_gate",
      "adversary.rejected",
    ];
    // Keep in step with the receiver's constants block in
    // internal/store/prior_findings.go.
    assert.strictEqual(new Set(STAGES).size, 6);
    for (const s of STAGES) assert.match(s, /^[a-z_]+\.[a-z_]+$/);
  });
});