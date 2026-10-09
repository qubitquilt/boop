// BOOP-346: the rubric's mechanical exit criteria.
//
// These are the checks behind the ticket's "zero observations propose a
// change to the reviewed repo" gate. They are a BACKSTOP — BOOP-356 says so
// in terms, and the test "a prose-scoped observation is not caught" below is
// the assertion that keeps anyone from mistaking this for the mechanism.

import { describe, expect, test } from "bun:test";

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
    expect(nonBoopPaths("Fix lib/studio/manips/EntitySelectorManip.tsx:216")).toEqual([
      "lib/studio/manips/EntitySelectorManip.tsx",
    ]);
  });

  test("does not flag a path under a Boop tree", () => {
    for (const tree of BOOP_TREES) {
      expect(nonBoopPaths(`Refactor ${tree}lib/thing.ts`)).toEqual([]);
    }
  });

  test("ignores prose with no path-like token", () => {
    expect(nonBoopPaths("the summary framing should describe the change rather than the diff")).toEqual([]);
    expect(nonBoopPaths("kill_filter rejected nine findings")).toEqual([]);
    expect(nonBoopPaths("see the validators and the narrate stage")).toEqual([]);
  });

  test("a bare filename with no directory is not a path", () => {
    expect(nonBoopPaths("update main.go and setup.ts")).toEqual([]);
  });
});

describe("isConcretePointer", () => {
  test("accepts artifact filenames, row ids, telemetry values, counts, anchors", () => {
    expect(isConcretePointer("artifact-index.json")).toBe(true);
    expect(isConcretePointer("findings:rejected_reason=no path:line")).toBe(true);
    expect(isConcretePointer("telemetry.costUsd=0.41")).toBe(true);
    expect(isConcretePointer("9 of 34")).toBe(true);
    expect(isConcretePointer("src/a.ts:216")).toBe(true);
  });

  test("rejects vague prose", () => {
    expect(isConcretePointer("the pipeline degraded")).toBe(false);
    expect(isConcretePointer("see above")).toBe(false);
    expect(isConcretePointer("")).toBe(false);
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
    expect(score.passed).toBe(true);
    expect(score.evidenceBackedPct).toBe(100);
    expect(score.distinctSignatures).toBe(2);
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
    expect(score.passed).toBe(false);
    expect(score.evidenceBackedPct).toBe(20);
    expect(score.failures.join(" ")).toContain("concrete pointer");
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
    expect(score.passed).toBe(false);
    expect(score.scopeViolations).toHaveLength(1);
    expect(score.scopeViolations[0]).toContain("lib/studio/EntitySelectorManip.tsx");
  });

  test("more than 15 distinct signatures fails the corpus check", () => {
    const many = Array.from({ length: 16 }, (_, i) =>
      observation({ signature: `subsystem.issue-${i}` }),
    );
    expect(scoreRubric([analysis(many)]).passed).toBe(false);
    // ...and aggregate:false skips that clause, which is the per-bundle case.
    expect(scoreRubric([analysis(many)], { aggregate: false }).passed).toBe(true);
  });

  test("an empty analysis fails rather than passing vacuously", () => {
    const score = scoreRubric([analysis([])]);
    expect(score.passed).toBe(false);
    expect(score.failures).toContain("no observations emitted");
  });

  test("the corpus-wide signature count spans bundles", () => {
    const score = scoreRubric([
      analysis([observation({ signature: "a.one" })]),
      analysis([observation({ signature: "b.two" }), observation({ signature: "a.one" })]),
    ]);
    expect(score.observations).toBe(3);
    expect(score.distinctSignatures).toBe(2);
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
    expect(score.scopeViolations).toEqual([]);
    expect(score.passed).toBe(true);
    // It is about the reviewed repo, and no mechanical check can tell. This
    // is exactly why the rubric text — not this file — is the mechanism.
  });
});

describe("evidenceBackedRatio", () => {
  test("is the fraction of observations carrying a pointer", () => {
    expect(
      evidenceBackedRatio([observation(), observation({ evidence: ["vague"] })]),
    ).toBe(0.5);
    expect(evidenceBackedRatio([])).toBe(0);
  });
});