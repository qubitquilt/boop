// Tests for the ReviewBench adapter (BOOP-384): the contract env
// parsing, the runner-env mapping, the no-op GitHub client, the key
// staging, and the sink behavior over an injected pipeline run. The
// pipeline itself is never invoked for real — the runImpl seam stands
// in for it, the same way workflow.test.ts overrides stages.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BENCH_DEFAULT_WALL_CLOCK_MS,
  BenchContractError,
  buildBenchRunnerEnv,
  makeBenchOctokit,
  parseBenchInputs,
  parseBenchWallClockMs,
  readBenchPrJson,
  runBenchAdapter,
  stageOpenRouterKey,
} from "./bench-adapter.ts";
import { validateBenchFindingsFile } from "./bench-findings.ts";
import type { State } from "./types.ts";

const BASE = "ea0385c7349bbaee04456c57bf0ec3f217d63532";
const HEAD = "16a54f0f85a9091f220418850eac6b4122782be5";

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    RB_NWO: "owner/repo",
    RB_PR_NUMBER: "1938",
    RB_BASE: BASE,
    RB_HEAD: HEAD,
    RB_OUT: "/work/out/findings.json",
    RB_AGENT: "my-reviewer",
    ...extra,
  };
}

type BenchAdapterOptions = Parameters<typeof runBenchAdapter>[1];
type BenchRunImpl = NonNullable<BenchAdapterOptions["runImpl"]>;
// The overrides object the injected run receives (index.ts's
// RunOverrides), not the adapter's own options.
type RunOverridesReceived = Parameters<BenchRunImpl>[1];

function fakeRun(state: Partial<State>): {
  runImpl: BenchRunImpl;
  capture: { env: NodeJS.ProcessEnv; overrides: RunOverridesReceived | undefined };
} {
  const capture: { env: NodeJS.ProcessEnv; overrides: RunOverridesReceived | undefined } = {
    env: {},
    overrides: undefined,
  };
  const runImpl: BenchRunImpl = async (env, overrides) => {
    capture.env = env ?? {};
    capture.overrides = overrides;
    return state as State;
  };
  return { runImpl, capture };
}

function stateWith(
  inlines: Array<{ path: string; line: number; body: string; endLine?: number }>,
): Partial<State> {
  return {
    review: {
      summary: "summary",
      inlineComments: inlines,
      confidence: "medium",
    },
    findings: [
      {
        id: "B1",
        expert: "x",
        severity: "follow-up",
        title: "t",
        body: "b",
        path: inlines[0]?.path,
        line: inlines[0]?.line,
      },
    ],
    unanchoredInlines: [{ path: "src/folded.ts", body: "folded" }],
  };
}

function envFor(dir: string): NodeJS.ProcessEnv {
  const env = COMMON_ENV();
  env.RB_OUT = join(dir, "out", "findings.json");
  env.RB_CONFIG_OPENROUTER_API_KEY = "bench-test-key";
  env.BOOP_BENCH_KEY_PATH = join(dir, "key");
  return env;
}

function COMMON_ENV(): NodeJS.ProcessEnv {
  return baseEnv({
    RB_REPO: "/work/repo",
    RB_CONFIG_MODEL: "vendor/model",
  });
}

// --- parseBenchInputs ---------------------------------------------------------

test("parseBenchInputs reads the contract env and defaults the optional pieces", () => {
  const inputs = parseBenchInputs(baseEnv({ RB_OUT: "/work/out/findings.json" }));
  assert.equal(inputs.nwo, "owner/repo");
  assert.equal(inputs.prNumber, 1938);
  assert.equal(inputs.base, BASE);
  assert.equal(inputs.head, HEAD);
  assert.equal(inputs.agent, "my-reviewer");
  // RB_AGENT unset → the runner's own name.
  const noAgent = baseEnv();
  delete noAgent.RB_AGENT;
  assert.equal(parseBenchInputs(noAgent).agent, "boop");
  assert.equal(inputs.repoDir, "/work/repo");
  assert.equal(inputs.configSrc, "/home/runner/.config/runner");
  assert.equal(inputs.wallClockMs, BENCH_DEFAULT_WALL_CLOCK_MS);
});

