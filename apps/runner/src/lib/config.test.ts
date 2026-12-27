import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  MAX_PR_BODY_BYTES,
  MAX_PR_TITLE_BYTES,
  STE_POLISHER_TIMEOUT_MS,
  autoFixWorstCaseMs,
  loadConfig,
  parseCsvList,
  parseProviderPreferences,
  stePolisherWorstCaseMs,
} from "./config.ts";
import { isEnabled } from "./flags.ts";

const openrouterContract = JSON.parse(
  readFileSync(new URL("./testdata/boop443-openrouter-env-contract.json", import.meta.url), "utf8"),
) as { envName: string; platformPath: string; tenantPath: string };

// The isolated mode's two path env vars are stamped by the receiver
// as Go literals and read here as TypeScript. Each side's test
// holding its own copy means a one-sided rename leaves every suite
// green while isolated reviews lose the cache borrow and share the
// image-pinned index directory. The contract is one file, read by
// both suites - the same pattern the OpenRouter key uses.
const isolatedContract = JSON.parse(
  readFileSync(new URL("./testdata/boop551-isolated-env-contract.json", import.meta.url), "utf8"),
) as { cacheDirEnvName: string; tokenadeDirEnvName: string };

const validEnv = {
  PR_OWNER: "qubitquilt",
  PR_REPO: "boop",
  PR_NUMBER: "42",
  PR_HEAD_SHA: "87bcc09abcdef0123456789abcdef0123456789",
  PR_BASE_REF: "main",
  BOOP_GITHUB_TOKEN_PATH: "/fake/github-token",
};

test("loadConfig parses required vars", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.prOwner, "qubitquilt");
  assert.equal(ctx.prRepo, "boop");
  assert.equal(ctx.prNumber, "42");
  assert.equal(ctx.prHeadSha, "87bcc09abcdef0123456789abcdef0123456789");
  assert.equal(ctx.prBaseRef, "main");
  assert.equal(ctx.githubTokenPath, "/fake/github-token");
  assert.equal(ctx.runnerProfile, "review");
});

test("loadConfig parses optional vars", () => {
  const ctx = loadConfig({
    ...validEnv,
    PR_PREVIOUS_HEAD_SHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    BOOP_STATUS_COMMENT_ID: "111",
    BOOP_REACTION_COMMENT_ID: "222",
    BOOP_REVIEW_NUMBER: "3",
    BOOP_BOT_LOGIN: "booppr[bot]",
    BOOP_SKIP_SKILL: "1",
    BOOP_DEBUG: "1",
  });
  assert.equal(ctx.previousHeadSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(ctx.statusCommentId, 111);
  assert.equal(ctx.reactionCommentId, 222);
  assert.equal(ctx.reviewNumber, 3);
  assert.equal(ctx.botLogin, "booppr[bot]");
  assert.equal(ctx.skipSkill, true);
  assert.equal(ctx.debug, true);
});

test("loadConfig defaults tenantRepo + repoMountPath to null", () => {
  // BOOP-15: without BOOP_TENANT_REPO the runner takes
  // the legacy clone-only path (single-tenant cluster).
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.tenantRepo, null);
  assert.equal(ctx.repoMountPath, null);
});

test("loadConfig parses BOOP_TENANT_REPO and BOOP_REPO_MOUNT_PATH", () => {
  // BOOP-15: tenantRepo is the (tenant, owner, name)
  // triple (encoded as `<tenant>/<owner>-<name>`); the
  // runner switches to the cached path when this is
  // set. repoMountPath is the on-PVC subPath; the
  // runner logs it without re-deriving.
  const ctx = loadConfig({
    ...validEnv,
    BOOP_TENANT_REPO: "acme/qubitquilt-boop",
    BOOP_REPO_MOUNT_PATH: "/work",
  });
  assert.equal(ctx.tenantRepo, "acme/qubitquilt-boop");
  assert.equal(ctx.repoMountPath, "/work");
});

test("loadConfig defaults the bench emission profile to null (BOOP-465)", () => {
  // Product review Jobs never carry BOOP_BENCH_EMISSION, so the gate
  // reads null and the prompt keeps today's shape.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.benchEmission, null);
});

test("loadConfig parses BOOP_BENCH_EMISSION verbatim (BOOP-465)", () => {
  // Only the exact "full" activates the bench profile downstream;
  // "github" (the comparison run's old-shape value) and any other
  // value pass through untouched — the gate is the caller's.
  assert.equal(loadConfig({ ...validEnv, BOOP_BENCH_EMISSION: "full" }).benchEmission, "full");
  assert.equal(loadConfig({ ...validEnv, BOOP_BENCH_EMISSION: "github" }).benchEmission, "github");
});

