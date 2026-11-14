// #1005: the immutable review attempt.
//
// The bar:
//   - the digests are content addresses, not timestamps: a restart that
//     captures the same inputs later computes the same configuration
//     digest;
//   - acquisition resumes a running attempt and reports it as resumed;
//   - a 409 is a digest-mismatch refusal that is terminal for the pod;
//   - an unreachable or unconfigured store is a degraded run, not a
//     refusal — the pipeline keeps the behavior it had.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acquireReviewAttempt,
  applyAttemptAcquisition,
  bindAttemptInput,
  codeDigest,
  configurationDigest,
} from "./attempt.ts";
import { attemptDigest, configurationManifestDigest } from "./freeze.ts";
import type { Ctx, Deps, State } from "../types.ts";

const ctx = {
  dashboardUrl: "http://receiver:8080",
  dashboardToken: "runner-token",
  jobName: "boop-acme-boop-7-abc1234",
  prOwner: "acme",
  prRepo: "boop",
  prNumber: "7",
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  reviewNumber: 1,
  openrouterModel: "vendor/model",
  steLintEnabled: true,
  steMaxDrift: 0,
  steMaxIterations: 5,
  toolsEnabled: true,
  skipSkill: false,
  featureFlags: { chunking: true },
} as unknown as Ctx;

const CONFIG_DIGEST = "a".repeat(64);
const INPUT_DIGEST = "b".repeat(64);
const OTHER_INPUT = "c".repeat(64);

function depsWith(respond: (url: string, init: RequestInit) => { status: number; body?: string }) {
  const calls: { url: string; body?: string }[] = [];
  const deps = {
    fetchImpl: async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), body: typeof init.body === "string" ? init.body : undefined });
      const res = respond(String(url), init);
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        text: async () => res.body ?? "",
      } as unknown as Response;
    },
    env: { OPENROUTER_MODEL: "vendor/model" },
    log: () => {},
    errlog: () => {},
  } as unknown as Pick<Deps, "fetchImpl" | "log" | "errlog"> & { env: Record<string, string> };
  return { deps, calls };
}

function acquiredBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    run_id: "boop-acme-boop-7-abc1234",
    attempt: 1,
    status: "running",
    input_digest: "",
    configuration_digest: CONFIG_DIGEST,
    code_digest: "0123456789abcdef0123456789abcdef01234567",
    resumed: true,
    ...overrides,
  });
}

test("the configuration digest is stable across capture times (#1005)", () => {
  const { deps } = depsWith(() => ({ status: 200 }));
  const first = configurationDigest(ctx, deps as unknown as Deps);
  const second = configurationDigest(ctx, deps as unknown as Deps);
  assert.ok(first);
  assert.equal(first.length, 64);
  assert.equal(second, first, "a later capture of the same configuration must agree");
});

test("the input digest drops the capture time and execution timings (#1005)", () => {
  const manifest = {
    version: 1,
    kind: "input",
    captured_at: "2026-11-13T00:00:00.000Z",
    entries: [
      { id: "PR_OWNER", value: "acme", sha256: "a".repeat(64), bytes: 6 },
      {
        id: "index:tokenade",
        value: { available: true, stats: { fileCount: 3, symbolCount: 9, indexMs: 5 } },
        sha256: "b".repeat(64),
        bytes: 20,
      },
    ],
    live_gaps: [],
  };
  const owner = { id: "PR_OWNER", value: "acme", sha256: "a".repeat(64), bytes: 6 };
  const later = {
    version: 1,
    kind: "input",
    captured_at: "2026-11-13T01:00:00.000Z",
    entries: [
      owner,
      {
        id: "index:tokenade",
        value: { available: true, stats: { fileCount: 3, symbolCount: 9, indexMs: 87 } },
        sha256: "c".repeat(64),
        bytes: 21,
      },
    ],
    live_gaps: [],
  };
  assert.equal(
    attemptDigest(manifest),
    attemptDigest(later),
    "the same inputs rebuilt later must produce the same attempt digest",
  );
});

test("the configuration digest covers configuration, not the run coordinates (#1005)", () => {
  const configuration = { model: { run: "vendor/model" }, flags: { chunking: true } };
  assert.equal(
    configurationManifestDigest({ configuration }),
    configurationManifestDigest({ configuration: { ...configuration } }),
  );
  assert.notEqual(
    configurationManifestDigest({ configuration }),
    configurationManifestDigest({ configuration: { ...configuration, flags: { chunking: false } } }),
  );
});

test("the configuration digest does not move when the freeze resolves the scope (#1005)", () => {
  const { deps } = depsWith(() => ({ status: 200 }));
  const before = configurationDigest(ctx, deps as unknown as Deps);
  const withScope = {
    ...ctx,
    scope: { range: "main...abc1234", changedFiles: ["a.ts", "b.ts"], crossChecked: true },
  } as unknown as Ctx;
  const after = configurationDigest(withScope, deps as unknown as Deps);
  assert.ok(before);
  assert.equal(after, before, "the run coordinates are input, not configuration");
});

test("the code digest is the head SHA (#1005)", () => {
  assert.equal(codeDigest(ctx), ctx.prHeadSha);
});