test("parseBenchInputs names the missing contract variable", () => {
  for (const dropped of ["RB_HEAD", "RB_BASE", "RB_PR_NUMBER", "RB_OUT", "RB_NWO"] as const) {
    const env = baseEnv();
    delete env[dropped];
    assert.throws(
      () => parseBenchInputs(env),
      (err: unknown) => {
        assert.ok(err instanceof BenchContractError);
        assert.match(err.message, new RegExp(dropped));
        return true;
      },
      `expected a contract error naming ${dropped}`,
    );
  }
});

test("parseBenchInputs rejects a base or head that is not a 40-character hex SHA", () => {
  assert.throws(() => parseBenchInputs(baseEnv({ RB_BASE: "ea0385c" })), BenchContractError);
  assert.throws(() => parseBenchInputs(baseEnv({ RB_HEAD: HEAD.toUpperCase() })), BenchContractError);
});

test("parseBenchInputs rejects a non-positive or non-integer RB_PR_NUMBER and a bad RB_NWO", () => {
  assert.throws(() => parseBenchInputs(baseEnv({ RB_PR_NUMBER: "0" })), BenchContractError);
  assert.throws(() => parseBenchInputs(baseEnv({ RB_PR_NUMBER: "abc" })), BenchContractError);
  assert.throws(() => parseBenchInputs(baseEnv({ RB_NWO: "just-a-name" })), BenchContractError);
});

test("parseBenchWallClockMs: default, override, and a loud refusal for garbage", () => {
  assert.equal(parseBenchWallClockMs({}), BENCH_DEFAULT_WALL_CLOCK_MS);
  assert.equal(parseBenchWallClockMs({ BOOP_BENCH_WALL_CLOCK_MS: "900000" }), 900_000);
  assert.throws(() => parseBenchWallClockMs({ BOOP_BENCH_WALL_CLOCK_MS: "0" }), BenchContractError);
  assert.throws(() => parseBenchWallClockMs({ BOOP_BENCH_WALL_CLOCK_MS: "soon" }), BenchContractError);
});

// --- buildBenchRunnerEnv --------------------------------------------------------

test("the runner env carries the contract's PR identity and local-review switches", () => {
  const env = buildBenchRunnerEnv({
    nwo: "owner/repo",
    prNumber: 1938,
    base: BASE,
    head: HEAD,
    title: "Fix the race",
    body: "The body",
    repoDir: "/work/repo",
    configSrc: "/home/runner/.config/runner",
    keyPath: "/tmp/key",
    model: "vendor/model",
    baseEnv: {},
  });
  assert.equal(env.PR_OWNER, "owner");
  assert.equal(env.PR_REPO, "repo");
  assert.equal(env.PR_NUMBER, "1938");
  assert.equal(env.PR_HEAD_SHA, HEAD);
  assert.equal(env.PR_BASE_REF, BASE);
  assert.equal(env.PR_TITLE, "Fix the race");
  assert.equal(env.PR_BODY, "The body");
  assert.equal(env.BOOP_REPO_DIR, "/work/repo");
  assert.equal(env.BOOP_CONFIG_SRC, "/home/runner/.config/runner");
  assert.equal(env.BOOP_LOCAL_REVIEW, "1");
  assert.equal(env.BOOP_OPENROUTER_API_KEY_PATH, "/tmp/key");
  assert.equal(env.BOOP_REVIEW_NUMBER, "1");
  assert.equal(env.BOOP_JOB_NAME, "bench-owner-repo-1938");
  assert.equal(env.OPENROUTER_MODEL, "vendor/model");
  // App identity defaults, so OpenRouter records the run as BoopPr.
  assert.equal(env.OPENROUTER_APP_TITLE, "BoopPr");
});

test("App credentials are stripped: the local-mode branch must fire even on a polluted env", () => {
  const env = buildBenchRunnerEnv({
    nwo: "owner/repo",
    prNumber: 1,
    base: BASE,
    head: HEAD,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    keyPath: "/tmp/key",
    model: null,
    baseEnv: {
      GITHUB_APP_ID: "4420607",
      GITHUB_APP_INSTALLATION_ID: "149974124",
      BOOP_GITHUB_APP_PRIVATE_KEY_PATH: "/secrets/app.pem",
      OPENROUTER_HTTP_REFERER: "https://caller.example",
    },
  });
  assert.equal(env.GITHUB_APP_ID, undefined);
  assert.equal(env.GITHUB_APP_INSTALLATION_ID, undefined);
  assert.equal(env.BOOP_GITHUB_APP_PRIVATE_KEY_PATH, undefined);
  // An operator-set identity header survives the mapping.
  assert.equal(env.OPENROUTER_HTTP_REFERER, "https://caller.example");
});

