// Tests for the ReviewBench adapter (BOOP-384): the contract env
// parsing, the runner-env mapping, the no-op GitHub client, the key
// staging, and the sink behavior over an injected pipeline run. The
// pipeline itself is never invoked for real — the runImpl seam stands
// in for it, the same way workflow-review-executor.test.ts overrides stages.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm, mkdir, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import {
  BENCH_DEFAULT_WALL_CLOCK_MS,
  BENCH_KEY_ENV_VARS,
  BENCH_OWNED_SEAMS,
  BenchContractError,
  benchUsageFileName,
  buildBenchRunnerEnv,
  canonicalRepoUrl,
  makeBenchOctokit,
  parseBenchEmission,
  parseBenchInputs,
  parseBenchUsageDir,
  parseBenchWallClockMs,
  readBenchPrJson,
  repoUrlMatchesNwo,
  runBenchAdapter,
  stageOpenRouterKey,
  summarizeBenchUsage,
} from "./bench-adapter.ts";
import { run } from "./index.ts";
import { serializeBenchFindings } from "./bench-findings.ts";
import { validateBenchFindingsFile } from "./bench-findings.ts";
import { loadConfig } from "./lib/config.ts";
import { buildBoopPrompt } from "./lib/openrouter/prompt.ts";
import type { ReplayReport, ReplayRuntime } from "./lib/replay.ts";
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

/**
 * stageRepoCheckout materializes the checkout the adapter's anchor
 * probe reads: the files the pool fixtures anchor to, each long enough
 * for every fixture line to fall inside the file. The probe reads the
 * REAL fs against RB_REPO, so the pool-anchor verification is
 * exercised end to end, not stubbed.
 */
async function stageRepoCheckout(dir: string): Promise<string> {
  const repo = join(dir, "repo");
  const filler = (n: number): string =>
    Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  await mkdir(join(repo, "src"), { recursive: true });
  for (const name of ["pool.ts", "other.ts", "zero.ts", "lock.ts", "wide.ts", "ok.ts"]) {
    await writeFile(join(repo, "src", name), filler(60), "utf8");
  }
  // The escape target sits OUTSIDE the checkout on purpose: the
  // interior-`..` fixture resolves to it (repo/../outside.ts), and the
  // symlink fixture points at it through a committed link. Both must
  // stay unserialized — with the guards removed, this real file would
  // be read and its row serialized, failing the tests.
  await writeFile(join(dir, "outside.ts"), filler(60), "utf8");
  // Idempotent: a test may stage the same checkout twice (the
  // empty-file-note test runs both profile arms over one directory).
  await symlink(join(dir, "outside.ts"), join(repo, "src", "link.ts")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  return repo;
}

async function envFor(dir: string): Promise<NodeJS.ProcessEnv> {
  const env = COMMON_ENV();
  env.RB_REPO = await stageRepoCheckout(dir);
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

// --- the emission profile (BOOP-465) ---------------------------------------------

test("parseBenchEmission defaults to full when unset and passes every explicit value through", () => {
  // The adapter's only callers are bench runs, so unset means full.
  assert.equal(parseBenchEmission({}), "full");
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: "" }), "full");
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: "   " }), "full");
  // A comparison run reproduces the old shape explicitly.
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: "github" }), "github");
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: "full" }), "full");
  // Anything else passes through: only the exact "full" activates the
  // profile downstream, so a typo degrades to today's behavior —
  // never a contract error the PR cannot recover from.
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: "Full" }), "Full");
  assert.equal(parseBenchEmission({ BOOP_BENCH_EMISSION: " full" }), " full");
});

