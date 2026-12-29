// Tests for the local bench loop (BOOP-384): the pure helpers (arg
// parser, corpus selection, directory layout, per-entry RB_* env), the
// adapter subprocess boundary, and the pool-plus-per-store-lock
// composition with injected git steps and a stubbed adapter script.
// Real git, network, and the pipeline itself are not exercised here —
// those need a corpus checkout and an API key.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { findingsKey } from "../src/bench-findings.ts";
import {
  adapterKillDeadlineMs,
  armAdapterDeadline,
  benchLoopPaths,
  buildBenchEnvForEntry,
  CORPUS_FILES,
  dedupeEntries,
  formatUtcRunStamp,
  mirrorRemote,
  parseBenchArgs,
  runBenchEntries,
  selectEntries,
  spawnAdapter,
  upstreamRemote,
  type BenchGitDeps,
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
    usageOut: null,
    model: null,
    concurrency: 1,
    force: false,
    replay: null,
    help: false,
  });
});

test("parseBenchArgs reads --replay and rejects an empty value", () => {
  assert.equal(
    parseBenchArgs(["node", "x", "--replay", "/runs/recording"]).replay,
    "/runs/recording",
  );
  assert.throws(() => parseBenchArgs(["node", "x", "--replay"]), /--replay expects/);
  assert.throws(() => parseBenchArgs(["node", "x", "--replay", "  "]), /--replay expects/);
});

