// BOOP-534 (#1044): tests for context-gathering, linked GitHub issue
// parsing, and freezing the linked issue text into the input manifest.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  freezeLinkedIssue,
  gatherPrContext,
  parseLinkedGitHubIssue,
} from "./context_gathering.ts";
import { buildInputManifest } from "./freeze.ts";
import { fakeCtx, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, OctokitLike, State } from "../types.ts";

test("parseLinkedGitHubIssue extracts same-repo, cross-repo, and URL closing keywords", () => {
  assert.deepEqual(
    parseLinkedGitHubIssue("This PR fixes #1044 and adds tests.", "qubitquilt", "boop"),
    { owner: "qubitquilt", repo: "boop", number: 1044, source: "closing-keyword" },
  );
  assert.deepEqual(
    parseLinkedGitHubIssue("Closes: other-org/other-repo#77", "qubitquilt", "boop"),
    { owner: "other-org", repo: "other-repo", number: 77, source: "closing-keyword" },
  );
  assert.deepEqual(
    parseLinkedGitHubIssue(
      "Resolves https://github.com/acme/widgets/issues/312",
      "qubitquilt",
      "boop",
    ),
    { owner: "acme", repo: "widgets", number: 312, source: "closing-keyword" },
  );
  assert.equal(
    parseLinkedGitHubIssue("Refactor helpers with no issue reference", "qubitquilt", "boop"),
    null,
  );
  assert.equal(parseLinkedGitHubIssue("", "qubitquilt", "boop"), null);
});

test("gatherPrContext fetches linked GitHub issue, filters bot comments, and freezes into input manifest", async () => {
  const issueCalls: unknown[] = [];
  const octokit = {
    rest: {
      issues: {
        listComments: async () => ({
          data: [
            { id: 1, body: "<!-- boop-status --> running", user: { login: "booppr[bot]" } },
            { id: 2, body: "Please double-check edge cases.", user: { login: "alice" } },
          ],
        }),
        get: async (args: unknown) => {
          issueCalls.push(args);
          return {
            data: {
              number: 1044,
              title: "Add two-dimension review verdict",
              body: "Judge every PR on ticket-completion and code-correctness.",
              state: "open",
              html_url: "https://github.com/acme/boop/issues/1044",
              labels: [{ name: "area:runner" }, { name: "priority:high" }],
            },
          };
        },
        getComment: async () => ({ data: { id: 0, body: "" } }),
        createComment: async () => ({ data: { id: 0 } }),
        updateComment: async () => ({ data: { id: 0 } }),
      },
      pulls: {
        createReviewComment: async () => ({ data: { id: 0 } }),
        listReviewComments: async () => ({ data: [] }),
        get: async () => ({ data: {} }),
        listFiles: async () => ({ data: [] }),
      },
      reactions: {
        createForIssueComment: async () => ({ data: {} }),
      },
    },
  } as unknown as OctokitLike;

  const ctx = {
    ...fakeCtx,
    prOwner: "acme",
    prRepo: "boop",
    prNumber: "55",
    prTitle: "Implement two-dimension verdict",
    prBody: "Implements the requested verdict.\n\nCloses #1044",
  } as Ctx;
  const deps = recordingDeps() as unknown as Deps;
  const state: State = { passed: [], octokit };

  const gathered = await gatherPrContext(ctx, deps, state);
  state.prContext = gathered;

  assert.equal(issueCalls.length, 1);
  assert.deepEqual(issueCalls[0], { owner: "acme", repo: "boop", issue_number: 1044 });
  assert.equal(gathered.comments.length, 1);
  assert.equal(gathered.comments[0]?.author, "alice");
  assert.equal(gathered.linkedIssueStatus, "present");
  assert.equal(gathered.linkedIssue?.title, "Add two-dimension review verdict");
  assert.match(gathered.linkedIssueDigest, /^[0-9a-f]{64}$/);
  assert.ok(gathered.linkedIssueBytes > 0);

  // Verify the digest is deterministic and matches freezeLinkedIssue.
  const recomputed = freezeLinkedIssue(gathered.linkedIssue!);
  assert.equal(gathered.linkedIssueDigest, recomputed.digest);

  // Verify the input manifest freezes github:linked-issue with the exact digest.
  const built = await buildInputManifest(ctx, deps, state, "2026-12-23T00:00:00.000Z");
  const entry = built.manifest.entries.find((e) => e.id === "github:linked-issue");
  assert.ok(entry, "input manifest must carry github:linked-issue");
  assert.equal(entry.present, true);
  assert.equal(entry.sha256, gathered.linkedIssueDigest);
  assert.equal(entry.bytes, gathered.linkedIssueBytes);
});