test("parseBenchInputs resolves the emission profile with the full default", () => {
  assert.equal(parseBenchInputs(baseEnv()).emission, "full");
  assert.equal(parseBenchInputs(baseEnv({ BOOP_BENCH_EMISSION: "github" })).emission, "github");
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
    emission: "full",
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
  // BOOP-465: the resolved emission profile rides explicitly, so the
  // pipeline's loadConfig sees it even when the caller's env was unset.
  assert.equal(env.BOOP_BENCH_EMISSION, "full");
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
    emission: "github",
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
    emission: "full",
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
    emission: "full",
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
    emission: "full",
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
    const env = await envFor(dir);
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

// --- BOOP-406: the writer's output shape --------------------------------------

test("the written file carries exactly the contract's keys, with pr equal to the corpus manifest's record", async () => {
  // docs/JUDGING_INPUT.md's file shape, asserted on the BYTES the
  // adapter writes — not on the in-memory object. The pr block is
  // corpus/manifest.json's record for PierreJanineh/TechDebtMCP#135,
  // reaching the writer through the harness's pr.json intake (with the
  // .git suffix the writer must canonicalize away) and the RB_* env.
  const dir = await mkdtemp(join(tmpdir(), "boop406-"));
  try {
    const repo = await stageRepoCheckout(dir);
    const prJsonPath = join(dir, "pr.json");
    await writeFile(
      prJsonPath,
      JSON.stringify({
        repo: "https://github.com/PierreJanineh/TechDebtMCP.git/",
        pr_number: 135,
        base: BASE,
        head: HEAD,
      }),
    );
    const env = baseEnv({
      // Deliberately case-fold RB_NWO while pr.json keeps the manifest's
      // mixed case: readBenchPrJson must match case-insensitively, and
      // the serialized URL must come from pr.json rather than fallback.
      RB_NWO: "pierrejanineh/techdebtmcp",
      RB_PR_NUMBER: "135",
      RB_REPO: repo,
      RB_PR_JSON: prJsonPath,
      RB_OUT: join(dir, "out", "findings.json"),
      RB_CONFIG_OPENROUTER_API_KEY: "bench-test-key",
      BOOP_BENCH_KEY_PATH: join(dir, "key"),
    });
    const { runImpl } = fakeRun(stateWith([{ path: "./src/pool.ts", line: 42, body: "Race." }]));
    const result = await runBenchAdapter(env, { runImpl, now: () => 10 });

    const written = JSON.parse(await readFile(env.RB_OUT ?? "", "utf8")) as Record<string, unknown>;
    // The contract's top-level keys — no extras, no omissions.
    assert.deepEqual(Object.keys(written).sort(compareCodeUnit), ["agent", "findings", "pr", "usage"]);
    // The identity record the judge cross-checks against the manifest:
    // canonical repo URL, the PR number, the base and the head commit.
    assert.deepEqual(written.pr, {
      repo: "https://github.com/PierreJanineh/TechDebtMCP",
      pr_number: 135,
      base: BASE,
      head: HEAD,
    });
    // Every finding row carries exactly the contract's five fields.
    const rows = written.findings as Array<Record<string, unknown>>;
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(compareCodeUnit), ["end_line", "file", "message", "producer", "start_line"]);
    }
    // The bytes on disk are the adapter's own file, and strict-valid.
    assert.deepEqual(written, result.file);
    assert.deepEqual(validateBenchFindingsFile(result.file), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- the emission profile end to end (BOOP-465) -------------------------------

import type { Finding } from "./types.ts";
import { compareCodeUnit } from "./lib/strings.ts";

const PROFILE_INLINES = [
  { path: "src/pool.ts", line: 42, body: "Narrator prose for B1." },
  { path: "src/other.ts", line: 7, body: "Narrator prose for F2." },
];

// The kept pool as the pipeline's final state carries it: one finding
// the narrator already inlined (same path:line), one anchored finding
// the narrator folded, one with no line, one verified non-issue.
const PROFILE_POOL: Finding[] = [
  { id: "B1", expert: "x", severity: "follow-up", title: "t", body: "Expert body for B1.", path: "src/pool.ts", line: 42 },
  { id: "F2", expert: "x", severity: "follow-up", title: "t", body: "Expert body for F2.", path: "src/lock.ts", line: 9 },
  { id: "F3", expert: "x", severity: "optional", title: "t", body: "No anchor here.", path: "src/wide.ts" },
  { id: "NI", expert: "x", severity: "info", title: "t", body: "Verified fine.", path: "src/ok.ts", line: 3, kind: "non-issue" },
];

function stateWithPool(): Partial<State> {
  return {
    review: { summary: "summary", inlineComments: PROFILE_INLINES, confidence: "medium" },
    findings: PROFILE_POOL,
    rejectedFindings: [
      { id: "R1", expert: "x", severity: "info", title: "t", body: "short", rejected_reason: "orphan" },
      { id: "R2", expert: "x", severity: "info", title: "t", body: "tiny", rejected_reason: "underweight" },
    ],
  };
}

test("the full emission profile (the unset default) merges the kept pool and reports the funnel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (line: unknown): void => {
    logs.push(String(line));
  };
  try {
    const env = await envFor(dir); // BOOP_BENCH_EMISSION unset -> the full default
    let ticks = 0;
    const { runImpl, capture } = fakeRun(stateWithPool());
    const result = await runBenchAdapter(env, { runImpl, now: () => (ticks += 10) });

    // The merged pool: inline rows first (B1 deduped — the narrator's
    // prose wins), then the folded finding the narrator never inlined.
    assert.deepEqual(
      result.file.findings.map((f) => [f.file, f.start_line, f.message]),
      [
        ["src/pool.ts", 42, "Narrator prose for B1."],
        ["src/other.ts", 7, "Narrator prose for F2."],
        ["src/lock.ts", 9, "Expert body for F2."],
      ],
    );
    assert.deepEqual(validateBenchFindingsFile(result.file), []);
    assert.deepEqual(JSON.parse(await readFile(env.RB_OUT ?? "", "utf8")), result.file);

    // The funnel: raw 6 (4 kept + 2 recorded rejections) -> kept 4 ->
    // anchored 2 -> inlined 2 -> serialized 3.
    assert.equal(result.rawFindings, 6);
    assert.equal(result.keptFindingsCount, 4);
    assert.equal(result.keptWithAnchor, 2);
    assert.equal(result.serializedFindings, 3);
    assert.equal(capture.env.BOOP_BENCH_EMISSION, "full");
    assert.ok(
      logs.some((l) => l.includes("funnel raw 6 -> kept 4 -> anchored 2 -> inlined 2 -> serialized 3")),
      `the per-PR funnel line is missing from: ${JSON.stringify(logs)}`,
    );
    assert.ok(logs.some((l) => l.includes("1 kept finding(s) without a resolvable anchor (counted, never serialized)")));
  } finally {
    console.log = originalLog;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the github emission profile keeps the file inline-only while the funnel stays measured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (line: unknown): void => {
    logs.push(String(line));
  };
  try {
    const env = await envFor(dir);
    env.BOOP_BENCH_EMISSION = "github";
    let ticks = 0;
    const { runImpl, capture } = fakeRun(stateWithPool());
    const result = await runBenchAdapter(env, { runImpl, now: () => (ticks += 10) });

    // Byte-identity with the pre-BOOP-465 shape: the file is exactly
    // what the inline-only serializer writes.
    const expected = serializeBenchFindings({
      identity: { repo: "https://github.com/owner/repo", prNumber: 1938, base: BASE, head: HEAD },
      agent: "my-reviewer",
      inlineComments: PROFILE_INLINES,
      timeInMs: 10,
    }).file;
    assert.deepEqual(result.file, expected);
    assert.deepEqual(JSON.parse(await readFile(env.RB_OUT ?? "", "utf8")), result.file);

    // The pool was still measured — the comparison run's funnel shows
    // what the inline-only shape dropped.
    assert.equal(result.keptFindingsCount, 4);
    assert.equal(result.keptWithAnchor, 2);
    assert.equal(result.serializedFindings, 2);
    assert.equal(capture.env.BOOP_BENCH_EMISSION, "github");
    assert.ok(logs.some((l) => l.includes("pool not merged (profile github)")));
  } finally {
    console.log = originalLog;
    await rm(dir, { recursive: true, force: true });
  }
});

test("an explicit BOOP_BENCH_EMISSION=full behaves exactly like the unset default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  try {
    const env = await envFor(dir);
    env.BOOP_BENCH_EMISSION = "full";
    const { runImpl, capture } = fakeRun(stateWithPool());
    const result = await runBenchAdapter(env, { runImpl, now: () => 10 });
    assert.equal(result.file.findings.length, 3);
    assert.equal(result.serializedFindings, 3);
    assert.equal(result.keptWithAnchor, 2);
    assert.equal(capture.env.BOOP_BENCH_EMISSION, "full");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pool anchors are verified against the checkout: beyond-EOF, missing, escaping and symlinked paths are counted, never serialized", async () => {
  // The adapter probes every pool anchor against the real checkout
  // (RB_REPO, staged by envFor with 60-line files): the path must exist
  // and the line must fall inside the file. A row that fails is
  // counted in the funnel, never written:
  //   - line 61 on a 60-line file is past the EOF edge (the bound is
  //     inclusive; the trailing newline is popped before counting);
  //   - src/ghost.ts does not exist;
  //   - ../outside.ts points at a REAL file staged outside the
  //     checkout. Two independent checks keep it unserialized: the
  //     lexical `..` guard rejects it before any fs access (pinned by
  //     "the interior-`..` guard rejects a path before any fs access"),
  //     and the resolved-path containment rejects it even if the guard
  //     is removed (this row);
  //   - src/link.ts is a committed symlink to that same outside file —
  //     readFile follows it, so containment is checked on the resolved
  //     path (removing the realpath check fails this test too).
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  try {
    const env = await envFor(dir);
    const { runImpl } = fakeRun({
      review: { summary: "summary", inlineComments: [], confidence: "medium" },
      findings: [
        { id: "R-1", expert: "x", severity: "blocking", title: "t", body: "Inside the file.", path: "src/pool.ts", line: 42 },
        { id: "R-2", expert: "x", severity: "optional", title: "t", body: "On the last line.", path: "src/pool.ts", line: 60 },
        { id: "R-3", expert: "x", severity: "optional", title: "t", body: "One past the end.", path: "src/pool.ts", line: 61 },
        { id: "R-4", expert: "x", severity: "optional", title: "t", body: "No such file.", path: "src/ghost.ts", line: 3 },
        { id: "R-5", expert: "x", severity: "optional", title: "t", body: "Escapes the checkout.", path: "../outside.ts", line: 1 },
        { id: "R-6", expert: "x", severity: "optional", title: "t", body: "Through a symlink.", path: "src/link.ts", line: 42 },
      ],
    });
    const result = await runBenchAdapter(env, { runImpl, now: () => 10 });
    assert.deepEqual(
      result.file.findings.map((f) => [f.file, f.start_line]),
      [
        ["src/pool.ts", 42],
        ["src/pool.ts", 60],
      ],
    );
    assert.equal(result.keptFindingsCount, 6);
    assert.equal(result.keptWithAnchor, 2);
    assert.deepEqual(validateBenchFindingsFile(result.file), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unresolvable checkout root fails closed: every anchor is counted, none serialized", async () => {
  // repoRootReal is null when realpath(RB_REPO) rejects — a checkout
  // that cannot even be resolved must not yield serialized anchors.
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  try {
    const env = await envFor(dir);
    env.RB_REPO = join(dir, "missing-checkout");
    const { runImpl } = fakeRun({
      review: { summary: "summary", inlineComments: [], confidence: "medium" },
      findings: [
        { id: "R-1", expert: "x", severity: "blocking", title: "t", body: "Would pass on a real checkout.", path: "src/pool.ts", line: 42 },
      ],
    });
    const result = await runBenchAdapter(env, { runImpl, now: () => 10 });
    assert.equal(result.keptFindingsCount, 1);
    assert.equal(result.keptWithAnchor, 0);
    assert.equal(result.serializedFindings, 0);
    assert.deepEqual(result.file.findings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the interior-`..` guard rejects a path before any fs access", async () => {
  // The lexical guard's purpose is that an escape path never reaches
  // the fs at all (not even a realpath). With the guard removed, the
  // spy below sees a `..` argument and fails — the funnel outcome
  // alone cannot distinguish the two checks.
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  try {
    const env = await envFor(dir);
    const realFs = await import("node:fs/promises");
    const probeArgs: string[] = [];
    const spyFs = {
      readFile: async (p: string, enc?: unknown) => {
        probeArgs.push(`readFile:${p}`);
        return (realFs.readFile as (a: string, b: unknown) => Promise<string>)(p, enc);
      },
      realpath: async (p: string) => {
        probeArgs.push(`realpath:${p}`);
        return realFs.realpath(p);
      },
      mkdir: realFs.mkdir,
      writeFile: realFs.writeFile,
      rename: realFs.rename,
      chmod: realFs.chmod,
    } as unknown as typeof realFs;
    const { runImpl } = fakeRun({
      review: { summary: "summary", inlineComments: [], confidence: "medium" },
      findings: [
        { id: "R-5", expert: "x", severity: "optional", title: "t", body: "Escapes.", path: "../outside.ts", line: 1 },
      ],
    });
    const result = await runBenchAdapter(env, { runImpl, now: () => 10, fs: spyFs });
    assert.equal(result.serializedFindings, 0);
    // The root resolution is the one legitimate call; the escape path
    // itself must never appear in a probe argument.
    assert.ok(
      probeArgs.every((arg) => !arg.split(":")[1]?.includes("..")),
      `an escape path reached the fs: ${JSON.stringify(probeArgs)}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the wall-clock bound covers the anchor verification, and the write lands atomically", async () => {
  // runImpl resolves immediately; the PROBE then stalls past the 1s
  // budget. If the timer were cleared before the verification (the
  // pre-fd41733b shape), onDeadline would never fire. Timing the fire
  // here proves the bound covers the post-run work — and with the
  // atomic write, nothing sits half-written at RB_OUT while the timer
  // is still armed.
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  try {
    const env = await envFor(dir);
    env.BOOP_BENCH_WALL_CLOCK_MS = "1000"; // clamps to the 1s timer floor
    const outPath = env.RB_OUT as string;
    const realFs = await import("node:fs/promises");
    const writeTargets: string[] = [];
    const renames: Array<[string, string]> = [];
    const spyFs = {
      readFile: realFs.readFile,
      realpath: async (p: string) => {
        // Stall only the probe's file paths (under repo/src), not the
        // checkout-root resolution.
        if (p.includes(`${sep}repo${sep}src${sep}`)) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return realFs.realpath(p);
      },
      mkdir: realFs.mkdir,
      writeFile: async (p: string, data: string, opts?: unknown) => {
        writeTargets.push(p);
        return (realFs.writeFile as (a: string, b: string, c?: unknown) => Promise<void>)(p, data, opts);
      },
      rename: async (from: string, to: string) => {
        renames.push([from, to]);
        return realFs.rename(from, to);
      },
      chmod: realFs.chmod,
    } as unknown as typeof realFs;
    let deadlineFired = false;
    let outExistedAtDeadline: boolean | null = null;
    const { runImpl } = fakeRun(stateWithPool());
    const result = await runBenchAdapter(env, {
      runImpl,
      now: () => 10,
      fs: spyFs,
      onDeadline: () => {
        deadlineFired = true;
        outExistedAtDeadline = existsSync(outPath);
      },
    });
    assert.equal(deadlineFired, true, "the bound must still be armed during anchor verification");
    assert.equal(outExistedAtDeadline, false, "no findings file may exist while the deadline is armed");
    // The atomic write: bytes go to a sibling temp path, then rename.
    assert.ok(
      writeTargets.some((p) => p === `${outPath}.tmp`),
      `the findings bytes must land at the temp path first: ${JSON.stringify(writeTargets)}`,
    );
    assert.ok(
      !writeTargets.includes(outPath),
      "the findings file must only appear via rename, never a direct write",
    );
    assert.deepEqual(renames, [[`${outPath}.tmp`, outPath]]);
    assert.equal(result.serializedFindings, 3);
    assert.deepEqual(JSON.parse(await readFile(outPath, "utf8")), result.file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unrecognized emission profile value degrades to the comparison shape and says so", async () => {
  // The settled gate is exact-match: only "full" activates the profile,
  // so a case typo ("Full") silently produces the capped comparison
  // shape. The behavior stands; the run log must name it, because a
  // silent cap corrupts the A/B's baseline.
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: unknown): void => {
    errors.push(String(line));
  };
  try {
    const env = await envFor(dir);
    env.BOOP_BENCH_EMISSION = "Full";
    const { runImpl, capture } = fakeRun(stateWithPool());
    const result = await runBenchAdapter(env, { runImpl, now: () => 10 });
    // The comparison shape: inline-only file, pool measured.
    assert.deepEqual(
      result.file.findings.map((f) => [f.file, f.start_line]),
      [
        ["src/pool.ts", 42],
        ["src/other.ts", 7],
      ],
    );
    assert.equal(result.keptWithAnchor, 2);
    assert.equal(capture.env.BOOP_BENCH_EMISSION, "Full");
    assert.ok(
      errors.some((l) => l.includes("not a recognized profile") && l.includes("Full")),
      `unrecognized-profile warning missing from: ${JSON.stringify(errors)}`,
    );
  } finally {
    console.error = originalError;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- the composition seam: env -> buildBenchRunnerEnv -> loadConfig -> buildBoopPrompt ---

test("the emission profile is threaded end to end into the narrator prompt", async () => {
  // BOOP_BENCH_EMISSION is a string literal in buildBenchRunnerEnv and
  // again in loadConfig; this composition joins them, so a one-sided
  // rename fails here instead of silently leaving the child narrator
  // under the 3-8 cap.
  const runnerEnvFor = (emission: string): NodeJS.ProcessEnv =>
    buildBenchRunnerEnv({
      nwo: "owner/repo",
      prNumber: 1,
      base: BASE,
      head: HEAD,
      repoDir: "/work/repo",
      configSrc: "/cfg",
      keyPath: "/tmp/key",
      model: null,
      emission,
      baseEnv: {},
    });
  const promptDeps = {
    fs: {
      readFile: async (p: string) => {
        if (p === "/cfg/skills/boop/SKILL.md") return "skill body\n";
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
    },
    execFile: () => {},
    paths: { repoDir: "/work/repo", configSrc: "/cfg" },
    log: () => {},
    retries: { skill: 1, lens: 1 },
  };

  const fullCtx = loadConfig(runnerEnvFor("full"));
  assert.equal(fullCtx.benchEmission, "full");
  const fullPrompt = await buildBoopPrompt(fullCtx, promptDeps);
  assert.match(fullPrompt, /Bench mode: emit EVERY actionable finding/);

  // The comparison profile must leave the product prompt untouched.
  const githubCtx = loadConfig(runnerEnvFor("github"));
  assert.equal(githubCtx.benchEmission, "github");
  const githubPrompt = await buildBoopPrompt(githubCtx, promptDeps);
  assert.doesNotMatch(githubPrompt, /Bench mode:/);
  assert.match(githubPrompt, /surface 3-8 of the most important/);
});

// --- the empty-file note, one test per arm --------------------------------------

test("the empty-file note names its cause under each emission profile", async () => {
  // The note's condition changed shape with the profile; one run per
  // arm so a wrong condition cannot ship silently. The state is the
  // same for both: no inline comments, one kept finding with no
  // resolvable anchor — the file comes out empty either way.
  const dir = await mkdtemp(join(tmpdir(), "boop465-"));
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (line: unknown): void => {
    logs.push(String(line));
  };
  try {
    const { runImpl } = fakeRun({
      review: { summary: "summary", inlineComments: [], confidence: "medium" },
      findings: [
        { id: "F3", expert: "x", severity: "optional", title: "t", body: "No anchor here.", path: "src/wide.ts" },
      ],
    });

    // Full profile (the unset default): the pool was considered and
    // nothing serialized, because the kept finding had no anchor.
    await runBenchAdapter(await envFor(dir), { runImpl, now: () => 10 });
    assert.ok(
      logs.some((l) =>
        l.includes("none serialized — every kept finding was a verified non-issue or lacked a resolvable anchor or message"),
      ),
      `full-profile note missing from: ${JSON.stringify(logs)}`,
    );

    // Github profile: the pool was never merged, so the file is empty
    // because the narrator posted no inline comments.
    logs.length = 0;
    const githubEnv = await envFor(dir);
    githubEnv.BOOP_BENCH_EMISSION = "github";
    await runBenchAdapter(githubEnv, { runImpl, now: () => 10 });
    assert.ok(
      logs.some((l) =>
        l.includes("the narrator posted no inline comments — the findings file is empty because every anchor was folded into the summary"),
      ),
      `github-profile note missing from: ${JSON.stringify(logs)}`,
    );
  } finally {
    console.log = originalLog;
    await rm(dir, { recursive: true, force: true });
  }
});

test("O2: every bench-owned seam is applied last — a caller value can never win", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = await envFor(dir);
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
    const env = await envFor(dir);
    const { runImpl } = fakeRun({ parseFailed: true, failureReason: "summary empty" });
    await assert.rejects(runBenchAdapter(env, { runImpl }), /did not complete/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function replayReport(overrides: Partial<ReplayReport> = {}): ReplayReport {
  return {
    recorded_model_calls: 0,
    recorded_tool_calls: 0,
    model_hits: 0,
    model_misses: 0,
    tool_hits: 0,
    tool_misses: 0,
    decision_misses: 0,
    model_unavailable: 0,
    tool_unavailable: 0,
    unused_model_calls: [],
    unused_tool_calls: [],
    ...overrides,
  };
}

test("runBenchAdapter passes the replay runtime through and needs no provider key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = await envFor(dir);
    // A replay must not require the bench credential.
    delete env.RB_CONFIG_OPENROUTER_API_KEY;
    delete env.OPENROUTER_API_KEY;
    const replay: ReplayRuntime = {
      model: async () => {
        throw new Error("unused in this test");
      },
      tool: async () => {
        throw new Error("unused in this test");
      },
      decision: async () => {
        throw new Error("unused in this test");
      },
      report: () => replayReport(),
    };
    const { runImpl, capture } = fakeRun(
      stateWith([{ path: "src/pool.ts", line: 42, body: "recorded finding" }]),
    );
    await runBenchAdapter(env, { runImpl, replay });
    assert.equal(capture.overrides?.replay, replay);
    // The dummy replay key is not the caller's bench key path.
    assert.notEqual(
      capture.env.BOOP_OPENROUTER_API_KEY_PATH,
      env.BOOP_BENCH_KEY_PATH,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runBenchAdapter refuses to write findings when the replay missed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = await envFor(dir);
    const replay: ReplayRuntime = {
      model: async () => {
        throw new Error("unused in this test");
      },
      tool: async () => {
        throw new Error("unused in this test");
      },
      decision: async () => {
        throw new Error("unused in this test");
      },
      report: () => replayReport({ model_misses: 1, decision_misses: 1 }),
    };
    const { runImpl } = fakeRun(
      stateWith([{ path: "src/pool.ts", line: 42, body: "would be written" }]),
    );
    await assert.rejects(
      runBenchAdapter(env, { runImpl, replay }),
      /replay missed 1 model request/,
    );
    assert.equal(existsSync(env.RB_OUT ?? ""), false, "no findings file on a replay miss");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the hard wall-clock bound fires mid-run and invokes the deadline hook", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop384-"));
  try {
    const env = await envFor(dir);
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
    callOpenRouter: async () => {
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
    expertOverrides: {
      "regression-hunter": async () => ({ findings: STUB_FINDINGS, telemetry: null }),
      "test-quality": async () => ({ findings: [], telemetry: null }),
      "api-design": async () => ({ findings: [], telemetry: null }),
    },
    runNarrator: async (_apiKey: unknown, _ctx: unknown, deps: { postStatus: (s: string) => Promise<void> }) => {
      await deps.postStatus("review");
      return STUB_REVIEW;
    },
    // Capture the env the pipeline is configured with, mid-run. The
    // survey is the stage that reads the change now, so it is where
    // the mid-run env is observed.
    runContractSurvey: async (
      _ctx: unknown,
      deps: { env: Record<string, string | undefined> },
    ) => {
      captured.depsEnv = { ...deps.env };
      return { cards: [], telemetry: null, rejected: [] };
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
    assert.ok(captured.transportCalls > 0, "the model-call stub was never reached — LLM calls would have gone live");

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
      callOpenRouter: async () => {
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

// --- the run's cost accounting (#1380) -----------------------------------------

test("parseBenchUsageDir reads the accounting directory and treats blank as unset", () => {
  assert.equal(parseBenchUsageDir({}), null);
  assert.equal(parseBenchUsageDir({ BOOP_BENCH_USAGE_DIR: "" }), null);
  assert.equal(parseBenchUsageDir({ BOOP_BENCH_USAGE_DIR: "   " }), null);
  assert.equal(parseBenchUsageDir({ BOOP_BENCH_USAGE_DIR: "/runs/u" }), "/runs/u");
  assert.equal(
    parseBenchInputs(baseEnv({ BOOP_BENCH_USAGE_DIR: "/runs/u" })).usageDir,
    "/runs/u",
  );
});

test("benchUsageFileName names the accounting file after the findings file", () => {
  assert.equal(
    benchUsageFileName("/runs/findings/owner_repo_1-deadbeef.json"),
    "/runs/findings/owner_repo_1-deadbeef.usage.json",
  );
});

test("summarizeBenchUsage sums the run's own telemetry rows into model calls and tokens", () => {
  const lensRow = {
    lens: "packet-1",
    model: "m",
    provider: "p",
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 0,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    stepCount: 3,
  };
  const decisionRow = { ...lensRow, lens: "decisions:verdict", inputTokens: 10, outputTokens: 2, stepCount: 1 };
  const stageRow = {
    model: "m",
    provider: "p",
    inputTokens: 50,
    outputTokens: 5,
    totalTokens: 55,
    reasoningTokens: 0,
    cacheReadTokens: 1,
    cacheWriteTokens: 0,
    costUsd: 0.02,
    costPromptUsd: 0,
    costCompletionUsd: 0,
    costUpstreamUsd: 0,
    isByok: false,
    serverToolCallsExecuted: 0,
    serverToolCallsRequested: 0,
    stepCount: 2,
  };
  const usage = summarizeBenchUsage(
    {
      lensTelemetry: [lensRow],
      walkthroughTelemetry: stageRow,
      review: { summary: "s", inlineComments: [], confidence: "medium", telemetry: stageRow },
    } as never,
    [decisionRow],
  );
  // 3 (lens) + 1 (decision) + 2 + 2 (the two stage rows).
  assert.equal(usage.modelCalls, 8);
  assert.equal(usage.promptTokens, 100 + 10 + 50 + 50);
  assert.equal(usage.completionTokens, 20 + 2 + 5 + 5);
  assert.equal(usage.totalTokens, usage.promptTokens + usage.completionTokens);
  assert.equal(usage.cachedTokens, 5 + 5 + 1 + 1);
  assert.ok(Math.abs(usage.costUsd - (0.01 + 0.01 + 0.02 + 0.02)) < 1e-9);
  assert.deepEqual(usage.rows, { lens: 1, decision: 1, stage: 2 });
});

test("summarizeBenchUsage reports nothing for a run that made no model call", () => {
  const usage = summarizeBenchUsage({} as never);
  assert.equal(usage.modelCalls, 0);
  assert.equal(usage.totalTokens, 0);
  assert.deepEqual(usage.rows, { lens: 0, decision: 0, stage: 0 });
});

test("the adapter reports the run's cost in the findings file and in the accounting file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bench-usage-"));
  try {
    const env = await envFor(dir);
    env.BOOP_BENCH_USAGE_DIR = join(dir, "usage");
    const lensRow = {
      lens: "packet-1",
      model: "m",
      provider: "p",
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.25,
      stepCount: 2,
    };
    const { runImpl, capture } = fakeRun({
      ...stateWith([]),
      lensTelemetry: [lensRow],
    });
    let ticks = 0;
    const result = await runBenchAdapter(env, { runImpl, now: () => (ticks += 10) });

    // The findings file carries the token spend: the judge reads these
    // fields, so the run's cost is readable from the artifact the run
    // already writes.
    const written = JSON.parse(await readFile(env.RB_OUT ?? "", "utf8")) as {
      usage?: Record<string, number>;
    };
    assert.equal(written.usage?.prompt_tokens, 100);
    assert.equal(written.usage?.completion_tokens, 20);
    assert.equal(written.usage?.total_tokens, 120);
    assert.equal(written.usage?.cost_usd, 0.25);
    assert.equal(written.usage?.time_in_ms, 10);
    assert.deepEqual(validateBenchFindingsFile(written), []);

    // The accounting file holds the model-call count, which the
    // contract's usage block has no field for.
    assert.ok(result.usagePath, "the accounting file was written");
    const accounting = JSON.parse(await readFile(result.usagePath ?? "", "utf8")) as {
      model_calls?: number;
      total_tokens?: number;
      pr_key?: string;
    };
    assert.equal(accounting.model_calls, 2);
    assert.equal(accounting.total_tokens, 120);
    assert.equal(accounting.pr_key, "owner_repo_1938-16a54f0f");

    // The decision rows the run pushed are the adapter's own collector:
    // a stage that pushes a row during the run must land in the
    // accounting.
    const decisionRows = capture.overrides?.decideLensTelemetry as
      | Array<typeof lensRow>
      | undefined;
    assert.ok(Array.isArray(decisionRows), "the adapter owns the decision-row collector");
    const pushingRun: BenchRunImpl = async (runEnv, overrides) => {
      (overrides?.decideLensTelemetry as Array<typeof lensRow>).push({
        ...lensRow,
        stepCount: 1,
      });
      return runImpl(runEnv, overrides);
    };
    const second = await runBenchAdapter(env, { runImpl: pushingRun, now: () => (ticks += 10) });
    assert.equal(second.usage.modelCalls, 3, "the decision row's call counts");
    assert.equal(second.usage.rows.decision, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run with no model call reports no token spend, only the wall clock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bench-usage-empty-"));
  try {
    const env = await envFor(dir);
    const { runImpl } = fakeRun(stateWith([]));
    let ticks = 0;
    const result = await runBenchAdapter(env, { runImpl, now: () => (ticks += 10) });
    assert.equal(result.usage.modelCalls, 0);
    assert.deepEqual(result.file.usage, { time_in_ms: 10 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