test("the soft wall-clock bound tightens the per-call knobs only where the caller set none", () => {
  const common = {
    nwo: "owner/repo",
    prNumber: 1,
    base: BASE,
    head: HEAD,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    keyPath: "/tmp/key",
    model: null,
    wallClockMs: 1_200_000,
  } as const;
  const tightened = buildBenchRunnerEnv({ ...common, baseEnv: {} });
  assert.equal(tightened.BOOP_RUNNER_CALL_TIMEOUT_MS, "300000");
  assert.equal(tightened.BOOP_EXPERT_TIMEOUT_MS, "300000");
  assert.equal(tightened.BOOP_WALKTHROUGH_TIMEOUT_MS, "300000");
  // An explicit operator knob wins over the derived one.
  const respected = buildBenchRunnerEnv({
    ...common,
    baseEnv: { BOOP_EXPERT_TIMEOUT_MS: "60000" },
  });
  assert.equal(respected.BOOP_EXPERT_TIMEOUT_MS, "60000");
  assert.equal(respected.BOOP_RUNNER_CALL_TIMEOUT_MS, "300000");
});

// --- makeBenchOctokit ------------------------------------------------------------

test("the bench Octokit has no GitHub API: the two PR reads throw, the posts land nowhere", async () => {
  const octokit = makeBenchOctokit();
  await assert.rejects(octokit.rest.pulls.listFiles({}), /no GitHub API/);
  await assert.rejects(octokit.rest.pulls.get({}), /no GitHub API/);
  // A throwing listFiles is what makes the scope's cross-check skip
  // (readPrFileList catches and returns null); an empty-LIST answer
  // would be read as a trusted list and refuse the run.
  const list = await octokit.rest.pulls.listReviewComments({});
  assert.deepEqual(list.data, []);
  await octokit.rest.issues.createComment({});
  await octokit.rest.pulls.createReviewComment({});
});

// --- readBenchPrJson ---------------------------------------------------------------