test("gatherPrContext gracefully handles PRs with no linked issue", async () => {
  let issueGetCalled = false;
  const octokit = {
    rest: {
      issues: {
        listComments: async () => ({ data: [] }),
        get: async () => {
          issueGetCalled = true;
          return { data: {} };
        },
        getComment: async () => ({ data: { id: 0, body: "" } }),
        createComment: async () => ({ data: { id: 0 } }),
        updateComment: async () => ({ data: { id: 0 } }),
      },
      pulls: {
        createReviewComment: async () => ({ data: { id: 0 } }),
        listReviewComments: async () => ({ data: [] }),
        get: async () => ({ data: {} }),
        listFiles: async () => ({ data: [] }),
      },
      reactions: {
        createForIssueComment: async () => ({ data: {} }),
      },
    },
  } as unknown as OctokitLike;

  const ctx = {
    ...fakeCtx,
    prOwner: "acme",
    prRepo: "boop",
    prNumber: "56",
    prTitle: "Cleanup imports",
    prBody: "Minor import cleanup with no linked ticket.",
  } as Ctx;
  const deps = recordingDeps() as unknown as Deps;
  const state: State = { passed: [], octokit };

  const gathered = await gatherPrContext(ctx, deps, state);
  state.prContext = gathered;

  assert.equal(issueGetCalled, false);
  assert.equal(gathered.linkedIssueStatus, "none");
  assert.equal(gathered.linkedIssue, null);
  assert.equal(gathered.linkedIssueDigest, "");

  const built = await buildInputManifest(ctx, deps, state, "2026-12-23T00:00:00.000Z");
  const entry = built.manifest.entries.find((e) => e.id === "github:linked-issue");
  assert.ok(entry);
  assert.equal(entry.present, false);
  assert.equal(entry.sha256, "");
  assert.equal(entry.bytes, 0);
});

test("gatherPrContext degrades cleanly when GitHub issues.get fails", async () => {
  const octokit = {
    rest: {
      issues: {
        listComments: async () => ({ data: [] }),
        get: async () => {
          throw new Error("404 Not Found");
        },
        getComment: async () => ({ data: { id: 0, body: "" } }),
        createComment: async () => ({ data: { id: 0 } }),
        updateComment: async () => ({ data: { id: 0 } }),
      },
      pulls: {
        createReviewComment: async () => ({ data: { id: 0 } }),
        listReviewComments: async () => ({ data: [] }),
        get: async () => ({ data: {} }),
        listFiles: async () => ({ data: [] }),
      },
      reactions: {
        createForIssueComment: async () => ({ data: {} }),
      },
    },
  } as unknown as OctokitLike;

  const ctx = {
    ...fakeCtx,
    prOwner: "acme",
    prRepo: "boop",
    prNumber: "57",
    prTitle: "Fixes #9999",
    prBody: "Fixes #9999",
  } as Ctx;
  const deps = recordingDeps() as unknown as Deps;
  const state: State = { passed: [], octokit };

  const gathered = await gatherPrContext(ctx, deps, state);
  assert.equal(gathered.linkedIssueStatus, "unavailable");
  assert.equal(gathered.linkedIssue, null);
  assert.equal(gathered.linkedIssueRef?.number, 9999);
});
