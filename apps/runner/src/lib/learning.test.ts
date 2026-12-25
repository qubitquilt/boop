// BOOP-575 (#1085): unit and orchestration tests for the learning runner.
import { test } from "node:test";
import assert from "node:assert/strict";

import { run } from "../index.ts";
import {
  LearningValidationError,
  assessLearningImpact,
  buildLearningEntries,
  freezeLearningCommit,
  gatherLearningContext,
  loadLearningInputFromEnv,
  measureGoalProgress,
  resolveLearningTheme,
  runLearningWorkflow,
  validateKnowledgeEntry,
  type LearningInput,
  type LearningTheme,
} from "./learning.ts";
import type { FetchLike } from "../types.ts";

const CONFIRMED_AUTH: LearningTheme = {
  id: "theme-auth",
  title: "Authentication",
  description: "SSO sign-in and OAuth callback flows",
  state: "confirmed",
};

const PROPOSED_BILLING: LearningTheme = {
  id: "theme-billing-prop",
  title: "Billing",
  description: "Usage invoices and discounts",
  state: "proposed",
};

const SHA = "0123456789abcdef0123456789abcdef01234567";

function baseInput(overrides: Partial<LearningInput> = {}): LearningInput {
  return {
    commitSha: SHA,
    commitRef: `qubitquilt/boop@${SHA}`,
    commitSubject: "Enforce constant-time SSO callback verification",
    baseRef: "main",
    branchRef: "refs/heads/main",
    prs: [{ prRef: "qubitquilt/boop#42", prNumber: 42 }],
    tickets: [
      {
        ticketId: "tkt-1",
        externalId: "qubitquilt/boop#572",
        title: "Validate SSO callback state",
        themeId: "theme-auth",
        goalId: "goal-sso",
      },
    ],
    themes: [CONFIRMED_AUTH, PROPOSED_BILLING],
    goals: [
      {
        id: "goal-sso",
        title: "SSO hardening",
        criteria: [
          { dimension: "ticket-completion", question: "Did it deliver?", threshold: 0.8 },
          { dimension: "review-coverage", question: "Measured?", threshold: 0.8 },
        ],
      },
    ],
    verdicts: [
      { runId: "run-1", ticketCompletionScore: 0.9, codeCorrectnessScore: 0.7 },
    ],
    runId: "boop-learning-qubitquilt-boop-1",
    ...overrides,
  };
}

test("freezeLearningCommit accepts a base-branch head and digests it", () => {
  const frozen = freezeLearningCommit(baseInput());
  assert.equal(frozen.commitSha, SHA);
  assert.match(frozen.commitDigest, /^[0-9a-f]{64}$/);
  const again = freezeLearningCommit(baseInput());
  assert.equal(again.commitDigest, frozen.commitDigest);
});

test("freezeLearningCommit refuses a missing SHA and a non-base branch", () => {
  assert.throws(
    () => freezeLearningCommit(baseInput({ commitSha: "  " })),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "missing_commit",
  );
  assert.throws(
    () => freezeLearningCommit(baseInput({ branchRef: "refs/heads/feature-x" })),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "not_base_branch",
  );
});

test("gatherLearningContext dedupes links and records evidence flags", () => {
  const frozen = freezeLearningCommit(baseInput());
  const context = gatherLearningContext(
    frozen,
    baseInput({
      prs: [
        { prRef: "qubitquilt/boop#42" },
        { prRef: "qubitquilt/boop#42" },
      ],
      tickets: [
        { ticketId: "tkt-1", externalId: "qubitquilt/boop#572" },
        { ticketId: "tkt-1" },
        { ticketId: " " },
      ],
    }),
  );
  assert.equal(context.prs.length, 1);
  assert.equal(context.tickets.length, 1);
  assert.equal(context.hasPREvidence, true);
  assert.equal(context.hasTicketEvidence, true);
  assert.match(context.diffDigest, /^[0-9a-f]{64}$/);
});

test("ticket theme wins; an unconfirmed ticket theme resolves nothing", () => {
  const frozen = freezeLearningCommit(baseInput());
  const context = gatherLearningContext(frozen, baseInput());
  const resolution = resolveLearningTheme(baseInput(), context);
  assert.equal(resolution.theme?.id, "theme-auth");

  const blocked = baseInput({
    tickets: [
      {
        ticketId: "tkt-2",
        externalId: "qubitquilt/boop#99",
        title: "Billing invoices",
        themeId: "theme-billing-prop",
      },
    ],
  });
  const blockedContext = gatherLearningContext(freezeLearningCommit(blocked), blocked);
  const blockedResolution = resolveLearningTheme(blocked, blockedContext);
  assert.equal(blockedResolution.theme, null);
  assert.match(blockedResolution.reason, /proposed/);
});

