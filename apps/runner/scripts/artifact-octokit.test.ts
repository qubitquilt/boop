import { test } from "node:test";
import assert from "node:assert/strict";

import { makeArtifactRecorder } from "./artifact-octokit.ts";

test("makeArtifactRecorder: routes summary to recorder.summary", async () => {
  const r = makeArtifactRecorder();
  const body = `## 🐾 Boop's review\n\n✅ **Confidence: high** — ready to merge.\n\nFindings.\n\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->`;
  await r.octokit.rest.issues.createComment({
    owner: "x",
    repo: "y",
    issue_number: 1,
    body,
  });
  assert.ok(r.summary, "summary recorded");
  assert.match(r.summary.body, /Boop's review/);
  assert.equal(r.summary.postedCommentId, 1001);
  assert.equal(r.statusThread, null, "status thread not set yet");
});

test("makeArtifactRecorder: routes timeline-bearing body to status-thread", async () => {
  const r = makeArtifactRecorder();
  const body = `🐾 Boop's on the case! (review)\n\n<!-- boop-timeline -->`;
  await r.octokit.rest.issues.createComment({
    owner: "x",
    repo: "y",
    issue_number: 1,
    body,
  });
  assert.ok(r.statusThread, "status thread recorded");
  assert.equal(r.summary, null);
});

test("makeArtifactRecorder: PATCH updates the right slot", async () => {
  const r = makeArtifactRecorder();
  const summary = "Summary text\n\n<!-- boop-head-sha: 0123 -->\n";
  const initialStatus = "Status text\n\n<!-- boop-timeline -->\n";
  await r.octokit.rest.issues.createComment({
    owner: "x",
    repo: "y",
    issue_number: 1,
    body: summary,
  });
  await r.octokit.rest.issues.createComment({
    owner: "x",
    repo: "y",
    issue_number: 1,
    body: initialStatus,
  });
  // Now PATCH the status thread.
  await r.octokit.rest.issues.updateComment({
    owner: "x",
    repo: "y",
    comment_id: r.statusThread!.commentId,
    body: initialStatus + "\n- cloning",
  });
  assert.equal(r.statusThread!.body, initialStatus + "\n- cloning");
  assert.equal(r.summary!.body, summary, "summary untouched");
});

test("makeArtifactRecorder: inline comments are captured per call", async () => {
  const r = makeArtifactRecorder();
  await r.octokit.rest.pulls.createReviewComment({
    owner: "x",
    repo: "y",
    pull_number: 1,
    body: "inline one",
    path: "src/a.ts",
    line: 42,
    commit_id: "abc",
  });
  await r.octokit.rest.pulls.createReviewComment({
    owner: "x",
    repo: "y",
    pull_number: 1,
    body: "inline two",
    path: "src/b.ts",
    line: 7,
    commit_id: "abc",
  });
  assert.equal(r.inlines.length, 2);
  assert.equal(r.inlines[0].path, "src/a.ts");
  assert.equal(r.inlines[0].line, 42);
  assert.equal(r.inlines[0].postedCommentId, 1001);
  assert.equal(r.inlines[1].path, "src/b.ts");
  assert.equal(r.inlines[1].postedCommentId, 1002);
});

test("makeArtifactRecorder: tally counters increment", async () => {
  const r = makeArtifactRecorder();
  await r.octokit.rest.issues.listComments({
    owner: "x",
    repo: "y",
    issue_number: 1,
  });
  await r.octokit.rest.pulls.listReviewComments({
    owner: "x",
    repo: "y",
    pull_number: 1,
  });
  await r.octokit.rest.pulls.createReviewComment({
    owner: "x",
    repo: "y",
    pull_number: 1,
    body: "x",
    path: "a.ts",
    line: 1,
    commit_id: "a",
  });
  await r.octokit.rest.reactions.createForIssueComment({
    owner: "x",
    repo: "y",
    comment_id: 1,
    content: "hooray",
  });
  assert.equal(r.calls.listComments, 1);
  assert.equal(r.calls.listReviewComments, 1);
  assert.equal(r.calls.createReviewComment, 1);
  assert.equal(r.calls.addCommentReaction, 1);
});