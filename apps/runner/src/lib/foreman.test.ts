// BOOP-574 (#1084): unit and orchestration tests for the coding
// foreman's stage slices.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assessAcceptance,
  confirmEnoughContext,
  groupPlanByTheme,
  loadForemanInputFromEnv,
  mergePullRequest,
  runForemanWorkflow,
  type ForemanDeps,
  type ForemanSliceInput,
  type ForemanSliceItem,
} from "./foreman.ts";
import { buildCodingPrompt, defaultCreatePullRequest } from "./coding.ts";
import type { FetchLike } from "../types.ts";

const CTX = {
  dashboardUrl: "http://receiver.local",
  dashboardToken: "tok-foreman",
  jobName: "boop-coding-foreman-acme-widgets-1",
};

function baseItem(
  overrides: Partial<ForemanSliceItem> = {},
): ForemanSliceItem {
  return {
    id: "item-1",
    theme_id: "theme-auth",
    ticket_id: "tkt-1",
    title: "Add callback state check",
    branch: "boop/plan-callback",
    scope: "Verify the state parameter in the OAuth callback.",
    definition_of_done: "Unit tests cover valid and mismatched state.",
    state: "planned",
    pr_number: 0,
    pr_url: "",
    ...overrides,
  };
}

function baseInput(
  overrides: Partial<ForemanSliceInput> = {},
): ForemanSliceInput {
  return {
    slice: "dispatch",
    plan_id: "plan-1",
    tenant_id: "acme",
    goal_id: "goal-1",
    owner: "acme",
    repo: "widgets",
    base_ref: "main",
    head_sha: "aaaaaaa111111111111111111111111111111111",
    plan_status: "approved",
    items: [baseItem()],
    ...overrides,
  };
}

type FakeResponse = { status: number; body?: string };
type RecordedCall = { url: string; method: string; body: string };

function makeFetch(
  handler: (call: RecordedCall) => FakeResponse,
): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, opts) => {
    const method =
      typeof opts?.method === "string" ? opts.method : "GET";
    const body = typeof opts?.body === "string" ? opts.body : "";
    const call = { url, method, body };
    calls.push(call);
    const res = handler(call);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => res.body ?? "",
      json: async () => (res.body ? JSON.parse(res.body) : {}),
    };
  };
  return { fetchImpl, calls };
}

function makeDeps(fetchImpl: FetchLike): ForemanDeps {
  return {
    fetchImpl,
    log: () => {},
    errlog: () => {},
    githubToken: "tok-gh",
  };
}

function receiverHandler(
  dispatchStatus = 202,
  dispatchBody?: string,
): (call: RecordedCall) => FakeResponse {
  return (call) => {
    if (call.url.endsWith("/dispatch") && call.method === "POST") {
      return {
        status: dispatchStatus,
        body:
          dispatchBody ??
          JSON.stringify({
            workflow_id: "dispatch:x",
            run_id: "boop-coding-acme-widgets-1",
            status: "accepted",
          }),
      };
    }
    return { status: 200, body: "{}" };
  };
}

function callsTo(calls: RecordedCall[], suffix: string): RecordedCall[] {
  return calls.filter((c) => c.url.endsWith(suffix));
}

function metVerdict() {
  return {
    outcome: "met",
    ticket_completion: { met: true, score: 0.95, threshold: 0.8 },
    code_correctness: { met: true, score: 0.9, threshold: 0.8 },
  };
}

test("confirmEnoughContext requires approval and complete items", () => {
  assert.equal(confirmEnoughContext(baseInput()).ok, true);

  const unapproved = confirmEnoughContext(
    baseInput({ plan_status: "ready" }),
  );
  assert.equal(unapproved.ok, false);
  assert.ok(unapproved.reasons.some((r) => r.includes("not approved")));

  const noBranch = confirmEnoughContext(
    baseInput({ items: [baseItem({ branch: " " })] }),
  );
  assert.equal(noBranch.ok, false);
  assert.ok(noBranch.reasons.some((r) => r.includes("item-1")));

  const noTheme = confirmEnoughContext(
    baseInput({ items: [baseItem({ theme_id: "" })] }),
  );
  assert.equal(noTheme.ok, false);

  const noScope = confirmEnoughContext(
    baseInput({ items: [baseItem({ scope: "" })] }),
  );
  assert.equal(noScope.ok, false);

  const noDod = confirmEnoughContext(
    baseInput({ items: [baseItem({ definition_of_done: "" })] }),
  );
  assert.equal(noDod.ok, false);

  const empty = confirmEnoughContext(baseInput({ items: [] }));
  assert.equal(empty.ok, false);
});