test("token-match selects confirmed themes only", () => {
  const input = baseInput({
    tickets: [
      { ticketId: "tkt-3", externalId: "qubitquilt/boop#100", title: "SSO sign-in callback hardening" },
    ],
  });
  const context = gatherLearningContext(freezeLearningCommit(input), input);
  const resolution = resolveLearningTheme(input, context);
  assert.equal(resolution.theme?.id, "theme-auth");
});

test("assessLearningImpact attributes with evidence and stays claim-free without it", () => {
  const frozen = freezeLearningCommit(baseInput());
  const withEvidence = gatherLearningContext(frozen, baseInput());
  const impact = assessLearningImpact(frozen, withEvidence, baseInput());
  assert.match(impact, /qubitquilt\/boop#42/);
  assert.match(impact, /qubitquilt\/boop#572/);

  const unlinked = baseInput({ prs: [], tickets: [] });
  const unlinkedContext = gatherLearningContext(freezeLearningCommit(unlinked), unlinked);
  assert.equal(assessLearningImpact(frozen, unlinkedContext, unlinked), "");
});

test("measureGoalProgress measures scored dimensions and omits the rest", () => {
  const frozen = freezeLearningCommit(baseInput());
  const context = gatherLearningContext(frozen, baseInput());
  const measured = measureGoalProgress(baseInput(), context);
  assert.equal(measured.goalId, "goal-sso");
  assert.match(measured.progress, /ticket-completion 0\.90 vs threshold 0\.80 \(met\)/);
  assert.doesNotMatch(measured.progress, /review-coverage/);

  const noVerdicts = baseInput({ verdicts: [] });
  assert.deepEqual(measureGoalProgress(noVerdicts, context), { goalId: "", progress: "" });

  const noGoal = baseInput({
    tickets: [{ ticketId: "tkt-9", externalId: "qubitquilt/boop#7", title: "SSO work" }],
  });
  const noGoalContext = gatherLearningContext(freezeLearningCommit(noGoal), noGoal);
  assert.deepEqual(measureGoalProgress(noGoal, noGoalContext), { goalId: "", progress: "" });
});

test("validateKnowledgeEntry enforces the attribution floor", () => {
  const frozen = freezeLearningCommit(baseInput());
  const context = gatherLearningContext(frozen, baseInput());
  const [entry] = buildLearningEntries(frozen, context, baseInput(), "run-1");
  assert.ok(entry);
  assert.equal(entry.theme_id, "theme-auth");
  assert.equal(entry.ticket_id, "tkt-1");
  assert.equal(entry.pr_ref, "qubitquilt/boop#42");
  assert.equal(entry.goal_id, "goal-sso");
  assert.ok((entry.impact || "").length > 0);

  assert.throws(
    () => validateKnowledgeEntry(entry, [CONFIRMED_AUTH], ""),
    (err: unknown) => err instanceof LearningValidationError && err.code === "no_run",
  );
  assert.throws(
    () =>
      validateKnowledgeEntry(
        { ...entry, ticket_id: undefined, commit_sha: "", pr_ref: "qubitquilt/boop#42" },
        [CONFIRMED_AUTH],
        "run-1",
      ),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "missing_attribution",
  );
  assert.throws(
    () =>
      validateKnowledgeEntry(
        { ...entry, ticket_id: undefined, pr_ref: undefined, impact: "claimed" },
        [CONFIRMED_AUTH],
        "run-1",
      ),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "unattributed_impact",
  );
  assert.throws(
    () => validateKnowledgeEntry({ ...entry, theme_id: "theme-billing-prop" }, [CONFIRMED_AUTH, PROPOSED_BILLING], "run-1"),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "unconfirmed_theme",
  );
  assert.throws(
    () => validateKnowledgeEntry({ ...entry, confidence: 1.5 }, [CONFIRMED_AUTH], "run-1"),
    (err: unknown) =>
      err instanceof LearningValidationError && err.code === "invalid_entry",
  );
});

test("unlinked direct push builds a provenance-only entry with no claims", () => {
  const input = baseInput({ prs: [], tickets: [], goals: [], verdicts: [] });
  const frozen = freezeLearningCommit(input);
  const context = gatherLearningContext(frozen, input);
  // No ticket theme and no tokens beyond the subject: the subject
  // token-matches the confirmed Authentication theme.
  const [entry] = buildLearningEntries(frozen, context, input, "run-1");
  assert.ok(entry);
  assert.equal(entry.impact, undefined);
  assert.equal(entry.goal_id, undefined);
  assert.equal(entry.commit_sha, SHA);
  assert.match(entry.body, /Learned from base-branch push/);
});

function makeDeps() {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: String(url), method, body });
    return {
      status: 200,
      text: async () => "{}",
      json: async () => ({}),
    };
  };
  return {
    calls,
    deps: {
      fetchImpl,
      log: () => {},
      errlog: () => {},
    },
  };
}

