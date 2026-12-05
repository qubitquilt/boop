import assert from "node:assert/strict";
import test from "node:test";

import { loadRepoContext } from "../lib/repo_context.ts";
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
  assert.equal(
    resolveCoverage({
      gaps: 0,
      failedExperts: 0,
      unanchored: 0,
      classifierDegraded: false,
      runCoverage: "complete",
      repoSkillsLost: true,
    }),
    "degraded",
    "a lost repo skill file means the review covered less than complete",
  );
});

test("a lost repo skill file is a degradation the summary names", () => {
  // The 2026-12-04 retro (R2): a run that lost every one of a
  // monorepo's SKILL.md files printed "Coverage: complete". The loss
  // has to be a visible degradation, not a log line (#1405).
  assert.equal(hasRepoSkillLoss({ repoSkillDiscoveryFailed: true }), true);
  assert.equal(hasRepoSkillLoss({ repoSkillFilesUnreadable: 2 }), true);
  assert.equal(
    hasRepoSkillLoss({ repoSkillDiscoveryFailed: false, repoSkillFilesUnreadable: 0 }),
    false,
  );
  assert.equal(
    hasRepoSkillLoss({}),
    false,
    "a repository with no skill files loses nothing",
  );

  const summary = buildFinalSummary({
    ...base,
    repoSkillDiscoveryFailed: true,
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
    repoSkillFilesUnreadable: 3,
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

test("a lost skill file reaches the summary through the real context", async () => {
  // The composition, executed: a repository whose discovery failed
  // travels from loadRepoContext through resolveRunCoverage into the
  // final summary. The ticket's symptom was a run that lost every
  // repo skill file and still printed "Coverage: complete", so this
  // is the assertion that closes it end to end.
  const context = await loadRepoContext(
    {
      readFile: async (p: string) => {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
    },
    async () => {
      throw new Error("stdout maxBuffer length exceeded");
    },
    "/work/repo",
  );
  assert.equal(context.discoveryFailed, true);

  const { coverage, repoSkillLoss } = resolveRunCoverage({
    gaps: 0,
    failedExperts: 0,
    unanchored: 0,
    classifierDegraded: false,
    runCoverage: "complete",
    repoContext: context,
  });
  // The coverage claim degrades on its own: the run reported
  // "complete", and the lost skill file overrode it.
  assert.equal(coverage, "degraded");

  const summary = buildFinalSummary({
    ...base,
    coverage,
    repoSkillDiscoveryFailed: repoSkillLoss.repoSkillDiscoveryFailed,
    repoSkillFilesUnreadable: repoSkillLoss.repoSkillFilesUnreadable,
  });
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some(
      (row) => row.label === "Coverage" && row.value === "degraded",
    ),
  );
  assert.ok(
    summary.rows.some(
      (row) =>
        row.label === "Repo skills" && row.value === "discovery failed · 0 loaded",
    ),
  );
});

test("a skill file the runner could not read reaches the summary too", async () => {
  // The other channel: the discovery worked, and a listed file could
  // not be read. The run knows a skill file is missing from the
  // prompt, so the coverage degrades and the row names the count.
  const context = await loadRepoContext(
    {
      readFile: async (p: string) => {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
    },
    async () => ({
      stdout: ".boop/skills/house-style.md\0",
      stderr: "",
      exitCode: 0,
    }),
    "/work/repo",
  );
  assert.equal(context.discoveryFailed, false);
  assert.equal(context.unreadable, 1);

  const { coverage, repoSkillLoss } = resolveRunCoverage({
    gaps: 0,
    failedExperts: 0,
    unanchored: 0,
    classifierDegraded: false,
    runCoverage: "complete",
    repoContext: context,
  });
  assert.equal(coverage, "degraded");

  const summary = buildFinalSummary({
    ...base,
    coverage,
    repoSkillDiscoveryFailed: repoSkillLoss.repoSkillDiscoveryFailed,
    repoSkillFilesUnreadable: repoSkillLoss.repoSkillFilesUnreadable,
  });
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some(
      (row) =>
        row.label === "Repo skills" && row.value === "1 file(s) unreadable",
    ),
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
