// BOOP-346: the rubric's mechanical exit criteria.
//
// These are the checks behind the ticket's "zero observations propose a
// change to the reviewed repo" gate. They are a BACKSTOP — BOOP-356 says so
// in terms, and the test "a prose-scoped observation is not caught" below is
// the assertion that keeps anyone from mistaking this for the mechanism.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { RetroAnalysis, RetroObservation } from "./analyze.ts";
import {
  BOOP_TREES,
  evidenceBackedRatio,
  isConcretePointer,
  nonBoopPaths,
  scoreRubric,
} from "./rubric_score.ts";

function observation(over: Partial<RetroObservation> = {}): RetroObservation {
  return {
    subsystem: "kill_filter",
    signature: "kill-filter.over-reject.no-anchor",
    severity: "high",
    claim: "9 of 34 rejected findings had no path:line anchor",
    evidence: ["findings:rejected_reason=no path:line"],
    suggested_change: "Front-run the anchor gate at the lens boundary",
    ...over,
  };
}

function analysis(observations: RetroObservation[]): RetroAnalysis {
  return { verdicts: [], observations, notes: {}, cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 } };
}

describe("nonBoopPaths", () => {
  test("flags a path in the reviewed repo", () => {
    assert.deepStrictEqual(nonBoopPaths("Fix lib/studio/manips/EntitySelectorManip.tsx:216"), [
      "lib/studio/manips/EntitySelectorManip.tsx",
    ]);
  });

  test("does not flag a path under a Boop tree", () => {
    for (const tree of BOOP_TREES) {
      assert.deepStrictEqual(nonBoopPaths(`Refactor ${tree}lib/thing.ts`), []);
    }
  });

  test("ignores prose with no path-like token", () => {
    assert.deepStrictEqual(nonBoopPaths("the summary framing should describe the change rather than the diff"), []);
    assert.deepStrictEqual(nonBoopPaths("kill_filter rejected nine findings"), []);
    assert.deepStrictEqual(nonBoopPaths("see the validators and the narrate stage"), []);
  });

  test("a bare filename with no directory is not a path", () => {
    assert.deepStrictEqual(nonBoopPaths("update main.go and setup.ts"), []);
  });
});

describe("isConcretePointer", () => {
  test("accepts artifact filenames, row ids, telemetry values, counts, anchors", () => {
    assert.strictEqual(isConcretePointer("artifact-index.json"), true);
    assert.strictEqual(isConcretePointer("findings:rejected_reason=no path:line"), true);
    assert.strictEqual(isConcretePointer("telemetry.costUsd=0.41"), true);
    assert.strictEqual(isConcretePointer("9 of 34"), true);
    assert.strictEqual(isConcretePointer("src/a.ts:216"), true);
  });

  test("rejects vague prose", () => {
    assert.strictEqual(isConcretePointer("the pipeline degraded"), false);
    assert.strictEqual(isConcretePointer("see above"), false);
    assert.strictEqual(isConcretePointer(""), false);
  });
});

describe("scoreRubric", () => {
  test("passes a compliant corpus", () => {
    const score = scoreRubric([
      analysis([
        observation(),
        observation({ subsystem: "narrate", signature: "narrate.ledger-divergence", evidence: ["summary.json"] }),
      ]),
    ]);
    assert.strictEqual(score.passed, true);
    assert.strictEqual(score.evidenceBackedPct, 100);
    assert.strictEqual(score.distinctSignatures, 2);
  });

  test("fails below 80% evidence-backed", () => {
    const score = scoreRubric([
      analysis([
        observation({ evidence: ["artifact-index.json"] }),
        observation({ signature: "b", evidence: ["the pipeline felt slow"] }),
        observation({ signature: "c", evidence: ["generally bad"] }),
        observation({ signature: "d", evidence: ["no idea"] }),
        observation({ signature: "e", evidence: ["a hunch"] }),
      ]),
    ]);
    assert.strictEqual(score.passed, false);
    assert.strictEqual(score.evidenceBackedPct, 20);
    assert.ok(score.failures.join(" ").includes("concrete pointer"));
  });

  test("a scope violation fails the corpus", () => {
    const score = scoreRubric([
      analysis([
        observation(),
        observation({
          signature: "reviewed-repo-fix",
          suggested_change: "Fix the null deref in lib/studio/EntitySelectorManip.tsx",
        }),
      ]),
    ]);
    assert.strictEqual(score.passed, false);
    assert.strictEqual(score.scopeViolations.length, 1);
    assert.ok(score.scopeViolations[0].includes("lib/studio/EntitySelectorManip.tsx"));
  });

  test("more than 15 distinct signatures fails the corpus check", () => {
    const many = Array.from({ length: 16 }, (_, i) =>
      observation({ signature: `subsystem.issue-${i}` }),
    );
    assert.strictEqual(scoreRubric([analysis(many)]).passed, false);
    // ...and aggregate:false skips that clause, which is the per-bundle case.
    assert.strictEqual(scoreRubric([analysis(many)], { aggregate: false }).passed, true);
  });

  test("an empty analysis fails rather than passing vacuously", () => {
    const score = scoreRubric([analysis([])]);
    assert.strictEqual(score.passed, false);
    assert.ok(score.failures.includes("no observations emitted"));
  });

  test("the corpus-wide signature count spans bundles", () => {
    const score = scoreRubric([
      analysis([observation({ signature: "a.one" })]),
      analysis([observation({ signature: "b.two" }), observation({ signature: "a.one" })]),
    ]);
    assert.strictEqual(score.observations, 3);
    assert.strictEqual(score.distinctSignatures, 2);
  });
});

describe("BOOP-356's honesty clause", () => {
  // The mechanical gate's own admission. If this test ever fails, the gate
  // has become smarter than its documentation claims — which is fine, but
  // then BOOP-356's text needs updating too.
  test("a prose-scoped observation is NOT caught", () => {
    const prose = observation({
      signature: "narrate.framing-mismatch",
      claim: "the summary framed the change from the diff rather than the findings ledger",
      evidence: ["summary.json", "findings:posted=13"],
      suggested_change:
        "The summary framing should describe the change rather than the diff; make the narrator read the findings ledger for the TL;DR",
    });
    const score = scoreRubric([analysis([prose])]);
    assert.deepStrictEqual(score.scopeViolations, []);
    assert.strictEqual(score.passed, true);
    // It is about the reviewed repo, and no mechanical check can tell. This
    // is exactly why the rubric text — not this file — is the mechanism.
  });
});

describe("evidenceBackedRatio", () => {
  test("is the fraction of observations carrying a pointer", () => {
    assert.strictEqual(evidenceBackedRatio([observation(), observation({ evidence: ["vague"] })]), 0.5);
    assert.strictEqual(evidenceBackedRatio([]), 0);
  });
});