test("groupPlanByTheme preserves theme order", () => {
  const groups = groupPlanByTheme([
    baseItem({ id: "a", theme_id: "t1" }),
    baseItem({ id: "b", theme_id: "t2" }),
    baseItem({ id: "c", theme_id: "t1" }),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.themeId, g.items.map((i) => i.id)]),
    [
      ["t1", ["a", "c"]],
      ["t2", ["b"]],
    ],
  );
});

test("assessAcceptance requires verdict met and goal thresholds", () => {
  const criteria = [
    { dimension: "ticket-completion", threshold: 0.8 },
    { dimension: "code-correctness", threshold: 0.9 },
  ];
  // Verdict met but code-correctness 0.9 meets goal threshold 0.9.
  assert.equal(assessAcceptance(criteria, metVerdict()).mergeAllowed, true);
  // Goal threshold above the verdict score fails even though the
  // verdict itself passed at its own (lower) threshold.
  const strict = assessAcceptance(
    [{ dimension: "code-correctness", threshold: 0.95 }],
    metVerdict(),
  );
  assert.equal(strict.mergeAllowed, false);
  assert.ok(strict.reasons.some((r) => r.includes("below threshold")));
  // A dimension the verdict does not score fails closed.
  const unscored = assessAcceptance(
    [{ dimension: "change-clarity", threshold: 0.5 }],
    metVerdict(),
  );
  assert.equal(unscored.mergeAllowed, false);
  assert.ok(unscored.reasons.some((r) => r.includes("no verdict score")));
  // Not-met verdict and missing verdict both refuse.
  assert.equal(
    assessAcceptance(criteria, {
      outcome: "not_met",
      ticket_completion: { met: false, score: 0.2, threshold: 0.8 },
      code_correctness: { met: true, score: 0.9, threshold: 0.8 },
    }).mergeAllowed,
    false,
  );
  assert.equal(assessAcceptance(criteria, null).mergeAllowed, false);
  assert.equal(assessAcceptance(criteria, undefined).mergeAllowed, false);
});

test("dispatch slice sends one coder per item with plan coordinates", async () => {
  const { fetchImpl, calls } = makeFetch(receiverHandler());
  const input = baseInput({
    items: [
      baseItem({ id: "item-1", theme_id: "t1" }),
      baseItem({ id: "item-2", theme_id: "t2", branch: "boop/other" }),
    ],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "dispatched");
  assert.equal(result.dispatched.length, 2);
  const dispatches = callsTo(calls, "/dispatch").filter(
    (c) => c.method === "POST",
  );
  assert.equal(dispatches.length, 2);
  const first = JSON.parse(dispatches[0]!.body) as {
    facet: string;
    workflow: string;
    anchor_ref: string;
    payload: { plan_id: string; plan_item_id: string };
  };
  assert.equal(first.facet, "coding");
  assert.equal(first.workflow, "coding");
  assert.equal(first.anchor_ref, "item-1");
  assert.equal(first.payload.plan_id, "plan-1");
  assert.equal(first.payload.plan_item_id, "item-1");
  const sliceResults = callsTo(calls, "/foreman-slice-result");
  assert.equal(sliceResults.length, 1);
  assert.ok(sliceResults[0]!.body.includes('"outcome":"dispatched"'));
});

test("dispatch slice without context dispatches nothing", async () => {
  const { fetchImpl, calls } = makeFetch(receiverHandler());
  const input = baseInput({ plan_status: "ready" });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "no_context");
  assert.equal(
    callsTo(calls, "/dispatch").filter((c) => c.method === "POST").length,
    0,
  );
});