test("loadConfig defaults the build stamp to dev/unknown (wave 1a)", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.boopVersion, "dev");
  assert.equal(ctx.boopCommit, "unknown");
});

test("loadConfig parses BOOP_VERSION / BOOP_COMMIT verbatim (wave 1a)", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_VERSION: "1.2.3", BOOP_COMMIT: "abc123" });
  assert.equal(ctx.boopVersion, "1.2.3");
  assert.equal(ctx.boopCommit, "abc123");
});

test("loadConfig falls back to default secret paths", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_GITHUB_TOKEN_PATH: "" });
  assert.equal(ctx.githubTokenPath, "/secrets/github-token");
  assert.equal(ctx.openrouterKeyPath, openrouterContract.platformPath);
});

test("loadConfig reads shared OpenRouter paths with review and retro inputs", () => {
  const { envName, platformPath, tenantPath } = openrouterContract;
  assert.ok(envName && platformPath && tenantPath);
  assert.notEqual(platformPath, tenantPath);
  for (const env of [validEnv, { BOOP_RETRO_MODE: "1" }]) {
    for (const path of [platformPath, tenantPath, "/custom/contract-check"]) {
      assert.equal(loadConfig({ ...env, [envName]: path }).openrouterKeyPath, path);
    }
    assert.equal(loadConfig(env).openrouterKeyPath, platformPath);
  }
});

test("loadConfig honours explicit secret paths", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_GITHUB_TOKEN_PATH: "/custom/key",
    BOOP_OPENROUTER_API_KEY_PATH: "/custom/key2",
  });
  assert.equal(ctx.githubTokenPath, "/custom/key");
  assert.equal(ctx.openrouterKeyPath, "/custom/key2");
});

test("loadConfig rejects missing PR_OWNER", () => {
  const env = { ...validEnv };
  delete env.PR_OWNER;
  assert.throws(() => loadConfig(env), /PR_OWNER/);
});

test("loadConfig rejects missing PR_REPO", () => {
  const env = { ...validEnv };
  delete env.PR_REPO;
  assert.throws(() => loadConfig(env), /PR_REPO/);
});

test("loadConfig rejects missing PR_NUMBER", () => {
  const env = { ...validEnv };
  delete env.PR_NUMBER;
  assert.throws(() => loadConfig(env), /PR_NUMBER/);
});

test("loadConfig rejects missing PR_HEAD_SHA", () => {
  const env = { ...validEnv };
  delete env.PR_HEAD_SHA;
  assert.throws(() => loadConfig(env), /PR_HEAD_SHA/);
});

test("loadConfig init mode does not require PR_NUMBER or PR_HEAD_SHA", () => {
  const env = { ...validEnv, BOOP_INIT_MODE: "1" };
  delete env.PR_NUMBER;
  delete env.PR_HEAD_SHA;
  const ctx = loadConfig(env);
  assert.equal(ctx.prOwner, "qubitquilt");
  assert.equal(ctx.prRepo, "boop");
  assert.equal(ctx.prBaseRef, "main");
});

test("loadConfig init mode still requires PR_OWNER, PR_REPO, and PR_BASE_REF", () => {
  for (const name of ["PR_OWNER", "PR_REPO", "PR_BASE_REF"]) {
    const env: NodeJS.ProcessEnv = { ...validEnv, BOOP_INIT_MODE: "1" };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(`missing required env var: ${name}`));
  }
});

test("loadConfig accepts input without PR env vars in retro mode and rejects it in review mode", () => {
  const env = {
    BOOP_RETRO_MODE: "1",
    [openrouterContract.envName]: openrouterContract.tenantPath,
  };
  assert.throws(() => loadConfig({ ...env, BOOP_RETRO_MODE: "0" }), /PR_OWNER/);
  const ctx = loadConfig(env);
  assert.equal(ctx.openrouterKeyPath, openrouterContract.tenantPath);
});

test("loadConfig retro mode does not weaken init mode's PR requirements", () => {
  assert.throws(() => loadConfig({ BOOP_RETRO_MODE: "1", BOOP_INIT_MODE: "1" }), /PR_OWNER/);
});