test("runLearningWorkflow posts the entry to the receiver", async () => {
  const { calls, deps } = makeDeps();
  const ctx = {
    dashboardUrl: "http://receiver.local",
    dashboardToken: "tok-learning",
    jobName: "boop-learning-qubitquilt-boop-1",
  };
  const result = await runLearningWorkflow(baseInput(), ctx, deps);
  assert.equal(result.knowledgePosted, true);
  assert.equal(result.entries.length, 1);
  assert.deepEqual(
    result.stages.map((s) => s.id),
    ["freeze-commit", "gather-context", "assess-impact", "goal-progress", "record-knowledge"],
  );
  const post = calls.find((c) => c.url.endsWith("/knowledge"));
  assert.ok(post, `expected a knowledge POST, saw ${JSON.stringify(calls.map((c) => c.url))}`);
  const posted = JSON.parse(post.body || "{}") as Record<string, unknown>;
  assert.equal(posted.theme_id, "theme-auth");
  assert.equal(posted.run_id, undefined); // the URL names the run, not the body
  assert.match(String(posted.body), /Learned from base-branch push/);
});

test("runLearningWorkflow records nothing under an unconfirmed ticket theme", async () => {
  const { calls, deps } = makeDeps();
  const input = baseInput({
    tickets: [
      {
        ticketId: "tkt-2",
        externalId: "qubitquilt/boop#99",
        title: "Billing invoices",
        themeId: "theme-billing-prop",
      },
    ],
  });
  const result = await runLearningWorkflow(input, { dashboardUrl: "", dashboardToken: "", jobName: "" }, deps);
  assert.equal(result.entries.length, 0);
  assert.equal(calls.filter((c) => c.url.endsWith("/knowledge")).length, 0);
});

test("loadLearningInputFromEnv parses the stamped learning context", () => {
  const input = loadLearningInputFromEnv({
    BOOP_LEARNING_CONTEXT_JSON: JSON.stringify({
      commit_sha: SHA,
      commit_ref: `qubitquilt/boop@${SHA}`,
      commit_subject: "Enforce constant-time SSO callback verification",
      base_ref: "main",
      branch_ref: "refs/heads/main",
      pull_requests: [{ pr_ref: "qubitquilt/boop#42", pr_number: 42 }],
      tickets: [
        { ticket_id: "tkt-1", external_id: "qubitquilt/boop#572", title: "Validate SSO callback state", theme_id: "theme-auth", goal_id: "goal-sso" },
      ],
      themes: [{ theme_id: "theme-auth", title: "Authentication", state: "confirmed" }],
      goals: [{ goal_id: "goal-sso", title: "SSO hardening", criteria: [{ dimension: "ticket-completion", question: "Did it deliver?", threshold: 0.8 }] }],
      verdicts: [{ run_id: "run-1", ticket_completion_score: 0.9, code_correctness_score: 0.7 }],
    }),
    BOOP_JOB_NAME: "boop-learning-qubitquilt-boop-1",
  });
  assert.equal(input.commitSha, SHA);
  assert.equal(input.baseRef, "main");
  assert.equal(input.prs?.[0]?.prRef, "qubitquilt/boop#42");
  assert.equal(input.tickets?.[0]?.themeId, "theme-auth");
  assert.equal(input.themes?.[0]?.state, "confirmed");
  assert.equal(input.goals?.[0]?.criteria?.[0]?.dimension, "ticket-completion");
  assert.equal(input.verdicts?.[0]?.ticketCompletionScore, 0.9);
  assert.equal(input.runId, "boop-learning-qubitquilt-boop-1");
});

test("runner entrypoint routes BOOP_PROFILE=learning without requiring PR env vars", async () => {
  const seenUrls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    seenUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "knowledge-1" }),
      json: async () => ({ id: "knowledge-1" }),
    };
  };

  await run(
    {
      BOOP_PROFILE: "learning",
      BOOP_REPO_OWNER: "qubitquilt",
      BOOP_REPO_NAME: "boop",
      BOOP_REPO_REF: "main",
      BOOP_REPO_SHA: SHA,
      BOOP_LEARNING_CONTEXT_JSON: JSON.stringify({
        commit_sha: SHA,
        commit_ref: `qubitquilt/boop@${SHA}`,
        commit_subject: "Enforce constant-time SSO callback verification",
        base_ref: "main",
        branch_ref: "refs/heads/main",
        pull_requests: [{ pr_ref: "qubitquilt/boop#42", pr_number: 42 }],
        tickets: [
          { ticket_id: "tkt-1", external_id: "qubitquilt/boop#572", title: "Validate SSO callback state", theme_id: "theme-auth" },
        ],
        themes: [{ theme_id: "theme-auth", title: "Authentication", description: "SSO sign-in and OAuth callback flows", state: "confirmed" }],
        goals: [],
        verdicts: [],
      }),
      BOOP_DASHBOARD_URL: "http://receiver.local",
      BOOP_DASHBOARD_TOKEN: "tok-learning-env",
      BOOP_JOB_NAME: "boop-learning-qubitquilt-boop-9999999999",
    },
    { fetchImpl, logWriter: () => {} },
  );

  assert.ok(
    seenUrls.some((u) => u.endsWith("/api/runs/boop-learning-qubitquilt-boop-9999999999/knowledge")),
    `expected POST /knowledge call, saw ${JSON.stringify(seenUrls)}`,
  );
});

