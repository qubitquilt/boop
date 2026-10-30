// Tests for the local bench loop's pure helpers (BOOP-384): the arg
// parser, the corpus selection, the directory layout, and the
// per-entry RB_* env synthesis. The git orchestration and the
// pipeline itself are not exercised here — the loop needs network and
// an API key; the unit surface is everything a wrong value could
// silently corrupt.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  benchLoopPaths,
  buildBenchEnvForEntry,
  CORPUS_FILES,
  dedupeEntries,
  mirrorRemote,
  parseBenchArgs,
  selectEntries,
  spawnAdapter,
  upstreamRemote,
  type CorpusEntry,
} from "./bench-local.ts";

const ENTRY: CorpusEntry = {
  repo: "https://github.com/PierreJanineh/TechDebtMCP",
  pr_number: 135,
  base: "ea0385c7349bbaee04456c57bf0ec3f217d63532",
  head: "16a54f0f85a9091f220418850eac6b4122782be5",
  nwo: "PierreJanineh/TechDebtMCP",
  title: "t",
  body: "b",
};

// --- parseBenchArgs ---------------------------------------------------------

test("parseBenchArgs defaults to the test set with no flags", () => {
  assert.deepEqual(parseBenchArgs(["node", "bench-local.ts"]), {
    set: "test",
    prIndices: [],
    out: null,
    model: null,
    concurrency: 1,
    force: false,
    help: false,
  });
});

test("parseBenchArgs reads --set, --pr (repeatable), --out, --model, --concurrency and --force", () => {
  const args = parseBenchArgs([
    "node", "bench-local.ts",
    "--set", "full",
    "--pr", "3", "--pr", "7",
    "--out", "/tmp/runs/a",
    "--model", "vendor/model",
    "--concurrency", "5",
    "--force",
  ]);
  assert.equal(args.set, "full");
  assert.deepEqual(args.prIndices, [3, 7]);
  assert.equal(args.out, "/tmp/runs/a");
  assert.equal(args.model, "vendor/model");
  assert.equal(args.concurrency, 5);
  assert.equal(args.force, true);
});

test("parseBenchArgs dedupes repeated --pr indices in first-occurrence order", () => {
  assert.deepEqual(parseBenchArgs(["node", "x", "--pr", "3", "--pr", "7", "--pr", "3"]).prIndices, [3, 7]);
});

test("parseBenchArgs rejects a bad --concurrency", () => {
  assert.throws(() => parseBenchArgs(["node", "x", "--concurrency", "0"]), /--concurrency expects a positive integer/);
  assert.throws(() => parseBenchArgs(["node", "x", "--concurrency", "-3"]), /--concurrency expects a positive integer/);
  assert.throws(() => parseBenchArgs(["node", "x", "--concurrency", "2.5"]), /--concurrency expects a positive integer/);
  assert.throws(() => parseBenchArgs(["node", "x", "--concurrency", "lots"]), /--concurrency expects a positive integer/);
  assert.throws(() => parseBenchArgs(["node", "x", "--concurrency"]), /--concurrency expects a positive integer/);
});

test("parseBenchArgs rejects an unknown set, an unknown flag, and a bad --pr", () => {
  assert.throws(() => parseBenchArgs(["node", "x", "--set", "everything"]), /unknown --set/);
  assert.throws(() => parseBenchArgs(["node", "x", "--wat"]), /unknown flag/);
  assert.throws(() => parseBenchArgs(["node", "x", "--pr", "nope"]), /--pr expects a corpus index/);
  assert.throws(() => parseBenchArgs(["node", "x", "--pr", "-1"]), /--pr expects a corpus index/);
});

// --- selectEntries ------------------------------------------------------------

test("selectEntries returns the whole set when no --pr was given", () => {
  assert.deepEqual(selectEntries([ENTRY, { ...ENTRY, pr_number: 2 }], []), [ENTRY, { ...ENTRY, pr_number: 2 }]);
});

test("selectEntries picks by 0-based index and rejects out-of-range indices", () => {
  const entries = [ENTRY, { ...ENTRY, pr_number: 2 }, { ...ENTRY, pr_number: 3 }];
  assert.deepEqual(selectEntries(entries, [2, 0]), [entries[2], entries[0]]);
  assert.throws(() => selectEntries(entries, [9]), /out of range/);
});

// --- remotes ------------------------------------------------------------------

test("the mirror and upstream remotes follow try-agent.sh's URL shapes", () => {
  assert.equal(mirrorRemote("review-bench", "PierreJanineh/TechDebtMCP"), "https://github.com/review-bench/PierreJanineh_TechDebtMCP.git");
  assert.equal(upstreamRemote("PierreJanineh/TechDebtMCP"), "https://github.com/PierreJanineh/TechDebtMCP.git");
  assert.equal(CORPUS_FILES.test, "corpus/test/test.json");
  assert.equal(CORPUS_FILES.full, "corpus/manifest.json");
});

