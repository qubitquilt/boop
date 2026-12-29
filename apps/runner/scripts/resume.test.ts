// Tests for crash recovery (scripts/resume.ts).
//
// Contract:
//   - inspectPreviousRun is best-effort: no evidence →
//     hasPreviousRun=false, never throws
//   - applyResume (deterministic) retries exactly the experts
//     that threw, keeps everything else, and rewrites the
//     snapshot so runExperts sees the retry list
//   - applyPartialResume defers to the injected triage call and
//     falls back to the deterministic plan on failure
//   - applyFullWipe removes workdir + output but keeps the
//     parent run dir, and refuses workdir == output

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  inspectPreviousRun,
  applyResume,
  applyPartialResume,
  applyFullWipe,
  clearOutputDir,
  type PreviousRunReport,
} from "./resume.ts";
import type { DispatchSnapshot } from "../src/lib/experts.ts";

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-resume-${prefix}-`));
}

function fixtureSnapshot(overrides: Partial<DispatchSnapshot> = {}): DispatchSnapshot {
  return {
    completed: ["walkthrough-expert", "security", "perf"],
    findings: [
      { id: "f1", expert: "security", title: "xss", body: "b", severity: "high" },
      { id: "f2", expert: "perf", title: "n+1", body: "b", severity: "info" },
    ] as DispatchSnapshot["findings"],
    findingsByExpert: {
      security: [{ id: "f1", expert: "security", title: "xss", body: "b", severity: "high" } as DispatchSnapshot["findings"][number]],
      perf: [{ id: "f2", expert: "perf", title: "n+1", body: "b", severity: "info" } as DispatchSnapshot["findings"][number]],
    },
    lensTelemetry: [
      { lens: "security", model: "m", provider: "p", inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, stepCount: 1 },
      { lens: "perf", model: "m", provider: "p", inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, stepCount: 1 },
    ],
    failed: [{ name: "lint", err: new Error("402 in_flight_budget_exhausted") }],
    ...overrides,
  };
}

async function writeSnapshot(workdir: string, snap: DispatchSnapshot): Promise<void> {
  await fs.mkdir(workdir, { recursive: true });
  // Mirror the production writer's Error-aware replacer
  // (experts.ts writeDispatchSnapshot) so the fixture represents
  // what actually lands on disk after a crash.
  await fs.writeFile(
    path.join(workdir, "expert-progress.json"),
    JSON.stringify(snap, (_k, v) =>
      v instanceof Error
        ? { name: v.name, message: v.message, stack: v.stack }
        : v,
    ),
  );
}

const emptyReport: PreviousRunReport = {
  hasPreviousRun: false,
  snapshot: null,
  failedExperts: [],
  emptyResultExperts: [],
  productiveExperts: [],
  parseFailed: false,
  failureReason: null,
  logTail: [],
};

test("inspectPreviousRun: no previous run → hasPreviousRun=false, no throw", async () => {
  const workdir = await tmpDir("none");
  const output = await tmpDir("none-out");
  const report = await inspectPreviousRun({ workdir, output });
  assert.equal(report.hasPreviousRun, false);
  assert.equal(report.snapshot, null);
  assert.deepEqual(report.failedExperts, []);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("inspectPreviousRun: merges snapshot failures with artifact failures, classifies empty vs productive", async () => {
  const workdir = await tmpDir("merge");
  const output = await tmpDir("merge-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  // The artifact's expert-failures.json adds a failure the
  // snapshot doesn't know about (truncated write scenario).
  await fs.writeFile(
    path.join(output, "expert-failures.json"),
    JSON.stringify([{ name: "narrator-echo", err: "timeout after 900s" }]),
  );
  await fs.writeFile(
    path.join(output, "run.jsonl"),
    Array.from({ length: 60 }, (_, i) => JSON.stringify({ i })).join("\n"),
  );

  const report = await inspectPreviousRun({ workdir, output });
  assert.equal(report.hasPreviousRun, true);
  const failedNames = report.failedExperts.map((f) => f.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(failedNames, ["lint", "narrator-echo"]);
  assert.match(report.failedExperts[0].err, /402/);
  assert.equal(report.logTail.length, 40, "log tail is capped");
  // security + perf have findings + telemetry → productive.
  // walkthrough-expert completed with neither → empty result.
  assert.deepEqual(report.productiveExperts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["perf", "security"]);
  assert.deepEqual(report.emptyResultExperts, ["walkthrough-expert"]);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("inspectPreviousRun reads totals.parseFailed from artifact.manifest.json (BOOP-74) and falls back to the legacy manifest", async () => {
  // The v2 layout: run/pr/totals live in artifact.manifest.json;
  // manifest.json is a pointer. The reader must prefer the new
  // path and still read pre-BOOP-74 artifacts.
  const workdir = await tmpDir("manifest");
  const output = await tmpDir("manifest-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  await fs.writeFile(
    path.join(output, "artifact.manifest.json"),
    JSON.stringify({ schema: "boop-artifact/v2", totals: { parseFailed: true }, run: { failureReason: "narrate parse failed" } }),
  );
  // A stale pointer at the old path must not confuse the reader.
  await fs.writeFile(
    path.join(output, "manifest.json"),
    JSON.stringify({ moved_to: "artifact.manifest.json" }),
  );
  const report = await inspectPreviousRun({ workdir, output });
  assert.equal(report.parseFailed, true);
  assert.equal(report.failureReason, "narrate parse failed");
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });

  // Legacy artifact: totals only at manifest.json.
  const legacyOut = await tmpDir("manifest-legacy");
  await fs.writeFile(
    path.join(legacyOut, "manifest.json"),
    JSON.stringify({ schema: "boop-artifact/v1", totals: { parseFailed: true }, run: { failureReason: "legacy" } }),
  );
  const legacyReport = await inspectPreviousRun({ workdir, output: legacyOut });
  assert.equal(legacyReport.parseFailed, true);
  assert.equal(legacyReport.failureReason, "legacy");
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(legacyOut, { recursive: true, force: true });
});

test("applyResume: retries failed experts only, keeps their findings out of the resumed snapshot", async () => {
  const workdir = await tmpDir("resume");
  const output = await tmpDir("resume-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  const report = await inspectPreviousRun({ workdir, output });

  const plan = await applyResume({ workdir, output }, report);
  assert.equal(plan.mode, "resume");
  assert.deepEqual(plan.rerun, ["lint"]);
  assert.equal(plan.kept.length, 3);

  const resumed = JSON.parse(
    await fs.readFile(path.join(workdir, "expert-progress.json"), "utf8"),
  ) as DispatchSnapshot;
  assert.equal(resumed.completed.includes("lint"), false, "lint struck from completed so runExperts retries it");
  assert.equal(resumed.failed.length, 0, "stale failure entry removed");
  assert.equal(resumed.findings.length, 2, "kept experts' findings carry forward");
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyResume: no snapshot on disk → plan reports reruns but writes nothing", async () => {
  const workdir = await tmpDir("resume-bare");
  const output = await tmpDir("resume-bare-out");
  const report = {
    ...emptyReport,
    failedExperts: [{ name: "security", err: "boom" }],
  };
  const plan = await applyResume({ workdir, output }, report);
  assert.deepEqual(plan.rerun, ["security"]);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyPartialResume: triage decides the rerun set, names filtered to known experts", async () => {
  const workdir = await tmpDir("partial");
  const output = await tmpDir("partial-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  const report = await inspectPreviousRun({ workdir, output });

  const calls: Array<{ prompt: string; deps: Record<string, unknown> }> = [];
  const plan = await applyPartialResume({ workdir, output }, report, {
    model: "test/model",
    env: { OPENROUTER_API_KEY: "k" },
    call: async (prompt, deps) => {
      calls.push({ prompt, deps: deps as Record<string, unknown> });
      return {
        text: JSON.stringify({
          rerun: ["lint", "not-a-real-expert", "walkthrough-expert"],
          notes: "lint threw a budget error; walkthrough returned nothing useful",
        }),
      };
    },
  });

  assert.equal(plan.mode, "partial");
  assert.deepEqual(plan.rerun.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["lint", "walkthrough-expert"], "unknown names dropped, empty-result expert re-run at triage discretion");
  assert.match(plan.notes ?? "", /budget error/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /failedExperts/);

  const resumed = JSON.parse(
    await fs.readFile(path.join(workdir, "expert-progress.json"), "utf8"),
  ) as DispatchSnapshot;
  assert.equal(resumed.completed.includes("lint"), false);
  assert.equal(resumed.completed.includes("walkthrough-expert"), false);
  assert.equal(resumed.completed.includes("security"), true);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyPartialResume: triage keeping a known-failed expert honours the choice and leaves the snapshot untouched", async () => {
  const workdir = await tmpDir("keep");
  const output = await tmpDir("keep-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  const report = await inspectPreviousRun({ workdir, output });

  const plan = await applyPartialResume({ workdir, output }, report, {
    model: "test/model",
    env: { OPENROUTER_API_KEY: "k" },
    call: async () => ({ text: JSON.stringify({ rerun: [], notes: "budget exhaustion is platform-wide; retrying wastes spend" }) }),
  });
  assert.deepEqual(plan.rerun, []);
  const raw = JSON.parse(
    await fs.readFile(path.join(workdir, "expert-progress.json"), "utf8"),
  ) as DispatchSnapshot;
  // Semantic equality: the Error-aware snapshot replacer
  // flattens the fixture's Error instance, so a deepEqual
  // against the in-memory fixture can't match. What matters is
  // that the file still lists lint as failed + everyone as
  // completed, so runExperts skips them and the artifact
  // reports the failure.
  assert.deepEqual(raw.completed, ["walkthrough-expert", "security", "perf"]);
  assert.equal(raw.failed.length, 1);
  assert.equal(raw.failed[0].name, "lint");
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyPartialResume: bad triage JSON falls back to deterministic resume", async () => {
  const workdir = await tmpDir("fallback");
  const output = await tmpDir("fallback-out");
  await writeSnapshot(workdir, fixtureSnapshot());
  const report = await inspectPreviousRun({ workdir, output });

  const plan = await applyPartialResume({ workdir, output }, report, {
    model: "test/model",
    env: { OPENROUTER_API_KEY: "k" },
    call: async () => ({ text: "I think we should rerun lint." }),
  });
  assert.equal(plan.mode, "partial");
  assert.deepEqual(plan.rerun, ["lint"], "deterministic fallback");
  assert.match(plan.notes ?? "", /fell back to deterministic resume/);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyPartialResume: no snapshot → pure deterministic fallback, no call", async () => {
  const workdir = await tmpDir("nosnap");
  const output = await tmpDir("nosnap-out");
  let called = 0;
  const plan = await applyPartialResume(
    { workdir, output },
    { ...emptyReport, failedExperts: [{ name: "x", err: "e" }] },
    {
      model: "test/model",
      env: { OPENROUTER_API_KEY: "k" },
      call: async () => {
        called++;
        return { text: "{}" };
      },
    },
  );
  assert.equal(called, 0);
  assert.deepEqual(plan.rerun, ["x"]);
  await fs.rm(workdir, { recursive: true, force: true });
  await fs.rm(output, { recursive: true, force: true });
});

test("applyFullWipe: removes workdir + output, keeps the parent run dir and siblings", async () => {
  const runDir = await tmpDir("run");
  const workdir = path.join(runDir, "workdir");
  const output = path.join(runDir, "output");
  const sibling = path.join(runDir, "keep-me.txt");
  await fs.mkdir(workdir, { recursive: true });
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(workdir, "expert-progress.json"), "{}");
  await fs.writeFile(sibling, "still here");

  await applyFullWipe({ workdir, output });
  assert.equal(await fs.stat(runDir).then(() => true).catch(() => false), true);
  assert.equal(await fs.stat(workdir).then(() => true).catch(() => false), false);
  assert.equal(await fs.stat(output).then(() => true).catch(() => false), false);
  assert.equal(await fs.readFile(sibling, "utf8"), "still here");
  await fs.rm(runDir, { recursive: true, force: true });
});

test("applyFullWipe: refuses workdir == output", async () => {
  const same = await tmpDir("same");
  await assert.rejects(
    () => applyFullWipe({ workdir: same, output: same }),
    /refusing to wipe/,
  );
  await fs.rm(same, { recursive: true, force: true });
});

test("clearOutputDir: empty and recreates output, then is idempotent", async () => {
  const output = await tmpDir("clear");
  await fs.writeFile(path.join(output, "stale.md"), "old run");
  await clearOutputDir(output);
  assert.deepEqual(await fs.readdir(output), []);
  await clearOutputDir(output);
  assert.deepEqual(await fs.readdir(output), []);
  await fs.rm(output, { recursive: true, force: true });
});