test("loadConfig rejects missing PR_BASE_REF", () => {
  const env = { ...validEnv };
  delete env.PR_BASE_REF;
  assert.throws(() => loadConfig(env), /PR_BASE_REF/);
});

test("loadConfig without BOOP_GITHUB_TOKEN_PATH is local mode, not a throw", () => {
  // The token is the Job's credential; a `bun run review` on a
  // workstation sets no pointer and gets the no-GitHub path.
  const env = { ...validEnv };
  delete env.BOOP_GITHUB_TOKEN_PATH;
  assert.equal(loadConfig(env).localReview, true);
});

test("loadConfig reads BOOP_PROFILE and defaults to review", () => {
  assert.equal(loadConfig({ ...validEnv, BOOP_PROFILE: "review-autofix" }).runnerProfile, "review-autofix");
  assert.equal(loadConfig(validEnv).runnerProfile, "review");
});

test("loadConfig rejects non-positive integer for status comment", () => {
  const env = { ...validEnv, BOOP_STATUS_COMMENT_ID: "0" };
  const ctx = loadConfig(env);
  assert.equal(ctx.statusCommentId, null);
});

test("loadConfig rejects non-numeric status comment", () => {
  const env = { ...validEnv, BOOP_STATUS_COMMENT_ID: "abc" };
  const ctx = loadConfig(env);
  assert.equal(ctx.statusCommentId, null);
});

test("loadConfig defaults reviewNumber to 1 when unset", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.reviewNumber, 1);
});

test("loadConfig defaults reviewNumber to 1 when invalid", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_REVIEW_NUMBER: "foo" });
  assert.equal(ctx.reviewNumber, 1);
});

// BOOP_TOOLS_ENABLED is the operator kill switch for
// the agent tool set. Default `true` so tool execution is on
// by default; setting the env var to "0" disables it. The flag
// is read once at loadConfig and threaded through to the
// runNarrator + experts paths via ctx.toolsEnabled.
test("loadConfig defaults toolsEnabled to true", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.toolsEnabled, true);
});

test("loadConfig reads BOOP_TOOLS_ENABLED=0 into toolsEnabled: false", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_TOOLS_ENABLED: "0",
  });
  assert.equal(ctx.toolsEnabled, false);
});

// repoDir + configSrc flow through loadConfig like every other
// config field (BOOP_REPO_DIR / BOOP_CONFIG_SRC env overrides for
// local dev; defaults preserve the K8s production mounts). Unlike
// the old module-level constants, tests vary them via the env
// fixture instead of polluting process.env at import time.
test("loadConfig defaults repoDir to /work/repo", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.repoDir, "/work/repo");
});

test("loadConfig reads BOOP_REPO_DIR into repoDir", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_REPO_DIR: "/tmp/repo",
  });
  assert.equal(ctx.repoDir, "/tmp/repo");
});

// BOOP-551: the isolated mode's two path env vars. The runner half
// of the contract the receiver stamps: the shared git cache the
// review borrows objects from, and the directory this review's
// structural index lives in. A typo in either would fail nothing
// here and would leave concurrent reviews sharing the image-pinned
// index directory.
test("loadConfig leaves the isolated paths unset by default", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.tenantCacheDir, null);
  assert.equal(ctx.tokenadeDir, null);
});

test("loadConfig reads the isolated mode's two path env vars", () => {
  const ctx = loadConfig({
    ...validEnv,
    [isolatedContract.cacheDirEnvName]: "/work/repo",
    [isolatedContract.tokenadeDirEnvName]: "/job/.tokenade",
  });
  assert.equal(ctx.tenantCacheDir, "/work/repo");
  assert.equal(ctx.tokenadeDir, "/job/.tokenade");
});

test("loadConfig defaults configSrc to /home/runner/.config/runner", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.configSrc, "/home/runner/.config/runner");
});

test("loadConfig reads BOOP_CONFIG_SRC into configSrc", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_CONFIG_SRC: "/tmp/config",
  });
  assert.equal(ctx.configSrc, "/tmp/config");
});

// --- Q1 2026 "let it fly" timeouts --------------------------------------

test("loadConfig defaults runnerCallTimeoutMs to the 25-min ceiling", () => {
  // Historical default (predates the Q1 2026 "let it fly"
  // expansion). Held for back-compat; operators who want a
  // smaller budget set BOOP_RUNNER_CALL_TIMEOUT_MS explicitly.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.runnerCallTimeoutMs, 25 * 60 * 1000);
});