test("dispatch slice stops at a refused coder dispatch", async () => {
  const { fetchImpl, calls } = makeFetch(
    receiverHandler(403, JSON.stringify({ code: "cost_cap_exceeded" })),
  );
  const input = baseInput({
    items: [baseItem({ id: "item-1" }), baseItem({ id: "item-2" })],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "blocked:cost_cap_exceeded");
  // First refusal stops the slice: item-2 never dispatched.
  assert.equal(
    callsTo(calls, "/dispatch").filter((c) => c.method === "POST").length,
    1,
  );
});

test("assess slice merges at acceptance and records the merge", async () => {
  const handler = (call: RecordedCall): FakeResponse => {
    if (call.url.startsWith("https://api.github.com/") && call.method === "GET") {
      return { status: 200, body: JSON.stringify({ head: { sha: "bbbbbbb2222222222222222222222222222222" } }) };
    }
    if (call.url.endsWith("/merge") && call.method === "PUT") {
      return { status: 200, body: JSON.stringify({ sha: "ccccccc3333333333333333333333333333333" }) };
    }
    return receiverHandler()(call);
  };
  const { fetchImpl, calls } = makeFetch(handler);
  const input = baseInput({
    slice: "assess",
    plan_status: "in_flight",
    items: [baseItem({ id: "item-1", state: "in_review", pr_number: 42, pr_url: "https://github.com/acme/widgets/pull/42" })],
    assessments: [
      {
        item_id: "item-1",
        pr_number: 42,
        pr_url: "https://github.com/acme/widgets/pull/42",
        reviewed_head_sha: "bbbbbbb2222222222222222222222222222222",
        verdict: metVerdict(),
      },
    ],
    goal_criteria: [{ dimension: "ticket-completion", threshold: 0.8 }],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "merged");
  const merges = callsTo(calls, "/merge");
  assert.equal(merges.length, 1);
  assert.ok(merges[0]!.body.includes('"merge_method":"merge"'));
  const records = callsTo(calls, "/merge-record");
  assert.equal(records.length, 1);
  const body = JSON.parse(records[0]!.body) as Record<string, unknown>;
  assert.equal(body.outcome, "merged");
  assert.equal(body.merge_commit_sha, "ccccccc3333333333333333333333333333333");
  assert.equal(body.head_sha, "bbbbbbb2222222222222222222222222222222");
  assert.equal(body.plan_item_id, "item-1");
});

test("assess slice halts with the named outcome on protection refusal", async () => {
  const handler = (call: RecordedCall): FakeResponse => {
    if (call.url.startsWith("https://api.github.com/") && call.method === "GET") {
      return { status: 200, body: JSON.stringify({ head: { sha: "bbbbbbb2222222222222222222222222222222" } }) };
    }
    if (call.url.endsWith("/merge") && call.method === "PUT") {
      return { status: 405, body: JSON.stringify({ message: "protected branch" }) };
    }
    return receiverHandler()(call);
  };
  const { fetchImpl, calls } = makeFetch(handler);
  const input = baseInput({
    slice: "assess",
    plan_status: "in_flight",
    items: [baseItem({ id: "item-1", state: "in_review", pr_number: 42 })],
    assessments: [
      {
        item_id: "item-1",
        pr_number: 42,
        pr_url: "",
        reviewed_head_sha: "bbbbbbb2222222222222222222222222222222",
        verdict: metVerdict(),
      },
    ],
    goal_criteria: [],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "halted");
  const records = callsTo(calls, "/merge-record");
  assert.equal(records.length, 1);
  const body = JSON.parse(records[0]!.body) as Record<string, unknown>;
  assert.equal(body.outcome, "merge_refused_by_branch_protection");
});

test("assess slice iterates with feedback instead of merging", async () => {
  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.url.startsWith("https://api.github.com/") && call.method === "GET") {
      return { status: 200, body: JSON.stringify({ head: { sha: "bbbbbbb2222222222222222222222222222222" } }) };
    }
    return receiverHandler()(call);
  });
  const input = baseInput({
    slice: "assess",
    plan_status: "in_flight",
    items: [baseItem({ id: "item-1", state: "in_review", pr_number: 42 })],
    assessments: [
      {
        item_id: "item-1",
        pr_number: 42,
        pr_url: "",
        reviewed_head_sha: "bbbbbbb2222222222222222222222222222222",
        verdict: {
          outcome: "not_met",
          ticket_completion: { met: false, score: 0.2, threshold: 0.8 },
          code_correctness: { met: true, score: 0.9, threshold: 0.8 },
        },
      },
    ],
    goal_criteria: [],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "iterating");
  assert.equal(callsTo(calls, "/merge").length, 0);
  assert.equal(callsTo(calls, "/merge-record").length, 0);
  const dispatches = callsTo(calls, "/dispatch").filter(
    (c) => c.method === "POST",
  );
  assert.equal(dispatches.length, 1);
  const body = JSON.parse(dispatches[0]!.body) as {
    payload: { feedback?: string };
    head_sha?: string;
  };
  assert.ok(body.payload.feedback?.includes("ticket-completion"));
  assert.equal(body.head_sha, "bbbbbbb2222222222222222222222222222222");
});

test("assess slice does not merge a stale head", async () => {
  const handler = (call: RecordedCall): FakeResponse => {
    if (call.url.startsWith("https://api.github.com/") && call.method === "GET") {
      return { status: 200, body: JSON.stringify({ head: { sha: "ddddddd4444444444444444444444444444444" } }) };
    }
    return receiverHandler()(call);
  };
  const { fetchImpl, calls } = makeFetch(handler);
  const input = baseInput({
    slice: "assess",
    plan_status: "in_flight",
    items: [baseItem({ id: "item-1", state: "in_review", pr_number: 42 })],
    assessments: [
      {
        item_id: "item-1",
        pr_number: 42,
        pr_url: "",
        reviewed_head_sha: "bbbbbbb2222222222222222222222222222222",
        verdict: metVerdict(),
      },
    ],
    goal_criteria: [],
  });
  const result = await runForemanWorkflow(input, CTX, makeDeps(fetchImpl));
  assert.equal(result.outcome, "iterating");
  assert.equal(callsTo(calls, "/merge").length, 0);
  assert.equal(callsTo(calls, "/merge-record").length, 0);
});

test("mergePullRequest maps 405 to the distinct refusal outcome", async () => {
  const { fetchImpl } = makeFetch((call) => {
    if (call.method === "GET") {
      return { status: 200, body: JSON.stringify({ head: { sha: "abc123" } }) };
    }
    return { status: 405, body: "{}" };
  });
  const deps = makeDeps(fetchImpl);
  const outcome = await mergePullRequest(deps, {
    owner: "acme",
    repo: "widgets",
    prNumber: 7,
    reviewedHeadSha: "abc123",
  });
  assert.deepEqual(outcome, { outcome: "merge_refused_by_branch_protection" });
});

test("loadForemanInputFromEnv parses the slice stamp", () => {
  const input = loadForemanInputFromEnv({
    BOOP_FOREMAN_SLICE_JSON: JSON.stringify(baseInput()),
  });
  assert.equal(input.plan_id, "plan-1");
  assert.equal(input.items.length, 1);
  assert.equal(input.items[0]!.id, "item-1");
  const empty = loadForemanInputFromEnv({});
  assert.equal(empty.plan_id, "");
  assert.deepEqual(empty.items, []);
});

test("coding prompt carries foreman feedback and ship reuses an open PR", async () => {
  const prompt = buildCodingPrompt({
    id: "item-1",
    plan_id: "plan-1",
    title: "T",
    branch: "boop/x",
    scope: "S",
    definition_of_done: "D",
    feedback: "Fix the state check on the error path.",
  });
  assert.ok(prompt.includes("Review feedback to address:"));
  assert.ok(prompt.includes("Fix the state check"));

  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.method === "GET") {
      return {
        status: 200,
        body: JSON.stringify([
          { number: 9, html_url: "https://github.com/acme/widgets/pull/9" },
        ]),
      };
    }
    return { status: 201, body: JSON.stringify({ number: 10, html_url: "https://example.test/10" }) };
  });
  const pr = await defaultCreatePullRequest(
    {
      planItem: {
        id: "item-1",
        plan_id: "plan-1",
        title: "T",
        branch: "boop/x",
        scope: "S",
        definition_of_done: "D",
      },
      owner: "acme",
      repo: "widgets",
      defaultBranch: "main",
      repoDir: "/work/repo",
    },
    { fetchImpl, log: () => {}, errlog: () => {}, githubToken: "tok" } as never,
  );
  assert.deepEqual(pr, { number: 9, url: "https://github.com/acme/widgets/pull/9" });
  // No creation POST happened: the open PR was reused.
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});