test("acquireReviewAttempt resumes a running attempt (#1005)", async () => {
  const { deps, calls } = depsWith(() => ({ status: 200, body: acquiredBody() }));

  const result = await acquireReviewAttempt(ctx, deps, { inputDigest: INPUT_DIGEST });

  assert.equal(result.kind, "acquired");
  if (result.kind !== "acquired") return;
  assert.equal(result.attempt.attempt, 1);
  assert.equal(result.attempt.resumed, true);
  assert.equal(result.attempt.status, "running");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://receiver:8080/api/runs/boop-acme-boop-7-abc1234/attempts");
  const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, string>;
  assert.equal(sent.input_digest, INPUT_DIGEST);
  assert.equal(sent.code_digest, ctx.prHeadSha);
  assert.equal(sent.configuration_digest?.length, 64);
});

test("a 409 is a digest-mismatch refusal naming the digests (#1005)", async () => {
  const { deps } = depsWith(() => ({
    status: 409,
    body: acquiredBody({ status: "digest_mismatch", resumed: false, mismatch: ["code"] }),
  }));

  const result = await acquireReviewAttempt(ctx, deps);

  assert.equal(result.kind, "digest_mismatch");
  if (result.kind !== "digest_mismatch") return;
  assert.match(result.reason, /attempt 1/);
  assert.match(result.reason, /code/);
});

test("a 409 without a parseable body is still a refusal (#1005)", async () => {
  // The status code is the contract; a body we cannot read must not be
  // treated as success.
  const { deps } = depsWith(() => ({ status: 409, body: "" }));
  const result = await acquireReviewAttempt(ctx, deps);
  assert.equal(result.kind, "digest_mismatch");
});

test("an unreachable store degrades instead of refusing (#1005)", async () => {
  const { deps } = depsWith(() => ({ status: 503 }));
  const result = await acquireReviewAttempt(ctx, deps);
  assert.equal(result.kind, "unavailable");
});

test("a 202 is not a landed acquisition (#1005)", async () => {
  // The receiver answers 202 when the run row is not persisted yet.
  const { deps } = depsWith(() => ({ status: 202, body: "" }));
  const result = await acquireReviewAttempt(ctx, deps);
  assert.equal(result.kind, "unavailable");
});

test("no receiver means no attempt, not a refusal (#1005)", async () => {
  const bare = { jobName: "boop-acme-boop-7-abc1234" } as unknown as Ctx;
  const { deps, calls } = depsWith(() => ({ status: 200, body: acquiredBody() }));
  const result = await acquireReviewAttempt(bare, deps);
  assert.equal(result.kind, "unconfigured");
  assert.equal(calls.length, 0);
});

test("applyAttemptAcquisition stops the run on a mismatch and records it (#1005)", () => {
  const state: State = {};
  const allowed = applyAttemptAcquisition(
    state,
    {
      kind: "digest_mismatch",
      attempt: {
        attempt: 2,
        status: "digest_mismatch",
        inputDigest: INPUT_DIGEST,
        configurationDigest: CONFIG_DIGEST,
        codeDigest: "abc",
        resumed: false,
      },
      reason: "review attempt 2 is bound to different code digests; refusing to resume",
    },
    { log: () => {}, errlog: () => {} },
  );
  assert.equal(allowed, false, "a mismatch must stop the pod before its first stage");
  assert.equal(state.attemptMismatch, true);
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /refusing to resume/);
  assert.equal(state.reviewAttempt?.attempt, 2);
});

test("applyAttemptAcquisition lets a degraded store continue (#1005)", () => {
  const state: State = {};
  assert.equal(
    applyAttemptAcquisition(state, { kind: "unavailable", reason: "503" }, { log: () => {}, errlog: () => {} }),
    true,
  );
  assert.equal(state.attemptMismatch, undefined);
  assert.equal(state.reviewAttempt, undefined);
});

test("bindAttemptInput verifies the frozen input against the attempt (#1005)", async () => {
  const state: State = {
    reviewAttempt: {
      attempt: 1,
      status: "running",
      inputDigest: "",
      configurationDigest: CONFIG_DIGEST,
      codeDigest: "0123456789abcdef0123456789abcdef01234567",
      resumed: true,
    },
  };
  const { deps, calls } = depsWith(() => ({
    status: 200,
    body: acquiredBody({ input_digest: INPUT_DIGEST }),
  }));

  const ok = await bindAttemptInput(ctx, deps, state, INPUT_DIGEST);

  assert.equal(ok, true);
  assert.equal(state.reviewAttempt?.inputDigest, INPUT_DIGEST);
  // The bind re-uses the digests the first acquisition resolved, so the
  // attempt is compared against itself and not a second live capture.
  const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, string>;
  assert.equal(sent.configuration_digest, CONFIG_DIGEST);
  assert.equal(sent.input_digest, INPUT_DIGEST);
});

test("bindAttemptInput stops the run when the frozen input changed (#1005)", async () => {
  const state: State = {
    reviewAttempt: {
      attempt: 1,
      status: "running",
      inputDigest: OTHER_INPUT,
      configurationDigest: CONFIG_DIGEST,
      codeDigest: "0123456789abcdef0123456789abcdef01234567",
      resumed: true,
    },
  };
  const { deps } = depsWith(() => ({
    status: 409,
    body: acquiredBody({ status: "digest_mismatch", input_digest: OTHER_INPUT, mismatch: ["input"] }),
  }));

  const ok = await bindAttemptInput(ctx, deps, state, INPUT_DIGEST);

  assert.equal(ok, false);
  assert.equal(state.attemptMismatch, true);
  assert.match(String(state.failureReason), /input/);
});