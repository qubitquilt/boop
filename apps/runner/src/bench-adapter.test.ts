// Tests for the ReviewBench adapter (BOOP-384): the contract env
// parsing, the runner-env mapping, the no-op GitHub client, the key
// staging, and the sink behavior over an injected pipeline run. The
// pipeline itself is never invoked for real — the runImpl seam stands
// in for it, the same way workflow-review-executor.test.ts overrides stages.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BENCH_DEFAULT_WALL_CLOCK_MS,
  BENCH_KEY_ENV_VARS,
  BENCH_OWNED_SEAMS,
  BenchContractError,
  buildBenchRunnerEnv,
  canonicalRepoUrl,
  makeBenchOctokit,
  parseBenchInputs,
  parseBenchWallClockMs,
  readBenchPrJson,
  repoUrlMatchesNwo,
  runBenchAdapter,
  stageOpenRouterKey,
} from "./bench-adapter.ts";
import { run } from "./index.ts";
import { serializeBenchFindings } from "./bench-findings.ts";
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

// --- B1: the staged key leaves the pipeline env -------------------------------

test("B1: every accepted credential source is removed from the pipeline env after staging", () => {
  // The base env carries a value under EVERY accepted source name, so
  // a source added to BENCH_KEY_ENV_VARS without a scrub is caught by
  // this loop, not by a hand-synced enumeration.
  const baseEnvWithKeys: NodeJS.ProcessEnv = {};
  for (const name of BENCH_KEY_ENV_VARS) baseEnvWithKeys[name] = `staged-key-${name}`;
  const env = buildBenchRunnerEnv({
    nwo: "owner/repo",
    prNumber: 1,
    base: BASE,
    head: HEAD,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    keyPath: "/tmp/key",
    model: null,
    baseEnv: baseEnvWithKeys,
  });
  // The pipeline env carries the key only through its file path.
  assert.equal(env.BOOP_OPENROUTER_API_KEY_PATH, "/tmp/key");
  for (const name of BENCH_KEY_ENV_VARS) {
    assert.equal(env[name], undefined, `${name} must be scrubbed from the pipeline env`);
  }
  // The caller's own env object is not mutated.
  const caller: NodeJS.ProcessEnv = { OPENROUTER_API_KEY: "ambient-key" };
  buildBenchRunnerEnv({
    nwo: "owner/repo",
    prNumber: 1,
    base: BASE,
    head: HEAD,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    keyPath: "/tmp/key",
    model: null,
    baseEnv: caller,
  });
  assert.equal(caller.OPENROUTER_API_KEY, "ambient-key");
});