test("parseBenchArgs reads --set, --pr (repeatable), --out, --usage-out, --model, --concurrency and --force", () => {
  const args = parseBenchArgs([
    "node", "bench-local.ts",
    "--set", "full",
    "--pr", "3", "--pr", "7",
    "--out", "/tmp/runs/a",
    "--usage-out", "/tmp/runs/a-usage",
    "--model", "vendor/model",
    "--concurrency", "5",
    "--force",
  ]);
  assert.equal(args.set, "full");
  assert.deepEqual(args.prIndices, [3, 7]);
  assert.equal(args.out, "/tmp/runs/a");
  assert.equal(args.usageOut, "/tmp/runs/a-usage");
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

// --- formatUtcRunStamp ----------------------------------------------------------

test("formatUtcRunStamp uses UTC fields when local getters disagree", () => {
  const date = new Date("2026-11-02T15:05:55-08:00");
  // Simulate a host timezone with local fields different from UTC. This
  // makes the regression detectable even when the test host itself is UTC.
  date.getFullYear = () => 2025;
  date.getMonth = () => 0;
  date.getDate = () => 1;
  date.getHours = () => 15;
  date.getMinutes = () => 5;
  date.getSeconds = () => 55;
  assert.equal(formatUtcRunStamp(date), "20261102-230555");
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readFailureFileOrNull(readFile: () => Promise<string>): Promise<string | null> {
  try {
    return await readFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForText(file: string, timeoutMs: number): Promise<string> {
  const deadlineAt = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fs.readFile(file, "utf8");
    } catch (err) {
      if (Date.now() >= deadlineAt) throw err;
      await sleep(10);
    }
  }
}

test("adapterKillDeadlineMs sits above the adapter's wall-clock budget", () => {
  assert.equal(adapterKillDeadlineMs({ BOOP_BENCH_WALL_CLOCK_MS: "60000" }), 120_000);
  assert.equal(adapterKillDeadlineMs({}), 26 * 60 * 1000);
  // An unparseable budget is the child's own error; the parent still
  // holds a bound rather than disabling the backstop.
  assert.equal(adapterKillDeadlineMs({ BOOP_BENCH_WALL_CLOCK_MS: "nope" }), 26 * 60 * 1000);
});

test("spawnAdapter kills a wedged child past its deadline", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-deadline-"));
  let pid = 0;
  try {
    const wedgedScript = path.join(dir, "wedged.cjs");
    const pidFile = path.join(dir, "wedged.pid");
    await fs.writeFile(
      wedgedScript,
      `const fs = require("node:fs");
fs.writeFileSync(process.env.CHILD_PID_FILE, String(process.pid));
const until = Date.now() + 60_000;
while (Date.now() < until) {}
`,
    );
    // The kill deadline starts at spawn — that is spawnAdapter's
    // contract (production passes the budget plus a margin from spawn),
    // so the deadline CANNOT start after readiness without testing a
    // different function. A cold node start on a loaded runner can
    // instead outrun the 2s deadline and be killed before the fixture
    // reports itself; startup is not the variable under test, so such
    // an attempt is DISCARDED and retried rather than failed. Three
    // cold starts past 2s in a row would be a runner pathology, not a
    // flake to paper over with a longer wait.
    for (let attempt = 1; attempt <= 3 && pid === 0; attempt += 1) {
      await fs.rm(pidFile, { force: true });
      const outcome = spawnAdapter(
        { ...process.env, CHILD_PID_FILE: pidFile },
        wedgedScript,
        2000,
      ).then(
        () => "resolved" as const,
        (error: unknown) => error,
      );
      const raced = await Promise.race([
        waitForText(pidFile, 20_000).then((text) => ({ kind: "pid" as const, pid: Number(text) })),
        outcome.then((result) => ({ kind: "killed" as const, result })),
      ]);
      if (raced.kind !== "pid" || !Number.isInteger(raced.pid) || raced.pid <= 0) {
        // The child never reported itself: killed mid-startup. Await
        // the settled outcome so nothing dangles, then retry.
        await outcome;
        continue;
      }
      pid = raced.pid;
      // The child reports its PID before it blocks, so the failure
      // path can stop a wedged fixture instead of waiting out its busy
      // loop. The deadline (2s from spawn) kills it while it wedges.
      try {
        const result = await Promise.race([
          outcome,
          sleep(5000).then(() => "timeout" as const),
        ]);
        assert.notEqual(result, "timeout", "the deadline did not stop the child");
        assert.ok(result instanceof Error, "the child must fail on the deadline");
        assert.match(result.message, /deadline/);
        for (let i = 0; i < 100 && isRunning(pid); i += 1) await sleep(20);
        assert.equal(isRunning(pid), false, "the blocked child must be killed");
      } finally {
        if (isRunning(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
        await outcome;
      }
    }
    assert.ok(pid > 0, "the fixture reported its pid within three attempts");
  } finally {
    if (pid > 0 && isRunning(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a valid budget above Node's timer cap does not fire immediately", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-long-deadline-"));
  try {
    const quickScript = path.join(dir, "quick.cjs");
    await fs.writeFile(
      quickScript,
      "setTimeout(() => process.exit(0), 300);\n",
    );
    const started = Date.now();
    await spawnAdapter(
      { ...process.env, BOOP_BENCH_WALL_CLOCK_MS: "3000000000" },
      quickScript,
    );
    assert.ok(Date.now() - started >= 200, "the child was killed before its own exit");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("armAdapterDeadline re-arms long delays in capped slices", () => {
  type TimerCallback = Parameters<typeof setTimeout>[0];
  const timers: { callback: TimerCallback; delay: number }[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  globalThis.setTimeout = ((callback: TimerCallback, delay?: number) => {
    timers.push({ callback, delay: delay ?? 0 });
    return {} as NodeJS.Timeout;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = (() => {}) as typeof globalThis.clearTimeout;

  const firedAt: number[] = [];
  let cancel: (() => void) | undefined;
  try {
    cancel = armAdapterDeadline(120, () => firedAt.push(now - 1_000), 20);
    assert.deepEqual(timers.map((timer) => timer.delay), [20]);

    for (let elapsed = 0; elapsed < 120; elapsed += 20) {
      const timer = timers.shift();
      assert.ok(timer, `expected a timer for the ${elapsed}ms slice`);
      assert.equal(timer.delay, 20, "each timer must respect the slice cap");
      now += timer.delay;
      timer.callback();

      if (elapsed < 100) {
        assert.deepEqual(firedAt, [], "must not fire before the full delay");
        assert.equal(timers.length, 1, "the next capped slice must be armed");
      }
    }

    assert.deepEqual(firedAt, [120], "must fire once after the full delay");
    assert.equal(timers.length, 0, "no timer should remain queued after the deadline");
  } finally {
    cancel?.();
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    Date.now = originalNow;
  }
});

test("armAdapterDeadline rejects invalid timer slice sizes", () => {
  for (const maxDelayMs of [0, -1, Number.NaN, Infinity, -Infinity, 2_147_483_648]) {
    assert.throws(
      () => armAdapterDeadline(120, () => {}, maxDelayMs),
      { name: "RangeError" },
    );
  }
});

test("failure-file reads rethrow errors other than ENOENT", async () => {
  const readError = Object.assign(new Error("permission denied"), { code: "EIO" });
  await assert.rejects(
    readFailureFileOrNull(async () => {
      throw readError;
    }),
    (error) => error === readError,
  );
});

const REAP_MODES = [
  { label: "exit", code: 0, mode: "exit", signal: "" },
  { label: "SIGINT", code: 130, mode: "signal", signal: "SIGINT" },
  { label: "SIGTERM", code: 143, mode: "signal", signal: "SIGTERM" },
] as const;

for (const reapMode of REAP_MODES) {
  test(`a parent ${reapMode.label} reaps an in-flight adapter child`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-reap-"));
    let pid = 0;
    try {
      const childScript = path.join(dir, "child.cjs");
      const pidFile = path.join(dir, "child.pid");
      const heartbeatFile = path.join(dir, "child.heartbeat");
      const failureFile = path.join(dir, "adapter.failure");
      await fs.writeFile(
        childScript,
        `const fs = require("node:fs");
let beat = 0;
const writeBeat = () => fs.writeFileSync(process.env.CHILD_HEARTBEAT_FILE, String(beat++));
writeBeat();
fs.writeFileSync(process.env.CHILD_PID_FILE, String(process.pid));
setInterval(writeBeat, 25);
`,
      );

      const benchLocal = new URL("./bench-local.ts", import.meta.url).href;
      const parentScript = path.join(dir, "parent.mjs");
      await fs.writeFile(
        parentScript,
        `import fs from "node:fs";
import { spawnAdapter } from ${JSON.stringify(benchLocal)};
let failed = false;
spawnAdapter({ ...process.env }, process.env.CHILD_SCRIPT, 60_000).catch((err) => {
  failed = true;
  fs.writeFileSync(process.env.ADAPTER_FAILURE_FILE, String(err));
});
for (let i = 0; i < 200 && !failed && !fs.existsSync(process.env.CHILD_PID_FILE); i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
await new Promise((resolve) => setTimeout(resolve, 50));
if (failed) process.exit(2);
if (process.env.REAP_MODE === "signal") {
  process.kill(process.pid, process.env.REAP_SIGNAL);
} else {
  process.exit(0);
}
`,
      );

      const parent = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", parentScript],
        {
          env: {
            ...process.env,
            CHILD_SCRIPT: childScript,
            CHILD_PID_FILE: pidFile,
            CHILD_HEARTBEAT_FILE: heartbeatFile,
            ADAPTER_FAILURE_FILE: failureFile,
            REAP_MODE: reapMode.mode,
            REAP_SIGNAL: reapMode.signal,
          },
          stdio: ["ignore", "ignore", "ignore"],
        },
      );
      const parentCode = await new Promise<number | null>((resolve, reject) => {
        parent.once("error", reject);
        parent.once("close", (code) => resolve(code));
      });
      assert.equal(parentCode, reapMode.code);
      const adapterFailure = await readFailureFileOrNull(() =>
        fs.readFile(failureFile, "utf8"),
      );
      assert.equal(
        adapterFailure,
        null,
        "spawnAdapter failed before the parent exit was tested",
      );

      pid = Number(await fs.readFile(pidFile, "utf8"));
      assert.ok(Number.isInteger(pid) && pid > 0, "the child must report its pid");
      // A killed child can sit as a zombie until PID 1 reaps it; a
      // heartbeat that stops advancing proves it is no longer running.
      const beatAtExit = await fs.readFile(heartbeatFile, "utf8");
      await sleep(250);
      assert.equal(
        await fs.readFile(heartbeatFile, "utf8"),
        beatAtExit,
        "the adapter child must not keep running after its parent exits",
      );
    } finally {
      if (pid > 0 && isRunning(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

test("runBenchEntries serializes each store's git phase and lets another store proceed", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-pool-"));
  try {
    const reposDir = path.join(dir, "repos");
    const workDir = path.join(dir, "work");
    const outDir = path.join(dir, "out");
    const skillsMount = path.join(dir, "skills");
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const entries: CorpusEntry[] = [
      { ...ENTRY, nwo: "org/shared", repo: "https://github.com/org/shared", pr_number: 1, head: "a".repeat(40) },
      { ...ENTRY, nwo: "org/shared", repo: "https://github.com/org/shared", pr_number: 2, head: "b".repeat(40) },
      { ...ENTRY, nwo: "org/other", repo: "https://github.com/org/other", pr_number: 3, head: "c".repeat(40) },
    ];
    const sharedStore = path.join(reposDir, "org_shared");
    const otherStore = path.join(reposDir, "org_other");

    const storeState = new Map<string, { inFlight: number; peak: number }>();
    const inFlightStores = new Set<string>();
    let crossStoreOverlap = false;
    const track = async (storeDir: string, body: () => Promise<void>): Promise<void> => {
      let state = storeState.get(storeDir);
      if (!state) {
        state = { inFlight: 0, peak: 0 };
        storeState.set(storeDir, state);
      }
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      inFlightStores.add(storeDir);
      if (inFlightStores.size > 1) crossStoreOverlap = true;
      try {
        await body();
      } finally {
        state.inFlight -= 1;
        inFlightStores.delete(storeDir);
      }
    };

    const headByWorktree = new Map<string, string>();
    const git: BenchGitDeps = {
      ensureSharedRepo: (_remote, storeDir) => track(storeDir, () => sleep(10)),
      ensureCommits: (storeDir) => track(storeDir, () => sleep(10)),
      addWorktree: async (storeDir, head, worktreeDir) => {
        headByWorktree.set(worktreeDir, head);
        await fs.mkdir(path.dirname(worktreeDir), { recursive: true });
        await track(storeDir, () => sleep(10));
      },
      headOf: async (worktreeDir) => headByWorktree.get(worktreeDir) ?? "",
    };

    const adapterScript = path.join(dir, "adapter.cjs");
    await fs.writeFile(
      adapterScript,
      `const fs = require("node:fs");
const file = {
  pr: {
    repo: "https://github.com/" + process.env.RB_NWO,
    pr_number: Number(process.env.RB_PR_NUMBER),
    base: process.env.RB_BASE,
    head: process.env.RB_HEAD,
  },
  agent: process.env.RB_AGENT,
  findings: [],
};
fs.writeFileSync(process.env.RB_OUT, JSON.stringify(file) + "\\n");
`,
    );

    const errors: string[] = [];
    const summary = await runBenchEntries({
      entries,
      paths: { reposDir, workDir, outDir, skillsMount },
      concurrency: 3,
      force: false,
      model: null,
      baseEnv: {},
      git,
      adapterScriptPath: adapterScript,
      log: () => {},
      errorLog: (line) => errors.push(line),
    });

    assert.deepEqual(summary, { passed: 3, failed: 0, skipped: 0 }, errors.join("\n"));
    assert.equal(
      storeState.get(sharedStore)?.peak,
      1,
      "two entries of one repository must not overlap in its store",
    );
    assert.equal(storeState.get(otherStore)?.peak, 1);
    assert.equal(
      crossStoreOverlap,
      true,
      "a different repository must not wait for the shared store's lock",
    );
    for (const entry of entries) {
      const key = findingsKey(entry.nwo, entry.pr_number, entry.head);
      await fs.access(path.join(outDir, `${key}.json`));
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runBenchEntries hands each pull request its recording and the replay adapter", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-replay-"));
  try {
    const reposDir = path.join(dir, "repos");
    const workDir = path.join(dir, "work");
    const outDir = path.join(dir, "out");
    const skillsMount = path.join(dir, "skills");
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });
    const key = findingsKey(ENTRY.nwo, ENTRY.pr_number, ENTRY.head);
    const replayRoot = path.join(dir, "replay");
    const recording = path.join(replayRoot, key);
    await fs.mkdir(recording, { recursive: true });

    const headByWorktree = new Map<string, string>();
    const git: BenchGitDeps = {
      ensureSharedRepo: async () => {},
      ensureCommits: async () => {},
      addWorktree: async (_store, head, worktreeDir) => {
        headByWorktree.set(worktreeDir, head);
        await fs.mkdir(path.dirname(worktreeDir), { recursive: true });
      },
      headOf: async (worktreeDir) => headByWorktree.get(worktreeDir) ?? "",
    };

    // The stub stands in for src/replay-adapter.ts: it proves the loop
    // passes that entry point and the per-key recording path, and the
    // file it writes lets the loop's acceptance check run.
    const adapterScript = path.join(dir, "replay-adapter.cjs");
    await fs.writeFile(
      adapterScript,
      `const fs = require("node:fs");
const file = {
  pr: {
    repo: "https://github.com/" + process.env.RB_NWO,
    pr_number: Number(process.env.RB_PR_NUMBER),
    base: process.env.RB_BASE,
    head: process.env.RB_HEAD,
  },
  agent: process.env.RB_REPLAY_DIR,
  findings: [],
};
fs.writeFileSync(process.env.RB_OUT, JSON.stringify(file) + "\\n");
`,
    );

    const errors: string[] = [];
    const summary = await runBenchEntries({
      entries: [ENTRY],
      paths: { reposDir, workDir, outDir, skillsMount },
      concurrency: 1,
      force: false,
      model: null,
      baseEnv: {},
      replayDir: replayRoot,
      git,
      replayAdapterScriptPath: adapterScript,
      log: () => {},
      errorLog: (line) => errors.push(line),
    });
    assert.deepEqual(summary, { passed: 1, failed: 0, skipped: 0 }, errors.join("\n"));
    const written = JSON.parse(
      await fs.readFile(path.join(outDir, `${key}.json`), "utf8"),
    ) as { agent?: string };
    assert.equal(written.agent, recording);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runBenchEntries fails a pull request when its recording is missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bench-replay-"));
  try {
    const key = findingsKey(ENTRY.nwo, ENTRY.pr_number, ENTRY.head);
    const errors: string[] = [];
    const headByWorktree = new Map<string, string>();
    const git: BenchGitDeps = {
      ensureSharedRepo: async () => {},
      ensureCommits: async () => {},
      addWorktree: async (_store, head, worktreeDir) => {
        headByWorktree.set(worktreeDir, head);
        await fs.mkdir(path.dirname(worktreeDir), { recursive: true });
      },
      headOf: async (worktreeDir) => headByWorktree.get(worktreeDir) ?? "",
    };
    const summary = await runBenchEntries({
      entries: [ENTRY],
      paths: {
        reposDir: path.join(dir, "repos"),
        workDir: path.join(dir, "work"),
        outDir: path.join(dir, "out"),
        skillsMount: path.join(dir, "skills"),
      },
      concurrency: 1,
      force: false,
      model: null,
      baseEnv: {},
      replayDir: path.join(dir, "empty-replay-root"),
      git,
      log: () => {},
      errorLog: (line) => errors.push(line),
    });
    assert.deepEqual(summary, { passed: 0, failed: 1, skipped: 0 });
    assert.equal(
      await fs.access(path.join(dir, "out", `${key}.json`)).then(() => true, () => false),
      false,
      "a missing recording must not produce a findings file",
    );
    assert.equal(errors.some((line) => line.includes("replay recording missing")), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runBenchEntries rejects two repositories whose cache slugs collide", async () => {
  const entries: CorpusEntry[] = [
    { ...ENTRY, nwo: "org/shared_repo", repo: "https://github.com/org/shared_repo" },
    { ...ENTRY, nwo: "org_shared/repo", repo: "https://github.com/org_shared/repo" },
  ];
  await assert.rejects(
    runBenchEntries({
      entries,
      paths: {
        reposDir: "/cache/repos",
        workDir: "/cache/work",
        outDir: "/cache/out",
        skillsMount: "/cache/skills",
      },
      concurrency: 2,
      force: false,
      model: null,
      baseEnv: {},
    }),
    /repo cache collision/,
  );
});
