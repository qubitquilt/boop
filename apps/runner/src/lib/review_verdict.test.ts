// BOOP-534 (#1044): tests for two-dimension PR review verdict
// (`ticket-completion`, `code-correctness`), summary rendering, and
// runner-to-receiver persistence.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateReviewVerdict,
  renderReviewVerdictBlock,
  REVIEW_VERDICT_HEADING,
} from "./review_verdict.ts";
import { postRunVerdict } from "./dashboard.ts";
import { fakeCtx, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, State } from "../types.ts";

test("evaluateReviewVerdict returns met when both dimensions pass deterministically", async () => {
  const ctx = { ...fakeCtx, prTitle: "Add feature" } as Ctx;
  const deps = recordingDeps() as unknown as Deps;
  const state: State = {
    passed: [],
    findings: [],
    prContext: {
      title: "Add feature",
      body: "Closes #10",
      comments: [],
      linkedIssueRef: { owner: "acme", repo: "boop", number: 10, source: "closing-keyword" },
      linkedIssue: {
        owner: "acme",
        repo: "boop",
        number: 10,
        title: "Build feature X",
        body: "Requirements for X",
        state: "open",
        labels: [],
        url: "https://github.com/acme/boop/issues/10",
      },
      linkedIssueStatus: "present",
      linkedIssueCanonicalJson: "{}",
      linkedIssueDigest: "a".repeat(64),
      linkedIssueBytes: 2,
    },
  };

  const verdict = await evaluateReviewVerdict(ctx, deps, state);
  assert.equal(verdict.outcome, "met");
  assert.equal(verdict.ticketCompletion.met, true);
  assert.equal(verdict.codeCorrectness.met, true);
  assert.deepEqual(verdict.missing, []);
  assert.equal(verdict.linkedIssueRef, "acme/boop#10");
  assert.equal(verdict.linkedIssueDigest, "a".repeat(64));

  const md = renderReviewVerdictBlock(verdict);
  assert.ok(md.includes(REVIEW_VERDICT_HEADING));
  assert.ok(md.includes("**Outcome:** Met"));
  assert.ok(md.includes("`ticket-completion`"));
  assert.ok(md.includes("`code-correctness`"));
  assert.equal(md.includes("**Missing:**"), false);
});

test("evaluateReviewVerdict returns not_met with missing reasons when blocking findings exist", async () => {
  const ctx = { ...fakeCtx, prTitle: "Fix parser" } as Ctx;
  const deps = recordingDeps() as unknown as Deps;
  const state: State = {
    passed: [],
    findings: [
      {
        id: "F1",
        expert: "correctness",
        severity: "blocking",
        path: "src/parser.ts",
        line: 42,
        title: "Unchecked null dereference in parser",
        body: "Unchecked null dereference in parser",
      },
    ] as unknown as State["findings"],
  };

  const verdict = await evaluateReviewVerdict(ctx, deps, state);
  assert.equal(verdict.outcome, "not_met");
  assert.equal(verdict.ticketCompletion.met, true);
  assert.match(verdict.ticketCompletion.reason, /No linked GitHub issue/);
  assert.equal(verdict.codeCorrectness.met, false);
  assert.equal(verdict.codeCorrectness.source, "deterministic");
  assert.deepEqual(verdict.missing, ["Unchecked null dereference in parser"]);

  const md = renderReviewVerdictBlock(verdict);
  assert.ok(md.includes("**Outcome:** Not met"));
  assert.ok(md.includes("**Missing:**"));
  assert.ok(md.includes("Unchecked null dereference in parser"));
});

test("evaluateReviewVerdict applies Jev workflow_outcome gate and definition thresholds", async () => {
  const ctx = { ...fakeCtx, prTitle: "Partial implementation" } as Ctx;
  const deps = recordingDeps({
    env: {
      OPENROUTER_API_KEY: "test-key",
      BOOP_DECISION_WORKFLOW_OUTCOME: "1",
    },
    decide: async () => ({
      answers: {
        ticket_completion: { type: "noul", noul: 0.42 },
        code_correctness: { type: "noul", noul: 0.94 },
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  }) as unknown as Deps;

  const state: State = {
    passed: [],
    findings: [],
    workflowDefinition: {
      goal: {
        threshold: 0.8,
        criteria: [
          {
            dimension: "ticket-completion",
            primitive: "noul",
            threshold: 0.85,
            question: "Does the PR deliver the ticket?",
          },
          {
            dimension: "code-correctness",
            primitive: "noul",
            threshold: 0.8,
            question: "Is the code correct?",
          },
        ],
      },
      stages: [{ id: "checkpoint", deliverable: "narrowing-decision" }],
    },
    prContext: {
      title: "Partial implementation",
      body: "Closes #42",
      comments: [],
      linkedIssueRef: { owner: "acme", repo: "boop", number: 42, source: "closing-keyword" },
      linkedIssue: {
        owner: "acme",
        repo: "boop",
        number: 42,
        title: "Add export and import",
        body: "Support both export and import.",
        state: "open",
        labels: [],
        url: null,
      },
      linkedIssueStatus: "present",
      linkedIssueCanonicalJson: "{}",
      linkedIssueDigest: "b".repeat(64),
      linkedIssueBytes: 2,
    },
  };

  const verdict = await evaluateReviewVerdict(ctx, deps, state);
  assert.equal(verdict.outcome, "not_met");
  assert.equal(verdict.ticketCompletion.met, false);
  assert.equal(verdict.ticketCompletion.source, "jev");
  assert.equal(verdict.ticketCompletion.threshold, 0.85);
  assert.equal(verdict.codeCorrectness.met, true);
  assert.equal(verdict.codeCorrectness.source, "jev");
  assert.equal(verdict.missing.length, 1);
  assert.match(verdict.missing[0] ?? "", /acme\/boop#42/);
});

test("postRunVerdict sends two-dimension verdict to /api/runs/{id}/verdict with runner token", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const ctx = {
    ...fakeCtx,
    jobName: "boop-acme-boop-10-abc1234",
    dashboardUrl: "http://receiver.internal",
    dashboardToken: "runner-secret-token",
  } as Ctx;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url: string, opts?: Record<string, unknown>) => {
      requests.push({
        url,
        headers: (opts?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(opts?.body ?? "{}")),
      });
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
        json: async () => ({}),
      };
    },
  };

  const ok = await postRunVerdict(
    {
      outcome: "met",
      ticketCompletion: {
        dimension: "ticket-completion",
        met: true,
        score: 1,
        threshold: 0.8,
        source: "deterministic",
        reason: "No linked GitHub issue; evaluated against PR description.",
        missing: [],
      },
      codeCorrectness: {
        dimension: "code-correctness",
        met: true,
        score: 1,
        threshold: 0.8,
        source: "deterministic",
        reason: "No blocking code-correctness findings.",
        missing: [],
      },
      missing: [],
      linkedIssueRef: "",
      linkedIssueDigest: "",
    },
    2,
    ctx,
    deps,
  );

  assert.equal(ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "http://receiver.internal/api/runs/boop-acme-boop-10-abc1234/verdict");
  assert.equal(requests[0]?.headers["X-BOOP-Runner-Token"], "runner-secret-token");
  assert.equal((requests[0]?.body as { attempt: number }).attempt, 2);
  assert.equal((requests[0]?.body as { outcome: string }).outcome, "met");
});
