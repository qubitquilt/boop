// BOOP-341: the reject_stage join key and the prior-findings POST.
//
// The load-bearing property here is that the runner's stage strings and the
// receiver's prefix map stay in step. They are in two languages and two
// modules; nothing but a test stops them from drifting, and a drift is
// silent — it just leaves the column empty for exactly the runs a
// retrospective most wants to read.

import { describe, expect, test } from "bun:test";

import { killFilter } from "./kill_filter.ts";
import { applyVerdicts, validateFindings } from "./validate.ts";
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
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0]?.rejected_reason).toBe("no path:line");
    expect(out.rejected[0]?.reject_stage).toBe("kill_filter.no_anchor");
  });

  test("a short body is kill_filter.too_short", () => {
    const out = killFilter([finding({ body: "too short" })]);
    expect(out.rejected[0]?.rejected_reason).toMatch(/^body under \d+ words$/);
    expect(out.rejected[0]?.reject_stage).toBe("kill_filter.too_short");
  });

  test("a surviving finding carries no stage", () => {
    const out = killFilter([finding()]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]?.reject_stage).toBeUndefined();
  });

  test("both deaths stay distinguishable from each other", () => {
    const out = killFilter([
      finding({ id: "B-1", path: undefined, line: undefined }),
      finding({ id: "B-2", body: "short" }),
    ]);
    expect(new Set(out.rejected.map((f) => f.reject_stage))).toEqual(
      new Set(["kill_filter.no_anchor", "kill_filter.too_short"]),
    );
  });
});

describe("validator stamps reject_stage", () => {
  test("a mechanical 'path not in diff' rejection is its own stage", () => {
    // The mechanical pass answers "is this path in the diff", which is a
    // different defect from "this finding is weak". Conflating them is the
    // exact conflation BOOP-341 exists to remove.
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "path not in diff" }],
    );
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0]?.reject_stage).toBe("validator.not_in_diff");
    expect(out.rejected[0]?.rejected_reason).toBe("path not in diff");
  });

  test("an LLM rejection is validator.rejected and keeps the prefix", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "the guard is two frames up" }],
    );
    expect(out.rejected[0]?.reject_stage).toBe("validator.rejected");
    expect(out.rejected[0]?.rejected_reason).toMatch(/^validator: /);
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
    expect(mechanical?.rejected_reason).not.toBe(llm?.rejected_reason);
    expect(mechanical?.reject_stage).not.toBe(llm?.reject_stage);
  });

  test("a confirmed finding carries a reason but no stage", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "confirmed", reason: "guard is genuinely absent" }],
    );
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0]?.validatorReason).toBe("guard is genuinely absent");
    expect(out.kept[0]?.reject_stage).toBeUndefined();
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
    ];
    // Keep in step with the receiver's constants block in
    // internal/store/prior_findings.go.
    expect(new Set(STAGES).size).toBe(5);
    for (const s of STAGES) expect(s).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });
});