test("loadConfig honours BOOP_RUNNER_CALL_TIMEOUT_MS override", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_RUNNER_CALL_TIMEOUT_MS: "120000",
  });
  assert.equal(ctx.runnerCallTimeoutMs, 120_000);
});

test("loadConfig falls back to the default when BOOP_RUNNER_CALL_TIMEOUT_MS is malformed", () => {
  // loadConfig floors at 1_000 ms (parsePositiveIntWithDefault)
  // so a fat-fingered "0" or "abc" doesn't silently kill the
  // run with a 0 ms timeout.
  const ctx = loadConfig({
    ...validEnv,
    BOOP_RUNNER_CALL_TIMEOUT_MS: "abc",
  });
  assert.equal(ctx.runnerCallTimeoutMs, 25 * 60 * 1000);
});

test("loadConfig defaults expertTimeoutMs to 15 min (Q1 2026)", () => {
  // The default was 5 min (300_000) pre-Q1-2026; bumped to 15
  // min so a slow model with a complex review (many file reads
  // + git diffs) doesn't hit the timeout. Experts run in
  // parallel — wall time is bounded by the slowest expert,
  // not the sum.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.expertTimeoutMs, 15 * 60 * 1000);
});

test("loadConfig honours BOOP_EXPERT_TIMEOUT_MS override", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_EXPERT_TIMEOUT_MS: "1800000", // 30 min
  });
  assert.equal(ctx.expertTimeoutMs, 1_800_000);
});

test("loadConfig defaults expertConcurrency to 3 and honours the override", () => {
  // The bound that makes the parallel dispatch survivable: the
  // account's in-flight budget, not the model, is what the
  // 2026-08-29 boop-214 incident exhausted. 1 is the old
  // sequential run.
  assert.equal(loadConfig(validEnv).expertConcurrency, 3);
  assert.equal(
    loadConfig({ ...validEnv, BOOP_EXPERT_CONCURRENCY: "1" }).expertConcurrency,
    1,
    "1 must stay reachable — it is the escape hatch",
  );
  assert.equal(
    loadConfig({ ...validEnv, BOOP_EXPERT_CONCURRENCY: "5" }).expertConcurrency,
    5,
  );
});

test("loadConfig falls back to the default when BOOP_EXPERT_CONCURRENCY is unusable", () => {
  // A value below 1 would disable the dispatch entirely, and a
  // non-number would silently mean "no bound" — both fall back
  // to the default instead.
  for (const raw of ["", "0", "-2", "many", "3.5"]) {
    assert.equal(
      loadConfig({ ...validEnv, BOOP_EXPERT_CONCURRENCY: raw }).expertConcurrency,
      3,
      `BOOP_EXPERT_CONCURRENCY=${JSON.stringify(raw)} must fall back to 3`,
    );
  }
});

test("loadConfig defaults walkthroughTimeoutMs to 10 min (Q1 2026)", () => {
  // The default was 3 min (with tools) pre-Q1-2026; bumped
  // to 10 min so a tool-using walkthrough (read several files
  // + git diffs) has headroom. The no-tools branch keeps
  // its 60s floor; the env override applies to both.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.walkthroughTimeoutMs, 10 * 60 * 1000);
});

test("loadConfig honours BOOP_WALKTHROUGH_TIMEOUT_MS override", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_WALKTHROUGH_TIMEOUT_MS: "300000",
  });
  assert.equal(ctx.walkthroughTimeoutMs, 300_000);
});

test("loadConfig defaults stepCap to 25 (Q1 2026)", () => {
  // The @openrouter/agent SDK uses stepCountIs(STEP_CAP) as
  // the agent-loop bound. Pre-Q1-2026 was 10; agents reading
  // 4-5 files + running 2 git commands truncated at the
  // step-10 boundary. 25 is generous.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.stepCap, 25);
});

test("loadConfig honours BOOP_STEP_CAP override", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_STEP_CAP: "50",
  });
  assert.equal(ctx.stepCap, 50);
});

// --- Q3 2026: max output tokens + retry budget knobs ------------------
//
// The 2026-08-29 boop-214 incident cascade had OpenRouter
// rejecting a 65k max_tokens request against a 31k in-flight
// budget. The defaults lifted to 100k so typical review
// output (3-6k chars) is well inside the ceiling, and the
// retry loop honours Retry-After on 413/429/5xx.

test("loadConfig defaults maxOutputTokens to 100k (Q3 2026)", () => {
  // 100k is the floor to keep things moving without forcing
  // every call to retry-down to fit. Operators tighten via
  // BOOP_MAX_OUTPUT_TOKENS for cost-sensitive setups.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.maxOutputTokens, 100_000);
});

