import assert from "node:assert/strict";
import test from "node:test";

import { buildFinalSummary, resolveCoverage } from "./summary.ts";

const base = {
  ok: true,
  confidence: "high",
  verdict: "approved",
  coverage: "complete",
  openBlocking: 0,
  findingsKept: 2,
  findingsRejected: 1,
  inlineCount: 1,
  failedExperts: 0,
  coverageGaps: 0,
  unanchoredFindings: 0,
  warningCount: 0,
  durationMs: 65_000,
  costUsd: 0.0123,
  inputTokens: 1000,
  outputTokens: 200,
  artifactDir: "/tmp/output",
  model: "openrouter/auto",
};

test("local evidence wins over the run's own coverage claim", () => {
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "complete",
    }),
    "complete",
  );
  assert.equal(
    resolveCoverage({
      gaps: 1,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "complete",
    }),
    "degraded",
  );
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 1,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "complete",
    }),
    "degraded",
  );
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 1,
      classifierDegraded: false,
      runCoverage: "complete",
    }),
    "degraded",
  );
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: true,
      runCoverage: "complete",
    }),
    "degraded",
  );
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "partial",
    }),
    "partial",
  );
});

test("a complete review reports its counts and artifact", () => {
  const summary = buildFinalSummary(base);
  assert.equal(summary.status, "complete");
  assert.equal(summary.headline, "approved · high confidence");
  assert.ok(summary.rows.some((row) => row.label === "Status" && row.value === "complete"));
  assert.ok(summary.rows.some((row) => row.value === "2 kept · 1 rejected"));
  assert.ok(summary.rows.some((row) => row.label === "Artifact" && row.value === "/tmp/output"));
});

test("coverage gaps degrade a successful run", () => {
  const summary = buildFinalSummary({
    ...base,
    coverage: "partial",
    coverageGaps: 2,
    failedExperts: 1,
    unanchoredFindings: 3,
  });
  assert.equal(summary.status, "degraded");
  assert.ok(summary.rows.some((row) => row.label === "Coverage" && row.value === "2 gap(s)"));
  assert.ok(summary.rows.some((row) => row.label === "Unanchored" && row.value === "3 finding(s)"));
  assert.ok(summary.rows.some((row) => row.label === "Experts" && row.value === "1 failed"));
});

test("warnings stay visible without flooding the final output", () => {
  const summary = buildFinalSummary({
    ...base,
    warningCount: 1,
    warningMessages: [`pre-existing-gate: ${"x".repeat(500)}`],
  });
  assert.ok(summary.rows.some((row) => row.label === "Warnings" && row.value === "1"));
  assert.ok((summary.warnings[0] || "").length <= 180);
});

test("a thrown or parse-failed run stays failed", () => {
  const summary = buildFinalSummary({
    ...base,
    ok: false,
    verdict: "failed",
  });
  assert.equal(summary.status, "failed");
  assert.equal(summary.headline, "failed · high confidence");
});
