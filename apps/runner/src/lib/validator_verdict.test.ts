// BOOP-342: the validator's verdict survives to disk.
//
// The runner's half of the contract: stamp a verdict that says whether a
// confirmation was earned, and never record the fallback sentinel as a
// rationale (it describes the validator, not the finding — BOOP-316).

import { describe, expect, test } from "bun:test";

import { applyVerdicts, VALIDATOR_FALLBACK_REASON } from "./validate.ts";
import type { Finding, FindingVerdict } from "../types.ts";

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "correctness",
    severity: "blocking",
    title: "Null deref",
    body: "The GPU-pick path reads selectionMode without a guard.",
    path: "src/a.ts",
    line: 10,
    ...over,
  };
}

const FALLBACK = "validator unavailable";

describe("applyVerdicts stamps validatorVerdict", () => {
  test("an earned confirmation carries confirmed + the reason", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "confirmed", reason: "the guard is genuinely absent" }],
    );
    expect(out.kept[0]?.validatorVerdict).toBe("confirmed");
    expect(out.kept[0]?.validatorReason).toBe("the guard is genuinely absent");
  });

  // The fail-forward case: the validator threw, everything came back
  // "confirmed" with the fallback reason, and none of it was earned.
  test("a fallback confirmation is unavailable, not confirmed", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "confirmed", reason: FALLBACK }],
    );
    expect(out.kept[0]?.validatorVerdict).toBe("unavailable");
  });

  // BOOP-316's rule still holds: the fallback reason is never recorded as a
  // rationale, because it describes the validator rather than the finding.
  test("the fallback reason is never recorded as the rationale", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "confirmed", reason: FALLBACK }],
    );
    expect(out.kept[0]?.validatorReason).toBeUndefined();
  });

  // "never judged" and "judged unavailable" are different facts, and only
  // one of them is the validator's fault.
  test("a finding the validator never judged carries no verdict", () => {
    const out = applyVerdicts([finding()], [] as FindingVerdict[]);
    expect(out.kept[0]?.validatorVerdict).toBeUndefined();
  });

  test("a rejection carries rejected", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "rejected", reason: "the guard is two frames up" }],
    );
    expect(out.rejected[0]?.validatorVerdict).toBe("rejected");
    expect(out.rejected[0]?.validatorReason).toBeUndefined();
  });

  test("a revision carries revised", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "revised", severity: "optional", reason: "real, but minor" }],
    );
    expect(out.kept[0]?.validatorVerdict).toBe("revised");
    expect(out.kept[0]?.validatorReason).toBe("real, but minor");
  });

  // A revision can only happen if the validator read the finding, so the
  // fallback path cannot produce one — but guard it anyway, because the two
  // facts must never disagree.
  test("a fallback revision is unavailable, not revised", () => {
    const out = applyVerdicts(
      [finding()],
      [{ id: "B-1", verdict: "revised", severity: "optional", reason: FALLBACK }],
    );
    expect(out.kept[0]?.validatorVerdict).toBe("unavailable");
    expect(out.kept[0]?.validatorReason).toBeUndefined();
  });

  test("the verdict vocabulary is closed", () => {
    const seen = new Set<string>();
    const verdicts: FindingVerdict[] = [
      { id: "B-1", verdict: "confirmed", reason: "real" },
      { id: "B-1", verdict: "confirmed", reason: FALLBACK },
      { id: "B-1", verdict: "rejected", reason: "weak" },
      { id: "B-1", verdict: "revised", severity: "optional", reason: "minor" },
    ];
    for (const v of verdicts) {
      const out = applyVerdicts([finding()], [v]);
      const stamped = [...out.kept, ...out.rejected][0];
      if (stamped?.validatorVerdict) seen.add(stamped.validatorVerdict);
    }
    expect([...seen].sort()).toEqual(["confirmed", "rejected", "revised", "unavailable"]);
  });
});

describe("cross-language sentinel", () => {
  // The store compares this exact string (store.ValidatorFallbackReason) to
  // rewrite the verdict. If either side drifts, the fail-forward
  // normalization silently stops firing and every unearned confirmation
  // reads as earned.
  test("the fallback sentinel is the string the store compares", () => {
    expect(VALIDATOR_FALLBACK_REASON).toBe("validator unavailable");
    expect(FALLBACK).toBe(VALIDATOR_FALLBACK_REASON);
  });
});