test("loadConfig honours BOOP_MAX_OUTPUT_TOKENS override", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_MAX_OUTPUT_TOKENS: "20000",
  });
  assert.equal(ctx.maxOutputTokens, 20_000);
});

test("loadConfig defaults openrouterRetryWindowMs to 6 min (BOOP-57)", () => {
  // 6 min is enough to ride out a transient 413
  // in_flight_budget_exhausted (OpenRouter has been seen to
  // return retry-after: 120) without exceeding the 25-min
  // call ceiling. Operators tighten via
  // BOOP_OPENROUTER_RETRY_WINDOW_MS.
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.openrouterRetryWindowMs, 6 * 60 * 1000);
});

test("loadConfig honours BOOP_OPENROUTER_RETRY_WINDOW_MS override (BOOP-57)", () => {
  // 0 disables retries entirely (strategy: "none"); a
  // positive number bounds maxElapsedTime on RequestOptions.retries.
  const ctx = loadConfig({
    ...validEnv,
    BOOP_OPENROUTER_RETRY_WINDOW_MS: "30000",
  });
  assert.equal(ctx.openrouterRetryWindowMs, 30_000);
});

test("loadConfig allows BOOP_OPENROUTER_RETRY_WINDOW_MS=0 to disable retries (BOOP-57)", () => {
  // Tests / smoke checks want a single attempt with no
  // backoff surprises.
  const ctx = loadConfig({
    ...validEnv,
    BOOP_OPENROUTER_RETRY_WINDOW_MS: "0",
  });
  assert.equal(ctx.openrouterRetryWindowMs, 0);
});

// --- BOOP-62: provider routing + model fallback arrays -----------------

test("parseCsvList returns [] for empty / unset input", () => {
  assert.deepEqual(parseCsvList(undefined), []);
  assert.deepEqual(parseCsvList(""), []);
  assert.deepEqual(parseCsvList(","), []);
  assert.deepEqual(parseCsvList("  ,  ,"), []);
});

test("parseCsvList splits on comma and trims whitespace", () => {
  assert.deepEqual(parseCsvList("a,b,c"), ["a", "b", "c"]);
  assert.deepEqual(parseCsvList(" a , b , c "), ["a", "b", "c"]);
});

test("parseProviderPreferences returns null when every var is unset", () => {
  assert.equal(parseProviderPreferences({}), null);
  assert.equal(parseProviderPreferences({ BOOP_OPENROUTER_PROVIDER_SORT: "" }), null);
});

test("parseProviderPreferences parses a full provider block", () => {
  const out = parseProviderPreferences({
    BOOP_OPENROUTER_PROVIDER_ORDER: "anthropic,minimax",
    BOOP_OPENROUTER_PROVIDER_ONLY: "anthropic",
    BOOP_OPENROUTER_PROVIDER_QUANTIZATIONS: "fp8,int4",
    BOOP_OPENROUTER_PROVIDER_SORT: "price",
    BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS: "true",
    BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION: "deny",
  });
  assert.deepEqual(out?.order, ["anthropic", "minimax"]);
  assert.deepEqual(out?.only, ["anthropic"]);
  assert.deepEqual(out?.quantizations, ["fp8", "int4"]);
  assert.equal(out?.sort, "price");
  assert.equal(out?.requireParameters, true);
  assert.equal(out?.dataCollection, "deny");
});

test("parseProviderPreferences ignores non-true requireParameters", () => {
  // Only "true" enables the gate. "1" / "yes" / "True" / etc
  // leave the field unset; requireParameters is an opt-in
  // (typoing the value silently flips behavior).
  const out = parseProviderPreferences({
    BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS: "1",
  });
  assert.equal(out, null);
});

test("loadConfig defaults openrouterModelFallbacks to [] (BOOP-62)", () => {
  const ctx = loadConfig(validEnv);
  assert.deepEqual(ctx.openrouterModelFallbacks, []);
});

test("loadConfig parses BOOP_OPENROUTER_MODEL_FALLBACKS into openrouterModelFallbacks (BOOP-62)", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_OPENROUTER_MODEL_FALLBACKS:
      "minimax/minimax-m3,anthropic/claude-sonnet-4.5",
  });
  assert.deepEqual(ctx.openrouterModelFallbacks, [
    "minimax/minimax-m3",
    "anthropic/claude-sonnet-4.5",
  ]);
});

