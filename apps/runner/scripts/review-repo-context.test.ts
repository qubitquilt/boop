// The repository context's loss must reach the local final summary.
//
// The symptom #1405 was filed for: a run that lost every one of a
// monorepo's SKILL.md files still printed "Coverage: complete". The
// leg from the runner's repo context to that row is the production
// assembly, `buildFinalSummaryInput`, so this test runs the real
// thing: a real context from loadRepoContext, through the real
// assembly, into the real summary.
//
// What a test cannot reach is main() itself, so one guard stays: the
// script must build its summary input through the shared assembly, and
// must hand it the runner's own repo context.

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadRepoContext } from "../src/lib/repo_context.ts";
import { buildFinalSummary } from "../src/local-cli/summary.ts";
import { buildFinalSummaryInput } from "./review.ts";

const run = {
  ok: true,
  confidence: "high",
  verdict: "approved",
  runCoverage: "complete",
  openBlocking: 0,
  findingsKept: 2,
  findingsRejected: 1,
  inlineCount: 1,
  failedExperts: 0,
  coverageGaps: 0,
  unanchoredFindings: 0,
  classifierDegraded: false,
  warnings: [],
  durationMs: 1_000,
  costUsd: 0.01,
  inputTokens: 10,
  outputTokens: 5,
  artifactDir: "/tmp/out",
  model: "openrouter/auto",
};

// A repository whose discovery query failed: the whole-repo listing
// overflowed the exec buffer, exactly the symptom the ticket names.
async function failedDiscovery() {
  return loadRepoContext(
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
}

// A repository whose discovery worked, but whose listed skill file
// could not be read.
async function unreadableSkill() {
  return loadRepoContext(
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
}

test("a failed discovery reaches the summary through the real assembly", async () => {
  const context = await failedDiscovery();
  assert.equal(context.discoveryFailed, true);

  const input = buildFinalSummaryInput({ ...run, repoContext: context });
  // The run claimed "complete". The loss overrides the claim.
  assert.equal(input.coverage, "degraded");
  assert.deepEqual(input.repoSkillLoss, {
    repoSkillDiscoveryFailed: true,
    repoSkillFilesUnreadable: 0,
  });

  const summary = buildFinalSummary(input);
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
  const context = await unreadableSkill();
  assert.equal(context.discoveryFailed, false);
  assert.equal(context.unreadable, 1);

  const input = buildFinalSummaryInput({ ...run, repoContext: context });
  assert.equal(input.coverage, "degraded");
  assert.deepEqual(input.repoSkillLoss, {
    repoSkillDiscoveryFailed: false,
    repoSkillFilesUnreadable: 1,
  });

  const summary = buildFinalSummary(input);
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some(
      (row) =>
        row.label === "Repo skills" && row.value === "1 file(s) unreadable",
    ),
  );
});

test("the run's own claim does not survive a lost skill file", async () => {
  // The summary's own handling, not the coverage the assembly
  // resolved: a summary built with the run's "complete" claim and the
  // loss fields must still read degraded.
  const context = await failedDiscovery();
  const input = buildFinalSummaryInput({ ...run, repoContext: context });
  const summary = buildFinalSummary({ ...input, coverage: "complete" });
  assert.equal(summary.status, "degraded");
  assert.ok(
    summary.rows.some(
      (row) => row.label === "Coverage" && row.value === "degraded",
    ),
  );
});

test("a repository with no skill files is not a degradation", async () => {
  const context = await loadRepoContext(
    {
      readFile: async (p: string) => {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
    },
    async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    "/work/repo",
  );
  const input = buildFinalSummaryInput({ ...run, repoContext: context });
  assert.equal(input.coverage, "complete");
  assert.deepEqual(input.repoSkillLoss, {
    repoSkillDiscoveryFailed: false,
    repoSkillFilesUnreadable: 0,
  });
  const summary = buildFinalSummary(input);
  assert.equal(summary.status, "complete");
  assert.equal(
    summary.rows.some((row) => row.label === "Repo skills"),
    false,
  );
});

test("review.ts builds its summary input through the shared assembly", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const review = readFileSync(path.join(here, "review.ts"), "utf8");
  assert.match(
    review,
    /const finalSummaryInput = buildFinalSummaryInput\(\{/,
    "the script must build the summary input through the shared assembly",
  );
  assert.match(
    review,
    /repoContext:\s*finalState\?\.repoContext,/,
    "the assembly must receive the runner's own repo context",
  );
  assert.match(
    review,
    /\n\s+repoSkillLoss,\n/,
    "the loss must reach the summary input as the object it is",
  );
});