test("readBenchPrJson: the identity comes from pr.json, tolerating absence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const prJsonPath = join(dir, "pr.json");
    await writeFile(
      prJsonPath,
      JSON.stringify({
        repo: "https://github.com/owner/repo",
        pr_number: 1938,
        base: BASE,
        head: HEAD,
        title: "T",
        body: "B",
      }),
    );
    const fromFile = await readBenchPrJson(prJsonPath, { nwo: "owner/repo", prNumber: 1938, base: BASE, head: HEAD }, await import("node:fs/promises"));
    assert.deepEqual(fromFile.identity, {
      repo: "https://github.com/owner/repo",
      prNumber: 1938,
      base: BASE,
      head: HEAD,
    });
    assert.equal(fromFile.title, "T");
    assert.equal(fromFile.body, "B");

    const derived = await readBenchPrJson(null, { nwo: "owner/repo", prNumber: 1938, base: BASE, head: HEAD }, await import("node:fs/promises"));
    assert.deepEqual(derived.identity, {
      repo: "https://github.com/owner/repo",
      prNumber: 1938,
      base: BASE,
      head: HEAD,
    });
    assert.equal(derived.title, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readBenchPrJson: a pr.json that disagrees with RB_HEAD, RB_PR_NUMBER or RB_BASE fails the PR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const fsImpl = await import("node:fs/promises");
    const prJsonPath = join(dir, "pr.json");
    const inputs = { nwo: "owner/repo", prNumber: 1938, base: BASE, head: HEAD };
    const write = (body: Record<string, unknown>) => writeFile(prJsonPath, JSON.stringify(body));

    await write({ head: `${HEAD.slice(0, 39)}0` });
    await assert.rejects(readBenchPrJson(prJsonPath, inputs, fsImpl), /RB_HEAD/);

    await write({ pr_number: 1939 });
    await assert.rejects(readBenchPrJson(prJsonPath, inputs, fsImpl), /RB_PR_NUMBER/);

    await write({ base: `${BASE.slice(0, 39)}0` });
    await assert.rejects(readBenchPrJson(prJsonPath, inputs, fsImpl), /RB_BASE/);

    // A pr_number that is not a number is not a DISAGREEMENT — the
    // RB_* env wins and the identity check passes.
    await write({ pr_number: "not-a-number" });
    const result = await readBenchPrJson(prJsonPath, inputs, fsImpl);
    assert.equal(result.identity.prNumber, 1938);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- stageOpenRouterKey --------------------------------------------------------------

test("stageOpenRouterKey writes a 0400 key file, prefers RB_CONFIG_, and refuses to run without a key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const keyPath = join(dir, "key");
    const fsImpl = await import("node:fs/promises");
    const fromConfig = await stageOpenRouterKey(
      { RB_CONFIG_OPENROUTER_API_KEY: "config-key", OPENROUTER_API_KEY: "env-key", BOOP_BENCH_KEY_PATH: keyPath },
      fsImpl,
    );
    assert.equal(fromConfig, keyPath);
    assert.equal((await readFile(keyPath, "utf8")).trim(), "config-key");
    assert.equal((await stat(keyPath)).mode & 0o777, 0o400);

    const fromEnv = await stageOpenRouterKey({ OPENROUTER_API_KEY: "env-key", BOOP_BENCH_KEY_PATH: keyPath }, fsImpl);
    assert.equal((await readFile(fromEnv, "utf8")).trim(), "env-key");

    await assert.rejects(stageOpenRouterKey({ BOOP_BENCH_KEY_PATH: keyPath }, fsImpl), /no OpenRouter credential/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- runBenchAdapter -------------------------------------------------------------------

test("runBenchAdapter writes a validated findings file from the narrator's inline comments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = envFor(dir);
    let ticks = 0;
    const { runImpl, capture } = fakeRun(
      stateWith([
        { path: "src/pool.ts", line: 42, endLine: 45, body: "Race: conns is read without holding the mutex." },
        { path: "./src/other.ts", line: 7, body: "  Trimmed body.  " },
        { path: "src/zero.ts", line: 0, body: "unanchorable" },
      ]),
    );
    const result = await runBenchAdapter(env, { runImpl, now: () => (ticks += 10) });

    assert.equal(result.file.findings.length, 2);
    assert.equal(result.skippedInlines, 1);
    assert.equal(result.unanchoredInlines, 1);
    assert.deepEqual(validateBenchFindingsFile(result.file), []);
    assert.equal(result.file.findings[0]?.file, "src/pool.ts");
    assert.equal(result.file.findings[0]?.start_line, 42);
    assert.equal(result.file.findings[0]?.end_line, 45);
    assert.equal(result.file.findings[1]?.file, "src/other.ts");
    const onDisk = JSON.parse(await readFile(env.RB_OUT ?? "", "utf8"));
    assert.deepEqual(onDisk, result.file);

    // The pipeline ran with the mapped env and the no-op client.
    assert.equal(capture.env.PR_OWNER, "owner");
    assert.equal(capture.env.PR_BASE_REF, BASE);
    assert.equal(capture.env.BOOP_LOCAL_REVIEW, "1");
    assert.equal(capture.env.OPENROUTER_MODEL, "vendor/model");
    assert.equal(typeof capture.overrides?.makeOctokit, "function");
    assert.equal(typeof capture.overrides?.cloneRepo, "function");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runBenchAdapter fails the PR when the pipeline reports a parse failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = envFor(dir);
    const { runImpl } = fakeRun({ parseFailed: true, failureReason: "summary empty" });
    await assert.rejects(runBenchAdapter(env, { runImpl }), /did not complete/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the hard wall-clock bound fires mid-run and invokes the deadline hook", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = envFor(dir);
    env.BOOP_BENCH_WALL_CLOCK_MS = "1000"; // the margin clamps the timer to a 1s floor

    let deadlineFired = false;
    let resolveRun: ((state: State) => void) | null = null;
    const runImpl: NonNullable<RunOverrides["runImpl"]> = async () =>
      new Promise<State>((resolve) => {
        resolveRun = resolve;
      });
    const pending = runBenchAdapter(env, {
      runImpl,
      onDeadline: () => {
        deadlineFired = true;
        resolveRun?.(stateWith([]) as State);
      },
    });
    // The timer must actually be armed; if it never fires the race
    // below fails the test instead of hanging the suite.
    const result = await Promise.race([
      pending,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the wall-clock bound never fired")), 10_000),
      ),
    ]);
    assert.equal(deadlineFired, true);
    assert.ok(result.wallMs >= 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