// BOOP-108/BOOP-111: the env -> ctx.featureFlags leg.
//
// Everything downstream of this line is tested by hand-feeding
// ctx.featureFlags, and `parseFeatureFlags` is tested in
// isolation in flags.test.ts. That leaves this one link — the env
// name, and the field it lands on — with no test at all, which is
// the same shape as the onboarding SubPath bug: a rename here
// resolves both flag-gated features to `{}` in production while
// every test in the repo stays green.
test("loadConfig parses BOOP_FEATURE_FLAGS_JSON into featureFlags", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_FEATURE_FLAGS_JSON: '{"code_graph":true,"code_history":true}',
  });
  assert.deepEqual(ctx.featureFlags, { code_graph: true, code_history: true });
});

test("loadConfig defaults featureFlags to an empty set when unset", () => {
  // Absent stamp = every flag off. That is the safe default and
  // the shape the receiver relies on for an unflagged tenant.
  assert.deepEqual(loadConfig(validEnv).featureFlags, {});
});

test("loadConfig resolves a malformed flag stamp to an empty set, not a throw", () => {
  // A broken stamp must never fail a review; the flag exists to
  // gate optional behavior.
  assert.deepEqual(
    loadConfig({ ...validEnv, BOOP_FEATURE_FLAGS_JSON: "{not json" }).featureFlags,
    {},
  );
  assert.deepEqual(
    loadConfig({ ...validEnv, BOOP_FEATURE_FLAGS_JSON: '"a string"' }).featureFlags,
    {},
  );
});

test("loadConfig drops non-boolean flag values instead of coercing", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_FEATURE_FLAGS_JSON: '{"code_graph":"yes","code_history":1,"other":true}',
  });
  assert.deepEqual(ctx.featureFlags, { other: true });
  assert.equal(isEnabled(ctx.featureFlags, "code_graph"), false);
});

test("loadConfig defaults openrouterProvider to null (BOOP-62)", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.openrouterProvider, null);
});

test("loadConfig parses BOOP_OPENROUTER_PROVIDER_* into openrouterProvider (BOOP-62)", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_OPENROUTER_PROVIDER_ORDER: "anthropic,minimax",
    BOOP_OPENROUTER_PROVIDER_SORT: "throughput",
    BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS: "true",
  });
  assert.deepEqual(ctx.openrouterProvider?.order, ["anthropic", "minimax"]);
  assert.equal(ctx.openrouterProvider?.sort, "throughput");
  assert.equal(ctx.openrouterProvider?.requireParameters, true);
});

// --- Meta-review challenge/refine loop knobs -----------------------------

test("loadConfig defaults the challenge loop (validate on, 2 passes)", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.validateEnabled, true);
  assert.equal(ctx.metaReviewPasses, 2);
});

test("loadConfig honours BOOP_VALIDATE_ENABLED=0 (validator off)", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_VALIDATE_ENABLED: "0" });
  assert.equal(ctx.validateEnabled, false);
});

test("loadConfig honours BOOP_META_REVIEW_PASSES (floored at 1)", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_META_REVIEW_PASSES: "3" });
  assert.equal(ctx.metaReviewPasses, 3);
  const floored = loadConfig({
    ...validEnv,
    BOOP_META_REVIEW_PASSES: "0",
  });
  assert.equal(floored.metaReviewPasses, 1);
});

// --- BOOP-157: the auto-fix budget slice ---------------------------------

test("loadConfig defaults the auto-fix slice (unset → 20 min / 4 / 10 / 200)", () => {
  const ctx = loadConfig(validEnv);
  assert.equal(ctx.autofixDeadlineMs, 1_200_000);
  assert.equal(ctx.autofixMaxIterations, 4);
  assert.equal(ctx.autofixMaxFiles, 10);
  assert.equal(ctx.autofixMaxLines, 200);
});

test("loadConfig garbage in the auto-fix knobs falls back to the defaults", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_AUTOFIX_DEADLINE_MS: "soon",
    BOOP_AUTOFIX_MAX_ITERATIONS: "-2",
    BOOP_AUTOFIX_MAX_FILES: "many",
    BOOP_AUTOFIX_MAX_LINES: "",
  });
  assert.equal(ctx.autofixDeadlineMs, 1_200_000);
  assert.equal(ctx.autofixMaxIterations, 4);
  assert.equal(ctx.autofixMaxFiles, 10);
  assert.equal(ctx.autofixMaxLines, 200);
});