// --- benchLoopPaths --------------------------------------------------------------

test("benchLoopPaths lays the loop out under $BOOP_HOME with a per-run findings dir", () => {
  const paths = benchLoopPaths({}, null, "20261029-120000", "/home/u/.boop");
  assert.equal(paths.corpusDir, "/home/u/.boop/bench/corpus");
  assert.equal(paths.reposDir, "/home/u/.boop/bench/repos");
  assert.equal(paths.workDir, "/home/u/.boop/bench/work");
  assert.equal(paths.skillsMount, "/home/u/.boop/bench/skills-mnt");
  assert.equal(paths.outDir, "/home/u/.boop/bench/findings/20261029-120000");
});

test("benchLoopPaths honors an explicit --out, expanding a leading ~/", () => {
  assert.equal(benchLoopPaths({}, "/tmp/runs/a", "s", "/home/u/.boop").outDir, "/tmp/runs/a");
  assert.equal(benchLoopPaths({}, "~/runs/a", "s", "/home/u/.boop").outDir, "/home/u/.boop/runs/a");
});

// --- buildBenchEnvForEntry ------------------------------------------------------

test("buildBenchEnvForEntry synthesizes the adapter's RB_* env for one entry", () => {
  const env = buildBenchEnvForEntry({
    entry: ENTRY,
    worktreeDir: "/work/repo",
    prJsonPath: "/work/pr/pr.json",
    outPath: "/work/out/findings.json",
    skillsMount: "/boop/bench/skills-mnt",
    model: "vendor/model",
    baseEnv: { OPENROUTER_API_KEY: "bench-test-key" },
  });
  assert.equal(env.RB_NWO, "PierreJanineh/TechDebtMCP");
  assert.equal(env.RB_PR_NUMBER, "135");
  assert.equal(env.RB_BASE, ENTRY.base);
  assert.equal(env.RB_HEAD, ENTRY.head);
  assert.equal(env.RB_AGENT, "boop");
  assert.equal(env.RB_OUT, "/work/out/findings.json");
  assert.equal(env.RB_REPO, "/work/repo");
  assert.equal(env.RB_PR_JSON, "/work/pr/pr.json");
  assert.equal(env.BOOP_CONFIG_SRC, "/boop/bench/skills-mnt");
  assert.equal(env.RB_CONFIG_MODEL, "vendor/model");
  // The staged key file is per pull request — concurrent runs must
  // not share the adapter's default fixed temp path.
  assert.equal(env.BOOP_BENCH_KEY_PATH, "/work/pr/openrouter-key");
  // The operator's env rides along — the adapter stages the key from
  // it; proxy vars reach the model call.
  assert.equal(env.OPENROUTER_API_KEY, "bench-test-key");
});

test("buildBenchEnvForEntry leaves the model unset when none was chosen", () => {
  const env = buildBenchEnvForEntry({
    entry: ENTRY,
    worktreeDir: "/work/repo",
    prJsonPath: "/work/pr/pr.json",
    outPath: "/work/out/findings.json",
    skillsMount: "/m",
    model: null,
    baseEnv: {},
  });
  assert.equal(env.RB_CONFIG_MODEL, undefined);
});

// --- dedupeEntries ----------------------------------------------------------------

test("dedupeEntries keeps one entry per findings key, first occurrence first", () => {
  const duplicate: CorpusEntry = { ...ENTRY, title: "same PR listed twice" };
  const other: CorpusEntry = { ...ENTRY, pr_number: 136, head: "b".repeat(40) };
  const deduped = dedupeEntries([ENTRY, duplicate, other, ENTRY]);
  assert.deepEqual(deduped, [ENTRY, other]);
});

test("dedupeEntries keeps entries that differ only by head (force-pushed updates)", () => {
  const a: CorpusEntry = { ...ENTRY, head: "a".repeat(40) };
  const b: CorpusEntry = { ...ENTRY, head: "b".repeat(40) };
  assert.deepEqual(dedupeEntries([a, b]), [a, b]);
});

// --- spawnAdapter -------------------------------------------------------------------

test("spawnAdapter resolves when the child exits 0 and rejects with the code otherwise", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-spawn-"));
  try {
    const okScript = path.join(dir, "ok.js");
    await fs.writeFile(okScript, "process.exit(0)\n");
    await spawnAdapter(process.env, okScript);

    const failScript = path.join(dir, "fail.js");
    await fs.writeFile(failScript, "console.error('child says why');\nprocess.exit(3);\n");
    await assert.rejects(spawnAdapter(process.env, failScript), /bench-adapter exited 3/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
