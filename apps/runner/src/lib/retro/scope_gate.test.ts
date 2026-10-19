// BOOP-105: the scope-violation gate.
//
// The mechanical backstop. It is NOT the mechanism — the rubric text is —
// and the last test in this file is the one that keeps that honest: a
// prose-scoped observation passes every check here while still being about
// the reviewed repo. If that test ever starts failing, the gate has become
// smarter than its documentation claims, which is fine, but then the
// documentation needs updating too.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { enforceScope } from "./run.ts";
import type { RetroAnalysis, RetroObservation } from "./analyze.ts";
import type { RetroEvidence } from "./evidence.ts";

function obs(over: Partial<RetroObservation> = {}): RetroObservation {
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
  return {
    verdicts: [],
    observations,
    notes: {},
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 },
  };
}

/** A packet whose diff artifact names the reviewed repo's files. */
function evidenceWithDiff(files: string[]): RetroEvidence {
  return {
    run: {
      id: "run-1", tenantId: "t", owner: "higharc", repo: "product",
      prNumber: 23929, headSha: "10ffe7f4", reviewNumber: 1, status: "succeeded",
      durationMs: 1000, startedAt: "", endedAt: "",
    },
    findings: [],
    reactions: [],
    feedback: [],
    telemetry: null,
    lensTelemetry: [],
    stages: [],
    artifacts: [
      {
        name: "diff/changes.diff",
        kind: "diff",
        body: files.map((f) => `+++ b/${f}`).join("\n"),
        bytes: 0,
        truncated: false,
        missingStages: [],
      },
    ],
    priorFindings: [],
    fetchFailures: {},
  };
}

describe("enforceScope — path-scoped violations", () => {
  test("a suggestion naming a reviewed-repo path is dropped", () => {
    const ev = evidenceWithDiff(["lib/studio/manips/EntitySelectorManip.tsx"]);
    const result = enforceScope(
      analysis([
        obs(),
        obs({
          signature: "reviewed-repo-fix",
          suggested_change: "Fix the null deref in lib/studio/manips/EntitySelectorManip.tsx",
        }),
      ]),
      ev,
    );
    assert.strictEqual(result.dropped, 1);
    assert.deepStrictEqual(result.analysis.observations.map((o) => o.signature), [
      "kill-filter.over-reject.no-anchor",
    ]);
    assert.ok(result.violations[0].includes("EntitySelectorManip.tsx"));
  });

  test("a suggestion naming a BOOP path is kept", () => {
    const ev = evidenceWithDiff(["lib/studio/manips/EntitySelectorManip.tsx"]);
    const result = enforceScope(
      analysis([
        obs({
          subsystem: "narrate",
          signature: "narrate.front-run",
          suggested_change: "Have apps/runner/src/lib/kill_filter.ts apply the anchor gate first",
        }),
      ]),
      ev,
    );
    assert.strictEqual(result.dropped, 0);
    assert.strictEqual(result.analysis.observations.length, 1);
  });

  test("a path that is NOT in the reviewed diff is not a violation", () => {
    // The gate only knows about paths the reviewed run actually touched.
    // Flagging every path-looking token would drop legitimate observations
    // about unrelated code the retro inferred.
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(
      analysis([obs({ suggested_change: "Refactor the parser in lib/b/unrelated.ts" })]),
      ev,
    );
    assert.strictEqual(result.dropped, 0);
  });

  test("an observation with empty evidence is dropped at the boundary", () => {
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(analysis([obs({ evidence: [] })]), ev);
    assert.strictEqual(result.dropped, 1);
    assert.strictEqual(result.uncited, 1);
    assert.strictEqual(result.analysis.observations.length, 0);
  });

  test("whitespace-only evidence counts as uncited", () => {
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(analysis([obs({ evidence: ["   ", ""] })]), ev);
    assert.strictEqual(result.uncited, 1);
  });

  test("a run with no diff artifact gates only on citations", () => {
    const ev: RetroEvidence = { ...evidenceWithDiff([]), artifacts: [] };
    const result = enforceScope(
      analysis([
        obs(),
        obs({
          signature: "repo-fix",
          suggested_change: "Fix lib/a.ts:216",
        }),
      ]),
      ev,
    );
    // Without a diff there is nothing to compare against, so nothing is
    // dropped for scope — the citation check still applies.
    assert.strictEqual(result.dropped, 0);
    assert.deepStrictEqual(result.violations, []);
  });

  test("the drop count lands in notes.scope_violations", () => {
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(
      analysis([
        obs(),
        obs({ signature: "bad", suggested_change: "Fix lib/a.ts:10" }),
        obs({ signature: "uncited", evidence: [] }),
      ]),
      ev,
    );
    assert.strictEqual(result.dropped, 2);
    // A guard that never fires is indistinguishable from a guard that is
    // broken, so the count is surfaced rather than swallowed.
    assert.ok(result.analysis.notes.scope_violations.includes("2 observation(s) dropped"));
    assert.ok(result.analysis.notes.scope_violations.includes("1 scope"));
    assert.ok(result.analysis.notes.scope_violations.includes("1 uncited"));
  });

  test("a clean analysis gains no scope_violations note", () => {
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(analysis([obs()]), ev);
    assert.strictEqual(result.analysis.notes.scope_violations, undefined);
  });
});

describe("BOOP-105's honesty clause", () => {
  // The mechanical gate's own admission. If this test ever fails, the gate
  // has become smarter than its documentation claims — which is fine, but
  // then BOOP-105's text needs updating too.
  test("a prose-scoped observation is NOT caught by the mechanical gate", () => {
    const ev = evidenceWithDiff(["lib/studio/manips/EntitySelectorManip.tsx"]);
    const prose = obs({
      subsystem: "narrate",
      signature: "narrate.framing-mismatch",
      claim: "the summary framed the change from the diff rather than the findings ledger",
      evidence: ["summary.json", "findings:posted=13"],
      suggested_change:
        "The summary framing should describe the change rather than the diff; make the narrator read the findings ledger for the TL;DR",
    });
    const result = enforceScope(analysis([prose]), ev);
    assert.deepStrictEqual(result.violations, []);
    assert.strictEqual(result.dropped, 0);
    // It is about the reviewed repo, and no mechanical check can tell.
    // This is exactly why the rubric text — not this file — is the mechanism.
  });

  test("a reviewed-repo path in the CLAIM is not flagged either", () => {
    // Only suggested_change and the boundary check are in scope for the
    // path rule; a claim quoting a location is evidence, not a proposal.
    const ev = evidenceWithDiff(["lib/a.ts"]);
    const result = enforceScope(
      analysis([obs({ claim: "the defect at lib/a.ts:216 went unflagged" })]),
      ev,
    );
    assert.strictEqual(result.dropped, 0);
  });
});