test("loadConfig honours the auto-fix knobs when set", () => {
  const ctx = loadConfig({
    ...validEnv,
    BOOP_AUTOFIX_DEADLINE_MS: "600000",
    BOOP_AUTOFIX_MAX_ITERATIONS: "2",
    BOOP_AUTOFIX_MAX_FILES: "5",
    BOOP_AUTOFIX_MAX_LINES: "80",
  });
  assert.equal(ctx.autofixDeadlineMs, 600_000);
  assert.equal(ctx.autofixMaxIterations, 2);
  assert.equal(ctx.autofixMaxFiles, 5);
  assert.equal(ctx.autofixMaxLines, 80);
});

test("autoFixWorstCaseMs = review ceiling + fixer slice + posting headroom", () => {
  // Defaults: 25 min review + 20 min fixer + 5 min posting = 50 min.
  // That is the number an operator checks against
  // runner_resources.active_deadline_seconds.
  assert.equal(autoFixWorstCaseMs(1_200_000), 50 * 60 * 1000);
  assert.equal(autoFixWorstCaseMs(600_000, 25 * 60 * 1000), 40 * 60 * 1000);
});

test("stePolisherWorstCaseMs = the attempts times the per-attempt cost", () => {
  // The budget gate that skips the loop and the boot diagnostic that
  // prints its ceiling both read this number, so the arithmetic is
  // pinned once, here. Five attempts at the bare polisher timeout
  // are five minutes; the armed meaning check adds its decision
  // budget to every attempt, so the same five attempts cost more.
  assert.equal(stePolisherWorstCaseMs(5, STE_POLISHER_TIMEOUT_MS), 300_000);
  assert.equal(stePolisherWorstCaseMs(5, 80_000), 400_000);
  // The final whole-draft gate is not an attempt: it runs once, after
  // the loop, so it is added to the product rather than multiplied.
  assert.equal(stePolisherWorstCaseMs(5, STE_POLISHER_TIMEOUT_MS, 20_000), 320_000);
});

// --- BOOP-455: the Job deadline the receiver forwards ----------------------

test("loadConfig parses BOOP_JOB_DEADLINE_SECS; unset and malformed read as no budget", () => {
  // The receiver stamps the Job's activeDeadlineSeconds so the runner
  // can budget its remaining wall time.
  assert.equal(loadConfig({ ...validEnv, BOOP_JOB_DEADLINE_SECS: "2700" }).jobDeadlineSecs, 2700);
  // Unset (local runs, an older receiver) and garbage both mean "no
  // budget signal": every stage runs.
  assert.equal(loadConfig(validEnv).jobDeadlineSecs, 0);
  assert.equal(loadConfig({ ...validEnv, BOOP_JOB_DEADLINE_SECS: "abc" }).jobDeadlineSecs, 0);
  assert.equal(loadConfig({ ...validEnv, BOOP_JOB_DEADLINE_SECS: "0" }).jobDeadlineSecs, 0);
  assert.equal(loadConfig({ ...validEnv, BOOP_JOB_DEADLINE_SECS: "-5" }).jobDeadlineSecs, 0);
});

// --- F3: env-name contract for footer links ----------------------------

// The receiver stamps BOOP_RUN_URL and BOOP_PR_URL; a typo in
// either spelling (e.g., BOOP_RUN_URL vs BOOP_RUNURL) ships
// a footer that renders unlinked, indistinguishable from an
// unset PUBLIC_API_URL. These two cases close the loop.
test("loadConfig parses BOOP_RUN_URL into runUrl", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_RUN_URL: "https://app.booppr.com/t/acme/runs/review-1" });
  assert.equal(ctx.runUrl, "https://app.booppr.com/t/acme/runs/review-1");
});

test("loadConfig parses BOOP_PR_URL into prUrl", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_PR_URL: "https://app.booppr.com/t/acme/prs/o/r/42" });
  assert.equal(ctx.prUrl, "https://app.booppr.com/t/acme/prs/o/r/42");
});

test("loadConfig reads BOOP_CI_ARTIFACT_PATH (BOOP-307)", () => {
  assert.equal(loadConfig(validEnv).ciArtifactPath, null);
  assert.equal(
    loadConfig({ ...validEnv, BOOP_CI_ARTIFACT_PATH: ".boop/ci/build.log" })
      .ciArtifactPath,
    ".boop/ci/build.log",
  );
});

// --- BOOP-1378: the resolved bundle set ------------------------------

