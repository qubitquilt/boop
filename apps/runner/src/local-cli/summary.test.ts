import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFinalSummary,
  hasRepoSkillLoss,
  repoSkillLossFromContext,
  resolveCoverage,
  resolveRunCoverage,
} from "./summary.ts";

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
  // The repository's own skill loss, stated like every other piece
  // of evidence: a caller has to say what it lost.
  repoSkillLoss: { repoSkillDiscoveryFailed: false, repoSkillFilesUnreadable: 0 },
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
      repoSkillLost: false,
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
      repoSkillLost: false,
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
      repoSkillLost: false,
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
      repoSkillLost: false,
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
      repoSkillLost: false,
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
      repoSkillLost: false,
      runCoverage: "partial",
    }),
    "partial",
  );
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "complete",
      repoSkillLost: true,
    }),
    "degraded",
    "a lost repo skill file means the review covered less than complete",
  );
});

test("a lost repo skill file is a degradation the summary names", () => {
  // The 2026-12-04 retro (R2): a run that lost every one of a
  // monorepo's SKILL.md files printed "Coverage: complete". The loss
  // has to be a visible degradation, not a log line (#1405).
  assert.equal(
    hasRepoSkillLoss({
      repoSkillDiscoveryFailed: true,
      repoSkillFilesUnreadable: 0,
    }),
    true,
  );
  assert.equal(
    hasRepoSkillLoss({
      repoSkillDiscoveryFailed: false,
      repoSkillFilesUnreadable: 2,
    }),
    true,
  );
  assert.equal(
    hasRepoSkillLoss({
      repoSkillDiscoveryFailed: false,
      repoSkillFilesUnreadable: 0,
    }),
    false,
    "a repository with no skill files loses nothing",
  );

  const summary = buildFinalSummary({
    ...base,
    repoSkillLoss: {
      repoSkillDiscoveryFailed: true,
      repoSkillFilesUnreadable: 0,
    },
  });
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some((row) => row.label === "Coverage" && row.value === "degraded"),
  );
  assert.ok(
    summary.rows.some(
      (row) => row.label === "Repo skills" && row.value === "discovery failed · 0 loaded",
    ),
    "the summary names the loss",
  );
});

test("a repo skill file the runner could not read is reported too", () => {
  const summary = buildFinalSummary({
    ...base,
    repoSkillLoss: {
      repoSkillDiscoveryFailed: false,
      repoSkillFilesUnreadable: 3,
    },
  });
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some(
      (row) => row.label === "Repo skills" && row.value === "3 file(s) unreadable",
    ),
  );
});

test("a run with no repo skill loss keeps the plain complete row set", () => {
  const summary = buildFinalSummary(base);
  assert.equal(summary.status, "complete");
  assert.equal(
    summary.rows.some((row) => row.label === "Repo skills"),
    false,
    "no loss, no row",
  );
});

test("an empty coverage claim is no claim", () => {
  // One place decides what an empty claim is, so the status and the
  // row cannot read it two ways: an empty claim is no claim, exactly
  // like a missing one.
  const empty = buildFinalSummary({ ...base, coverage: "" });
  const missing = buildFinalSummary({ ...base, coverage: null });
  assert.equal(empty.status, missing.status);
  assert.equal(empty.status, "complete", "no claim and no evidence is not a gap");
  // The row reads the same way in the no-gap case: a run that made no
  // claim says complete, and it says it in the row too.
  for (const summary of [empty, missing]) {
    assert.ok(
      summary.rows.some(
        (row) => row.label === "Coverage" && row.value === "complete",
      ),
    );
  }

  // Next to a gap, though, neither an empty claim nor a missing one
  // can be reported as complete.
  for (const claim of ["", null]) {
    const summary = buildFinalSummary({
      ...base,
      coverage: claim,
      failedExperts: 1,
    });
    assert.equal(summary.status, "degraded");
    assert.ok(
      summary.rows.some(
        (row) => row.label === "Coverage" && row.value === "degraded",
      ),
    );
  }
});

test("the loss is read from the repository context's own fields", () => {
  // The mapping from the runner's repo context to the summary's two
  // fields is the only path between the discovery result and the row
  // that names the loss. Reading a different field (`omitted` is the
  // trap: those files were dropped by a cap on purpose) would restore
  // the ticket symptom silently.
  const context = {
    agentsMd: null,
    skills: [],
    omitted: 5,
    discoveryFailed: true,
    unreadable: 2,
  };
  assert.deepEqual(repoSkillLossFromContext(context), {
    repoSkillDiscoveryFailed: true,
    repoSkillFilesUnreadable: 2,
  });
  assert.deepEqual(
    repoSkillLossFromContext({
      ...context,
      discoveryFailed: false,
      unreadable: 0,
    }),
    {
      repoSkillDiscoveryFailed: false,
      repoSkillFilesUnreadable: 0,
    },
    "a context with nothing lost reports no loss",
  );
  assert.deepEqual(
    repoSkillLossFromContext(null),
    { repoSkillDiscoveryFailed: false, repoSkillFilesUnreadable: 0 },
    "a run that never reached the context lost nothing it can name",
  );
});

test("the coverage claim degrades when a repo skill file was lost", () => {
  // The leg from the runner's repo context to the coverage claim.
  // The end-to-end path (a real context through the real assembly
  // into the real summary) is executed by
  // scripts/review-repo-context.test.ts.
  const context = {
    agentsMd: null,
    skills: [],
    omitted: 0,
    discoveryFailed: true,
    unreadable: 0,
  };
  const failed = resolveRunCoverage({
    gaps: 0,
    failedExperts: 0,
    unanchored: 0,
    classifierDegraded: false,
    runCoverage: "complete",
    repoContext: context,
  });
  assert.equal(failed.coverage, "degraded");
  assert.deepEqual(failed.repoSkillLoss, {
    repoSkillDiscoveryFailed: true,
    repoSkillFilesUnreadable: 0,
  });

  const unreadable = resolveRunCoverage({
    gaps: 0,
    failedExperts: 0,
    unanchored: 0,
    classifierDegraded: false,
    runCoverage: "complete",
    repoContext: { ...context, discoveryFailed: false, unreadable: 2 },
  });
  assert.equal(unreadable.coverage, "degraded");
  assert.equal(unreadable.repoSkillLoss.repoSkillFilesUnreadable, 2);

  const clean = resolveRunCoverage({
    gaps: 0,
    failedExperts: 0,
    unanchored: 0,
    classifierDegraded: false,
    runCoverage: "complete",
    repoContext: { ...context, discoveryFailed: false, unreadable: 0 },
  });
  assert.equal(clean.coverage, "complete", "a repository with no skills loses nothing");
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
