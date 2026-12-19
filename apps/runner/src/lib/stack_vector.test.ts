import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "./config.ts";
import {
  formatMovedAncestors,
  parseStackAncestorDelta,
  parseStackVector,
  renderStackAncestorDeltaLine,
  verifyStackVectorBeforePost,
  type StackVector,
} from "./stack_vector.ts";
import {
  cleanupStage,
  inlinesStage,
  summaryStage,
} from "./workflow_macro_stages.ts";
import type { Ctx, Deps, OctokitLike, State } from "../types.ts";

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";
const ROOT_SHA = "1111111111111111111111111111111111111111";

const SAMPLE_VECTOR: StackVector = {
  root_base_ref: "main",
  root_base_sha: ROOT_SHA,
  rungs: [
    { number: 10, head_sha: SHA_A, head_ref: "feat/step-1", base_ref: "main" },
    { number: 11, head_sha: SHA_B, head_ref: "feat/step-2", base_ref: "feat/step-1" },
  ],
};

function makeBaseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PR_OWNER: "acme",
    PR_REPO: "boop",
    PR_NUMBER: "12",
    PR_HEAD_SHA: SHA_C,
    PR_BASE_REF: "feat/step-2",
    OPENROUTER_MODEL: "test/model",
    ...extra,
  };
}

describe("parseStackVector and parseStackAncestorDelta", () => {
  it("parses valid BOOP_STACK_VECTOR_JSON and BOOP_STACK_ANCESTOR_DELTA_JSON via loadConfig", () => {
    const delta = { ancestor_pr: 10, before_sha: SHA_A, after_sha: SHA_B };
    const cfg = loadConfig(
      makeBaseEnv({
        BOOP_STACK_VECTOR_JSON: JSON.stringify(SAMPLE_VECTOR),
        BOOP_STACK_ANCESTOR_DELTA_JSON: JSON.stringify(delta),
      }),
    );
    assert.deepEqual(cfg.stackVector, SAMPLE_VECTOR);
    assert.deepEqual(cfg.stackAncestorDelta, delta);
    assert.match(
      renderStackAncestorDeltaLine(cfg.stackAncestorDelta),
      /ancestor PR #10 moved aaaaaaaaaaaa -> bbbbbbbbbbbb/,
    );
  });

  it("returns null for absent or malformed inputs", () => {
    const cfg = loadConfig(makeBaseEnv());
    assert.equal(cfg.stackVector, null);
    assert.equal(cfg.stackAncestorDelta, null);
    assert.equal(parseStackVector("not-json"), null);
    assert.equal(parseStackVector(JSON.stringify({ rungs: [] })), null);
    assert.equal(parseStackAncestorDelta(JSON.stringify({ ancestor_pr: 10, before_sha: "bad", after_sha: SHA_B })), null);
    assert.equal(renderStackAncestorDeltaLine(null), "");
  });
});