test("loadConfig reads BOOP_PACKET_SET_JSON into packetSetJson (BOOP-1378)", () => {
  // The document is the receiver's resolved packet set: the concern
  // bundles the tenant's tier may dispatch, and the tier's packet
  // ceiling. The runner binds it as its bundle menu at boot.
  const raw = JSON.stringify({
    tenant_id: "acme",
    plan: "team",
    quota: 8,
    bundles: [{ name: "maintainability", eligible_skills: ["naming-clarity"] }],
    always_on: ["maintainability"],
  });
  const ctx = loadConfig({ ...validEnv, BOOP_PACKET_SET_JSON: raw });
  assert.equal(ctx.packetSetJson, raw);
});

test("loadConfig defaults packetSetJson to null when the env var is absent", () => {
  // An absent packet set is the static bundle catalog: a local run, a
  // test, or a receiver too old to send it.
  assert.equal(loadConfig(validEnv).packetSetJson, null);
});

// --- BOOP-329: the review-depth cap ---------------------------------

test("loadConfig parses BOOP_REVIEW_MAX_DEPTH into reviewMaxDepth", () => {
  const ctx = loadConfig({ ...validEnv, BOOP_REVIEW_MAX_DEPTH: "plus" });
  assert.equal(ctx.reviewMaxDepth, "plus");
});

test("an unreadable review depth tightens the review to base", () => {
  // A cap that could not be read must tighten the review, not lift
  // it: the receiver resolves an unknown depth the same way, and a
  // transient tenant-lookup failure must not hand the run the
  // deepest review.
  assert.equal(loadConfig(validEnv).reviewMaxDepth, "base");
  assert.equal(loadConfig({ ...validEnv, BOOP_REVIEW_MAX_DEPTH: "" }).reviewMaxDepth, "base");
  assert.equal(loadConfig({ ...validEnv, BOOP_REVIEW_MAX_DEPTH: "apexx" }).reviewMaxDepth, "base");
});

// --- local review mode ------------------------------------------------

test("loadConfig marks BOOP_LOCAL_REVIEW runs as localReview", () => {
  // A local review records GitHub calls through a fake Octokit; it
  // must not create or advance a PR status comment.
  assert.equal(loadConfig(validEnv).localReview, false);
  assert.equal(
    loadConfig({ ...validEnv, BOOP_LOCAL_REVIEW: "1" }).localReview,
    true,
  );
  // The heuristic path: both App fields empty is treated as local.
  assert.equal(
    loadConfig({ ...validEnv, BOOP_GITHUB_TOKEN_PATH: "" }).localReview,
    true,
  );
});

// --- #1362: PR_TITLE / PR_BODY reading and UTF-8 byte caps ---------------

test("loadConfig reads and caps PR_TITLE and PR_BODY on UTF-8 boundaries (#1362)", () => {
  const empty = loadConfig(validEnv);
  assert.equal(empty.prTitle, undefined);
  assert.equal(empty.prBody, undefined);

  const normal = loadConfig({
    ...validEnv,
    PR_TITLE: "feat(receiver): carry PR title",
    PR_BODY: "Explains the change.",
  });
  assert.equal(normal.prTitle, "feat(receiver): carry PR title");
  assert.equal(normal.prBody, "Explains the change.");

  // 4-byte emoji straddling MAX_PR_TITLE_BYTES must not split a surrogate pair.
  const longTitle = "a".repeat(MAX_PR_TITLE_BYTES - 1) + "🐶";
  const longBody = "b".repeat(MAX_PR_BODY_BYTES - 2) + "界";
  const capped = loadConfig({
    ...validEnv,
    PR_TITLE: longTitle,
    PR_BODY: longBody,
  });
  assert.equal(capped.prTitle, "a".repeat(MAX_PR_TITLE_BYTES - 1));
  assert.equal(Buffer.byteLength(capped.prTitle!, "utf8"), MAX_PR_TITLE_BYTES - 1);
  assert.equal(capped.prBody, "b".repeat(MAX_PR_BODY_BYTES - 2));
  assert.equal(Buffer.byteLength(capped.prBody!, "utf8"), MAX_PR_BODY_BYTES - 2);

  // NUL bytes are stripped cleanly.
  const nul = loadConfig({ ...validEnv, PR_TITLE: "abc\0def", PR_BODY: "\0" });
  assert.equal(nul.prTitle, "abcdef");
  assert.equal(nul.prBody, undefined);
});
