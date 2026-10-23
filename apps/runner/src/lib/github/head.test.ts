import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchCurrentPRHead } from "./head.ts";

const ctx = { prOwner: "acme", prRepo: "boop", prNumber: "7" };

function depsWith(get: (args: unknown) => Promise<unknown>, log = () => {}) {
  return {
    getOctokit: () => ({ rest: { pulls: { get } } }),
    log,
  } as never;
}

test("fetchCurrentPRHead returns the PR's head SHA", async () => {
  const sha = await fetchCurrentPRHead(
    ctx,
    depsWith(async () => ({ data: { head: { sha: "bbbbbbb" } } })),
  );
  assert.equal(sha, "bbbbbbb");
});

test("fetchCurrentPRHead returns null on an API failure", async () => {
  const logs: unknown[] = [];
  const sha = await fetchCurrentPRHead(
    ctx,
    depsWith(async () => {
      throw new Error("boom");
    }, (...args: unknown[]) => logs.push(args)),
  );
  assert.equal(sha, null);
  assert.equal(logs.length, 1);
});

test("fetchCurrentPRHead returns null when the payload has no valid SHA", async () => {
  const sha = await fetchCurrentPRHead(
    ctx,
    depsWith(async () => ({ data: { head: { sha: "not-a-sha" } } })),
  );
  assert.equal(sha, null);
});

test("fetchCurrentPRHead returns null without an octokit", async () => {
  const sha = await fetchCurrentPRHead(ctx, {
    getOctokit: () => null,
    log: () => {},
  } as never);
  assert.equal(sha, null);
});