describe("verifyStackVectorBeforePost", () => {
  it("makes zero GitHub API calls for non-stacked PRs", async () => {
    let calls = 0;
    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async () => {
            calls++;
            return { data: { head: { sha: SHA_A } } };
          },
        },
      },
    };
    const res = await verifyStackVectorBeforePost(
      { prOwner: "acme", prRepo: "boop", stackVector: null },
      { log: () => {} },
      { octokit },
    );
    assert.deepEqual(res, { ok: true, checked: 0, attempts: 0 });
    assert.equal(calls, 0);
  });

  it("succeeds on first attempt when all ancestor heads match", async () => {
    const seen: number[] = [];
    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            seen.push(pull_number);
            return { data: { head: { sha: pull_number === 10 ? SHA_A : SHA_B } } };
          },
        },
      },
    };
    const res = await verifyStackVectorBeforePost(
      { prOwner: "acme", prRepo: "boop", stackVector: SAMPLE_VECTOR },
      { log: () => {} },
      { octokit },
    );
    assert.deepEqual(res, { ok: true, checked: 2, attempts: 1 });
    assert.deepEqual(seen, [10, 11]);
  });

  it("retries once inside deadline when an ancestor moved and succeeds if retry matches", async () => {
    let pr10Calls = 0;
    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            if (pull_number === 10) {
              pr10Calls++;
              return { data: { head: { sha: pr10Calls === 1 ? SHA_C : SHA_A } } };
            }
            return { data: { head: { sha: SHA_B } } };
          },
        },
      },
    };
    const res = await verifyStackVectorBeforePost(
      { prOwner: "acme", prRepo: "boop", stackVector: SAMPLE_VECTOR },
      { log: () => {} },
      { octokit, runBudget: { startedAt: 0, budgetMs: 60_000 } },
      { retryDelayMs: 0, nowMs: () => 1_000 },
    );
    assert.deepEqual(res, { ok: true, checked: 2, attempts: 2 });
    assert.equal(pr10Calls, 2);
  });

  it("withholds posting when an ancestor stays moved after the single retry", async () => {
    let pr10Calls = 0;
    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            if (pull_number === 10) {
              pr10Calls++;
              return { data: { head: { sha: SHA_C } } };
            }
            return { data: { head: { sha: SHA_B } } };
          },
        },
      },
    };
    const res = await verifyStackVectorBeforePost(
      { prOwner: "acme", prRepo: "boop", stackVector: SAMPLE_VECTOR },
      { log: () => {} },
      { octokit, runBudget: { startedAt: 0, budgetMs: 60_000 } },
      { retryDelayMs: 0, nowMs: () => 1_000 },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "stack_vector_moved");
      assert.equal(res.attempts, 2);
      assert.equal(res.moved.length, 1);
      assert.equal(res.moved[0]?.number, 10);
      assert.match(formatMovedAncestors(res.moved), /#10 \(aaaaaaa -> ccccccc\)/);
    }
    assert.equal(pr10Calls, 2);
  });

  it("skips retry and fails closed when the run deadline is reached", async () => {
    let calls = 0;
    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            calls++;
            return { data: { head: { sha: pull_number === 10 ? SHA_C : SHA_B } } };
          },
        },
      },
    };
    const res = await verifyStackVectorBeforePost(
      { prOwner: "acme", prRepo: "boop", stackVector: SAMPLE_VECTOR },
      { log: () => {} },
      { octokit, runBudget: { startedAt: 0, budgetMs: 10_000 } },
      { retryDelayMs: 0, nowMs: () => 9_000 },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "stack_vector_deadline_reached");
      assert.equal(res.attempts, 1);
    }
    assert.equal(calls, 2);
  });
});

describe("macro stages withhold summary, inlines, and cleanup when stack vector moved", () => {
  it("posts neither summary nor inline comments and reports moved base on status", async () => {
    let commentPosts = 0;
    let reviewCommentPosts = 0;
    const statusCalls: Array<{ stage: string; detail?: string }> = [];

    const octokit: OctokitLike = {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => ({
            data: { head: { sha: pull_number === 10 ? SHA_C : SHA_B } },
          }),
          createReviewComment: async () => {
            reviewCommentPosts++;
            return { data: { id: 1 } };
          },
          listReviewComments: async () => ({ data: [] }),
        },
        issues: {
          createComment: async () => {
            commentPosts++;
            return { data: { id: 99 } };
          },
          listComments: async () => ({ data: [] }),
        },
      },
    };

    const ctx = {
      ...loadConfig(makeBaseEnv({ BOOP_STACK_VECTOR_JSON: JSON.stringify(SAMPLE_VECTOR) })),
      localReview: false,
      reviewNumber: 2,
      botLogin: "booppr[bot]",
    } as unknown as Ctx;

    const deps = {
      log: () => {},
      errlog: () => {},
      postStatus: async (stage: string, detail?: string) => {
        statusCalls.push({ stage, detail });
      },
      env: {},
    } as unknown as Deps;

    const state: State = {
      octokit,
      installationToken: "tok",
      runBudget: { startedAt: Date.now(), budgetMs: 1_000 },
      findings: [],
      review: {
        summary: "## Summary\n\nLooks good.",
        confidence: "high",
        inlineComments: [{ path: "a.ts", line: 10, body: "Fix this" }],
      },
    };

    await summaryStage(ctx, deps, {}, state);
    assert.equal(commentPosts, 0, "summary comment must not be posted when stack base moved");
    assert.ok(state.stackVectorMoved, "state.stackVectorMoved must be recorded");
    assert.equal(statusCalls.length, 1);
    assert.match(statusCalls[0]?.detail ?? "", /moved stack base/);

    await inlinesStage(ctx, deps, {}, state);
    assert.equal(reviewCommentPosts, 0, "inline comments must not be posted when stack base moved");
    assert.deepEqual(state.inlinePostCounts, { posted: 0, skipped: 0, attempted: 0, unanchored: 0 });

    let cleanupCalled = false;
    await cleanupStage(
      ctx,
      deps,
      {
        cleanupPriorReview: async () => {
          cleanupCalled = true;
          return { resolved: 0, minimized: 0, errors: 0 };
        },
      },
      state,
    );
    assert.equal(cleanupCalled, false, "cleanup must not retire prior review when new review was withheld");
  });
});