test("runLearningWorkflow marks record-knowledge failed when the knowledge post fails", async () => {
  const calls: { url: string; body?: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: String(url), body });
    // The receiver refuses the knowledge write with a 500; every
    // other dashboard post (stage reports, status) succeeds.
    const status = String(url).endsWith("/knowledge") ? 500 : 200;
    return {
      status,
      text: async () => "{}",
      json: async () => ({}),
    };
  };
  const ctx = {
    dashboardUrl: "http://receiver.local",
    dashboardToken: "tok-learning",
    jobName: "boop-learning-qubitquilt-boop-1",
  };
  const result = await runLearningWorkflow(baseInput(), ctx, {
    fetchImpl,
    log: () => {},
    errlog: () => {},
  });

  assert.equal(result.knowledgePosted, false);
  assert.equal(result.entries.length, 1);
  const recordStage = result.stages.find((s) => s.id === "record-knowledge");
  assert.equal(recordStage?.status, "failed");
  assert.match(recordStage?.detail || "", /persistence failed/);
  // The knowledge post was attempted (initial try plus one retry).
  const knowledgePosts = calls.filter((c) => c.url.endsWith("/knowledge"));
  assert.ok(knowledgePosts.length >= 1, "expected at least one knowledge POST attempt");
  // A failed dashboard status was posted for the run.
  const failedStatus = calls.find(
    (c) => c.url.endsWith("/status") && (c.body || "").includes('"failed"'),
  );
  assert.ok(failedStatus, `expected a failed status post, saw ${JSON.stringify(calls.map((c) => c.url))}`);
});

test("token-match never selects an unconfirmed theme", () => {
  const input = baseInput({
    // No ticket theme: resolution falls to token-matching. The
    // commit subject stays clear of the confirmed theme's terms so
    // the proposed Billing theme is the only token overlap.
    commitSubject: "Quarterly billing changes",
    tickets: [
      {
        ticketId: "tkt-billing",
        externalId: "qubitquilt/boop#100",
        title: "Billing usage invoices and discounts",
      },
    ],
    verdicts: [],
    goals: [],
  });
  const context = gatherLearningContext(freezeLearningCommit(input), input);
  const resolution = resolveLearningTheme(input, context);
  // The proposed Billing theme is the only overlap; confirmed-only
  // matching must leave the theme unresolved.
  assert.equal(resolution.theme, null);
  assert.match(resolution.reason, /No confirmed theme matched/);
});

test("measureGoalProgress reports not-met below threshold", () => {
  const input = baseInput({
    verdicts: [
      { runId: "run-1", ticketCompletionScore: 0.6, codeCorrectnessScore: 0.4 },
    ],
  });
  const context = gatherLearningContext(freezeLearningCommit(input), input);
  const measured = measureGoalProgress(input, context);
  assert.equal(measured.goalId, "goal-sso");
  assert.match(measured.progress, /ticket-completion 0\.60 vs threshold 0\.80 \(not met\)/);
});

test("measureGoalProgress lets the latest verdict govern, not the best", () => {
  const frozen = freezeLearningCommit(baseInput());
  const context = gatherLearningContext(frozen, baseInput());

  const regressed = baseInput({
    verdicts: [
      { runId: "run-early", ticketCompletionScore: 0.95, codeCorrectnessScore: 0.95 },
      { runId: "run-latest", ticketCompletionScore: 0.6, codeCorrectnessScore: 0.95 },
    ],
  });
  const regressedResult = measureGoalProgress(regressed, context);
  assert.match(regressedResult.progress, /ticket-completion 0\.60 vs threshold 0\.80 \(not met\)/);

  const improved = baseInput({
    verdicts: [
      { runId: "run-early", ticketCompletionScore: 0.6, codeCorrectnessScore: 0.95 },
      { runId: "run-latest", ticketCompletionScore: 0.95, codeCorrectnessScore: 0.95 },
    ],
  });
  const improvedResult = measureGoalProgress(improved, context);
  assert.match(improvedResult.progress, /ticket-completion 0\.95 vs threshold 0\.80 \(met\)/);
});