test("B1: the stager and the scrub draw on one source list", async () => {
  // stageOpenRouterKey must accept exactly the names the scrub
  // removes: stage from the LAST name in the list (lowest priority)
  // and confirm the stager found it there.
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const keyPath = join(dir, "key");
    const last = BENCH_KEY_ENV_VARS[BENCH_KEY_ENV_VARS.length - 1] as string;
    const staged = await stageOpenRouterKey({ [last]: "list-driven-key", BOOP_BENCH_KEY_PATH: keyPath }, await import("node:fs/promises"));
    assert.equal(staged, keyPath);
    assert.equal((await readFile(keyPath, "utf8")).trim(), "list-driven-key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- B2: pr.json's repository attribution -------------------------------------

test("B2: repoUrlMatchesNwo accepts the corpus's URL shapes and nothing else", () => {
  assert.equal(repoUrlMatchesNwo("https://github.com/owner/repo", "owner/repo"), true);
  assert.equal(repoUrlMatchesNwo("https://github.com/Owner/Repo", "owner/repo"), true);
  assert.equal(repoUrlMatchesNwo("https://github.com/owner/repo.git", "owner/repo"), true);
  assert.equal(repoUrlMatchesNwo("https://github.com/owner/repo/", "owner/repo"), true);
  assert.equal(repoUrlMatchesNwo("https://github.com/other/repo", "owner/repo"), false);
  assert.equal(repoUrlMatchesNwo("https://github.com/owner/other", "owner/repo"), false);
  assert.equal(repoUrlMatchesNwo("https://gitlab.com/owner/repo", "owner/repo"), false);
  assert.equal(repoUrlMatchesNwo("https://github.com/owner/repo/pull/1", "owner/repo"), false);
  assert.equal(repoUrlMatchesNwo("owner/repo", "owner/repo"), false);
  // O3: a nwo that is not an owner/repo pair must refuse, never
  // degenerate into a partial comparison that accepts in the wrong
  // direction.
  assert.equal(repoUrlMatchesNwo("https://github.com/ownerre/ownerrepo", "ownerrepo"), false);
  assert.equal(repoUrlMatchesNwo("https://github.com/a/b", "/leading"), false);
  assert.equal(repoUrlMatchesNwo("https://github.com/a/b", "trailing/"), false);
});

test("B2: canonicalRepoUrl reduces the tolerated shapes to the corpus's canonical form", () => {
  assert.equal(canonicalRepoUrl("https://github.com/owner/repo"), "https://github.com/owner/repo");
  assert.equal(canonicalRepoUrl("https://github.com/Owner/Repo.git/"), "https://github.com/Owner/Repo");
  assert.equal(canonicalRepoUrl("https://github.com/owner/repo/"), "https://github.com/owner/repo");
  assert.equal(canonicalRepoUrl("https://gitlab.com/owner/repo"), null);
});

test("B2: a pr.json whose repo or nwo disagrees with RB_NWO fails the PR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const fsImpl = await import("node:fs/promises");
    const prJsonPath = join(dir, "pr.json");
    const inputs = { nwo: "owner/repo", prNumber: 1938, base: BASE, head: HEAD };
    const write = (body: Record<string, unknown>) => writeFile(prJsonPath, JSON.stringify(body));

    await write({ repo: "https://github.com/other/repo", nwo: "owner/repo" });
    await assert.rejects(readBenchPrJson(prJsonPath, inputs, fsImpl), /does not name RB_NWO/);

    await write({ repo: "https://github.com/owner/repo", nwo: "other/repo" });
    await assert.rejects(readBenchPrJson(prJsonPath, inputs, fsImpl), /does not equal RB_NWO/);

    // The corpus's exact shape still passes, and case differences do
    // not (GitHub names are case-insensitive). The URL enters
    // identity CANONICALIZED — no .git suffix, no trailing slash —
    // so an intake-tolerated shape cannot fail the findings
    // validator's pr.repo rule only after the whole review has run.
    await write({ repo: "https://github.com/Owner/Repo.git/", nwo: "owner/repo" });
    const parsed = await readBenchPrJson(prJsonPath, inputs, fsImpl);
    assert.equal(parsed.identity.repo, "https://github.com/Owner/Repo");
    const serialized = serializeBenchFindings({ identity: parsed.identity, agent: "boop", inlineComments: [] });
    assert.deepEqual(validateBenchFindingsFile(serialized.file), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

test("O2: every bench-owned seam is applied last — a caller value can never win", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = envFor(dir);
    env.RB_CONFIG_OPENROUTER_API_KEY = "bench-test-key";
    const sentinels: Record<string, unknown> = {};
    for (const seam of BENCH_OWNED_SEAMS) {
      sentinels[seam] = () => {
        throw new Error(`caller override for ${seam} must never be applied`);
      };
    }
    const { runImpl, capture } = fakeRun(stateWith([]));
    await runBenchAdapter(env, {
      runImpl,
      // The sentinel values ride past the type-level Omit on purpose:
      // this test is the runtime guard that the adapter re-assigns
      // every seam the list names. A seam added to BENCH_OWNED_SEAMS
      // without a matching application fails right here, because the
      // caller's sentinel would win.
      runnerOverrides: sentinels as unknown as Parameters<typeof runBenchAdapter>[1]["runnerOverrides"],
    });
    for (const seam of BENCH_OWNED_SEAMS) {
      const applied = (capture.overrides as Record<string, unknown> | undefined)?.[seam];
      assert.notEqual(applied, sentinels[seam], `${seam} must be re-assigned by the adapter`);
      assert.equal(typeof applied, "function", `${seam} must still be a function the pipeline can call`);
    }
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

// --- F1: the assembled adapter-to-pipeline path -----------------------------------

// The review's F1: the tests above stub `run` at the seam, so nothing
// proved the REAL pipeline consumes the adapter's mapping and ends at
// a valid findings file. This test runs the real `run()` and asserts
// the mapping end to end: the pipeline is configured from the mapped
// env, its working key arrives through the staged 0400 file, and the
// narrator's inline comments become the findings file.
//
// No call leaves the process. The LLM stages the run drives directly
// (walkthrough, classify, experts, narrator) are stubbed above
// callOpenRouter; the passes that run THROUGH the SDK wrapper
// (validator, polisher, adversary) hit the stubbed `callModel`
// transport below it and fail forward locally. `fetchImpl` covers
// the direct-fetch paths (dashboard, token mint) the same way.

const POLISHER_STUB =
  "---\nname: ste-polisher\n---\n\n# STE polisher (test stub)\n\nRewrite only the offending spans.";

function enoent(p: string): Error {
  return Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
}

const STUB_FINDINGS = [
  {
    id: "B1",
    expert: "regression-hunter",
    severity: "follow-up",
    title: "Cache write races reads",
    body: "The cache is written without holding the mutex, so concurrent reads can observe stale entries.",
    path: "src/pool.ts",
    line: 42,
  },
  {
    id: "F1",
    expert: "regression-hunter",
    severity: "optional",
    title: "Lock acquired after the check",
    body: "The lock is acquired after the emptiness check, so the guard does not hold between the two.",
    path: "src/lock.ts",
    line: 7,
  },
];

const STUB_REVIEW = {
  summary: "## TL;DR\nTwo findings, both anchored.",
  inlineComments: [
    {
      path: "src/pool.ts",
      line: 42,
      body: "The cache is written without holding the mutex, so concurrent reads can observe stale entries.",
      narratorId: "B1",
    },
    {
      path: "src/lock.ts",
      line: 7,
      body: "The lock is acquired after the emptiness check, so the guard does not hold between the two.",
      narratorId: "F1",
    },
  ],
  confidence: "high",
};

function benchIntegrationOverrides(keyPath: string) {
  const captured: { depsEnv: Record<string, string | undefined> | null; transportCalls: number } = {
    depsEnv: null,
    transportCalls: 0,
  };
  const runnerOverrides = {
    fs: {
      readFile: async (p: string) => {
        // The adapter staged the credential to this real 0400 file;
        // the pipeline reads it through its own file seam.
        if (p === keyPath) return readFile(p, "utf8");
        if (p.endsWith("/agents/ste-polisher.md")) return POLISHER_STUB;
        if (p.includes("/skills/boop/review/") && p.endsWith(".md")) {
          return "---\nname: skill-stub\n---\nSkill stub body.";
        }
        if (p.endsWith("/SKILL.md")) return "---\nname: boop\n---\nSkill stub body.";
        if (p.endsWith("/.boop/setup.yaml")) throw enoent(p);
        if (p.endsWith("/agents.yaml")) throw enoent(p);
        throw new Error(`unexpected read: ${p}`);
      },
      rm: async () => {},
      mkdir: async () => {},
      writeFile: async () => {},
      unlink: async () => {},
      stat: async (_p: string) => {
        throw enoent(_p);
      },
    },
    jwt: { sign: () => "fake-jwt" },
    fetchImpl: async () => {
      throw new Error("no network in the bench integration test");
    },
    // F2 (review #2): the fetch stub above does not reach the SDK's
    // transport — the wrapper's `callModel` seam does. Stubbing HERE
    // is what makes the no-network claim true: every pass that runs
    // through callOpenRouter (validator, polisher, adversary) fails
    // locally instead of dialing OpenRouter and coming back 401.
    callModel: async () => {
      captured.transportCalls += 1;
      throw new Error("no network in the bench integration test");
    },
    execFile: async () => ({ stdout: "", stderr: "" }),
    spawnFn: () => ({
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
      kill: () => {},
    }),
    stageMaxAttempts: 1,
    sleep: async () => {},
    generateWalkthrough: async () => ({
      walkthrough: "(bench integration walkthrough)",
      telemetry: null,
    }),
    // Capture the env the pipeline is configured with, mid-run.
    classify: async (_ctx: unknown, deps: { env: Record<string, string | undefined> }) => {
      captured.depsEnv = deps.env;
      return {
        type: "bug-fix",
        confidence: "high",
        ranked: ["regression-hunter", "test-quality", "api-design"],
      };
    },
    expertOverrides: {
      "regression-hunter": async () => ({ findings: STUB_FINDINGS, telemetry: null }),
      "test-quality": async () => ({ findings: [], telemetry: null }),
      "api-design": async () => ({ findings: [], telemetry: null }),
    },
    runNarrator: async (_apiKey: unknown, _ctx: unknown, deps: { postStatus: (s: string) => Promise<void> }) => {
      await deps.postStatus("review");
      return STUB_REVIEW;
    },
    cleanupPriorReview: async () => ({ resolved: 0, minimized: 0, errors: 0 }),
  };
  return { runnerOverrides, captured };
}

test("F1: the real pipeline consumes the adapter mapping and ends at a valid findings file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384int-"));
  try {
    const keyPath = join(dir, "key");
    const env = baseEnv({
      RB_OUT: join(dir, "out", "findings.json"),
      RB_CONFIG_OPENROUTER_API_KEY: "bench-integration-staged-key",
      BOOP_BENCH_KEY_PATH: keyPath,
      BOOP_CONFIG_SRC: "/test/config",
      RB_CONFIG_MODEL: "vendor/model",
    });
    const { runnerOverrides, captured } = benchIntegrationOverrides(keyPath);
    const result = await runBenchAdapter(env, { runImpl: run, runnerOverrides });
    // The transport stub sits IN the call path: at least one pass
    // routed through callOpenRouter and failed locally — the
    // pre-F2 version dialed OpenRouter live here and returned 401.
    assert.ok(captured.transportCalls > 0, "the SDK transport stub was never reached — LLM calls would have gone live");

    // B1, end to end: the pipeline's configured env never carried the
    // credential's source variable, and the working key arrived
    // through the staged 0400 file (the runner's own file-seam rule).
    assert.notEqual(captured.depsEnv, null, "the classify stub never ran — the pipeline did not reach dispatch");
    assert.equal(captured.depsEnv?.RB_CONFIG_OPENROUTER_API_KEY, undefined);
    assert.equal(captured.depsEnv?.OPENROUTER_API_KEY, "bench-integration-staged-key");
    assert.equal(captured.depsEnv?.BOOP_OPENROUTER_API_KEY_PATH, keyPath);
    assert.equal(captured.depsEnv?.BOOP_LOCAL_REVIEW, "1");
    assert.equal((await stat(keyPath)).mode & 0o777, 0o400);

    // The findings file is the narrator's inline comments, serialized
    // and contract-valid, on disk at RB_OUT.
    assert.deepEqual(validateBenchFindingsFile(result.file), []);
    assert.equal(result.file.findings.length, 2);
    assert.deepEqual(result.file.findings[0], {
      file: "src/pool.ts",
      start_line: 42,
      end_line: 42,
      message: STUB_REVIEW.inlineComments[0]?.body,
      producer: "my-reviewer",
    });
    assert.deepEqual(result.file.findings[1], {
      file: "src/lock.ts",
      start_line: 7,
      end_line: 7,
      message: STUB_REVIEW.inlineComments[1]?.body,
      producer: "my-reviewer",
    });
    const onDisk = JSON.parse(await readFile(env.RB_OUT ?? "", "utf8"));
    assert.deepEqual(onDisk, result.file);
    // No pr.json was staged, so the identity derives from RB_NWO.
    assert.deepEqual(result.file.pr, { repo: "https://github.com/owner/repo", pr_number: 1938, base: BASE, head: HEAD });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- BOOP-471: the pre-existing gate, end to end through the bench path ---

// The maintainer's 2026-11-03 decision, encoded as one test: a seeded
// pre-existing finding (its flagged code unchanged at base) is demoted
// and LABELED in the summary's "Pre-existing code" section, and it is
// STILL PRESENT in the bench-serialized findings — the demoted finding
// stays a kept finding, the narrator still sees it, and the serializer
// reads what the review stage left (serialization-as-usual: the bench
// adapter and bench-findings.ts are untouched by BOOP-471). The
// genuine regression (a line the diff rewrote) is untouched.
//
// The pipeline is the real run(): the LLM stages are stubbed above the
// SDK transport (same shape as the F1 test), and the git reads the gate
// makes (merge-base + `git show <base>:<path>`) are served by the
// execFile stub.
test("BOOP-471: a demoted pre-existing finding is labeled in the summary and still serialized", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop471bench-"));
  try {
    const env = COMMON_ENV();
    env.RB_OUT = join(dir, "out", "findings.json");
    env.RB_CONFIG_OPENROUTER_API_KEY = "bench-471-key";
    env.BOOP_BENCH_KEY_PATH = join(dir, "key");
    const fsImpl = await import("node:fs/promises");
    const keyPath = await stageOpenRouterKey(env, fsImpl);
    // PR #835 review round 2 (F1): the composition must observe WHICH
    // inline comments post. The adapter's owned makeOctokit seam keeps
    // the run on the no-op client (no caller override can give the bench
    // run a live GitHub client), so the recording happens through the
    // one seam the adapter does not own: deps.setOctokit reaches the
    // handshake stage, which calls it with state.octokit in hand — the
    // test mutates the no-op client's createReviewComment in place and
    // records every post into this array. No bench-adapter change; the
    // recording sink is test-only and posts nowhere.
    const postedReviewComments: Array<{ path: string; line?: number }> = [];

    // The head-side checkout the gate's readHead reads through the
    // runner's file seam: src/extract.go is byte-identical to base
    // (the defect's whole window is unchanged), src/lock.ts differs at
    // line 7 (the line the diff rewrote).
    const extractHead = Array.from({ length: 50 }, (_, i) =>
      i === 39 ? "    // defect: no canonicalization here" : `    extract line ${i + 1}`,
    ).join("\n");
    const extractBase = extractHead;
    const lockHead = [
      "line1", "line2", "line3", "line4", "line5",
      "line6",
      "const RETRY = 2; // rewritten by the diff",
      "line8", "line9",
    ].join("\n");
    const lockBase = lockHead.replace("const RETRY = 2; // rewritten by the diff", "const RETRY = 1;");

    const gitCalls: string[] = [];
    const runnerOverrides = {
      fs: {
        readFile: async (p: string) => {
          if (p === keyPath) return readFile(p, "utf8");
          if (p.endsWith("/agents/ste-polisher.md")) return POLISHER_STUB;
          if (p.includes("/skills/boop/review/") && p.endsWith(".md")) {
            return "---\nname: skill-stub\n---\nSkill stub body.";
          }
          if (p.endsWith("/SKILL.md")) return "---\nname: boop\n---\nSkill stub body.";
          if (p.endsWith("/.boop/setup.yaml")) throw enoent(p);
          if (p.endsWith("/agents.yaml")) throw enoent(p);
          if (p.endsWith("src/extract.go")) return extractHead;
          if (p.endsWith("src/lock.ts")) return lockHead;
          throw new Error(`unexpected read: ${p}`);
        },
        rm: async () => {},
        mkdir: async () => {},
        writeFile: async () => {},
        unlink: async () => {},
        stat: async (_p: string) => {
          throw enoent(_p);
        },
      },
      jwt: { sign: () => "fake-jwt" },
      fetchImpl: async () => {
        throw new Error("no network in the bench integration test");
      },
      callModel: async () => {
        throw new Error("no network in the bench integration test");
      },
      execFile: async (_cmd: string, args: string[]) => {
        const argv = args.join(" ");
        gitCalls.push(argv);
        if (args[0] === "merge-base") return { stdout: `${BASE}\n` };
        if (args[0] === "show") {
          const spec = args[1] ?? "";
          const at = spec.indexOf(":");
          const path = at >= 0 ? spec.slice(at + 1) : "";
          if (path === "src/extract.go") return { stdout: extractBase };
          if (path === "src/lock.ts") return { stdout: lockBase };
          return {
            stdout: "",
            stderr: `fatal: path '${path}' does not exist in '${BASE}'`,
            exitCode: 128,
          };
        }
        if (args[0] === "diff" && args.includes("--name-only")) {
          return { stdout: "src/extract.go\nsrc/lock.ts\n" };
        }
        return { stdout: "", stderr: "" };
      },
      spawnFn: () => ({
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: () => {},
        kill: () => {},
      }),
      stageMaxAttempts: 1,
      sleep: async () => {},
      generateWalkthrough: async () => ({
        walkthrough: "(bench 471 walkthrough)",
        telemetry: null,
      }),
      classify: async () => ({
        type: "bug-fix",
        confidence: "high",
        ranked: ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"],
      }),
      expertOverrides: {
        // The dispatcher's fallback pool is what a bench run without a
        // tier menu actually picks; the overrides ride those names.
        "silent-fallbacks": async () => ({
          findings: [
            {
              id: "pre-1",
              expert: "silent-fallbacks",
              severity: "blocking",
              title: "old defect",
              body: "The extraction does not canonicalize the target path before the copy.",
              path: "src/extract.go",
              line: 40,
            },
            {
              id: "new-1",
              expert: "silent-fallbacks",
              severity: "follow-up",
              title: "new defect",
              body: "The rewritten retry constant now retries the failed write twice.",
              path: "src/lock.ts",
              line: 7,
            },
          ],
          telemetry: null,
        }),
        "scenario-walk": async () => ({ findings: [], telemetry: null }),
        "test-gap-taxonomy": async () => ({ findings: [], telemetry: null }),
      },
      // The narrator echoes the findings it was given — both table rows
      // and both inline comments — so the demotion's presentation half
      // (the summary stage) and the serialization half (the review's
      // inline list) are exercised against the same output.
      runNarrator: async (_apiKey: unknown, nctx: { findings?: Array<{ path: string; line: number; body: string; severity: string }> }) => {
        const given = nctx.findings ?? [];
        return {
          summary: [
            "## TL;DR",
            "One pre-existing finding, one new.",
            "",
            "## Findings",
            "",
            "| ID | Tier | File : Line | Summary |",
            "| -- | ---- | ----------- | ------- |",
            "| B1 | 🔴 Blocking | `src/extract.go:40` | old defect |",
            "| F1 | 🟢 Optional | `src/lock.ts:7` | new defect |",
          ].join("\n"),
          inlineComments: given.map((f) => ({
            path: f.path,
            line: f.line,
            body: f.body,
            narratorId: f.severity === "blocking" ? "B1" : "F1",
          })),
          confidence: "high",
        };
      },
      // PR #835 review round 2 (F1): record the posts on the no-op
      // client the adapter installs. state.octokit already holds the
      // reference when the handshake calls setOctokit, so the in-place
      // mutation is what the inlines stage later calls. setOctokit is
      // not an owned seam; the owned-seams guard covers makeOctokit and
      // cloneRepo only.
      setOctokit: (octokit: { rest: { pulls: { createReviewComment: unknown } } }) => {
        octokit.rest.pulls.createReviewComment = async (
          args: { path: string; line?: number },
        ) => {
          postedReviewComments.push(args);
          return { data: { id: postedReviewComments.length } };
        };
      },
      cleanupPriorReview: async () => ({ resolved: 0, minimized: 0, errors: 0 }),
    } as never;

    const runnerEnv = buildBenchRunnerEnv({
      nwo: "owner/repo",
      prNumber: 1938,
      base: BASE,
      head: HEAD,
      repoDir: "/work/repo",
      configSrc: "/test/config",
      keyPath,
      model: "vendor/model",
      baseEnv: env,
    });
    const state = await run(runnerEnv, {
      ...runnerOverrides,
      cloneRepo: async (_token: unknown, _ctx: unknown, deps: { postStatus: (s: string) => Promise<void> }) => {
        await deps.postStatus("clone");
      },
      makeOctokit: () => makeBenchOctokit(),
    }) as State;

    // The gate ran its git reads.
    assert.ok(gitCalls.some((c) => c.startsWith("merge-base")), "the gate resolved the base commit");
    assert.ok(gitCalls.some((c) => c.startsWith(`show ${BASE}:src/extract.go`)), "the gate read the base blob");

    // (a) The demotion's presentation half: the labeled section carries
    // the stamped finding; its table row is gone.
    const summary = state.review?.summary ?? "";
    assert.ok(
      summary.includes("Pre-existing code (unchanged at the base commit"),
      `summary missing the pre-existing section:\n${summary}`,
    );
    assert.match(summary, /- `pre-1` \(src\/extract\.go\) old defect/);
    assert.ok(!summary.includes("src/extract.go:40"), "the demoted row's location must be gone");
    assert.ok(summary.includes("src/lock.ts:7"), "the kept finding's row location survives");
    assert.ok(!/did not introduce|not introduced/.test(summary), "the label must not claim causation");

    // (b) The serialization half: the review's inline list is intact, so
    // serialization-as-usual carries BOTH findings — the demoted one is
    // still a row in the findings file.
    const identity = { repo: "https://github.com/owner/repo", prNumber: 1938, base: BASE, head: HEAD };
    const { file } = serializeBenchFindings({
      identity,
      agent: "my-reviewer",
      inlineComments: state.review?.inlineComments ?? [],
    });
    assert.deepEqual(validateBenchFindingsFile(file), []);
    assert.equal(file.findings.length, 2, "the demoted finding stays serialized");
    assert.ok(
      file.findings.some((f) => f.file === "src/extract.go" && f.start_line === 40),
      "the demoted finding's row is in the findings file",
    );
    assert.ok(
      file.findings.some((f) => f.file === "src/lock.ts" && f.start_line === 7),
    );

    // (c) The posting half (PR #835 review F1 + round 2): the demoted
    // inline is not in the POSTED set — the recorder shows exactly one
    // review comment created, and it is the kept finding's, at its
    // changed line — while the review's own inlineComments list still
    // holds both (the serializer's input, asserted above). This is the
    // coupled invariant: the summary's row-drop (b) and the inlines
    // filter resolve through the same kept list, and the recorder pins
    // that they agree — the demoted finding loses its row AND its
    // comment, the kept one keeps both.
    assert.deepEqual(
      postedReviewComments.map((p) => p.path),
      ["src/lock.ts"],
      "the demoted finding's inline must not post; the kept finding's does, at its changed line",
    );
    assert.deepEqual(
      postedReviewComments.map((p) => p.line),
      [7],
    );
    assert.equal(state.review?.inlineComments?.length, 2, "the review keeps both comments");
    assert.equal(
      state.inlinePostCounts?.attempted,
      1,
      "the demoted finding's inline must not reach the posted set",
    );
    assert.equal(
      state.inlinePostCounts?.unanchored,
      0,
      "the withheld inline is a posting filter, not an anchor fold",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
