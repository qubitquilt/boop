// BOOP-572 (#1082): unit and orchestration tests for the planning runner.

import { test } from "node:test";
import assert from "node:assert/strict";

import { run } from "../index.ts";
import {
  PLANNING_STAGE_IDS,
  PlanValidationError,
  buildDevelopmentPlan,
  freezePlanningInputs,
  loadPlanningInputFromEnv,
  resolvePlanningThemes,
  runPlanningWorkflow,
  validatePlanItemsHaveConfirmedThemes,
  type PlanningInput,
  type PlanningTheme,
} from "./planning.ts";
import type { FetchLike } from "../types.ts";

const CONFIRMED_AUTH: PlanningTheme = {
  id: "theme-auth",
  title: "Authentication",
  description: "SSO sign-in and OAuth callback flows",
  state: "confirmed",
};

const PROPOSED_BILLING: PlanningTheme = {
  id: "theme-billing-prop",
  title: "Billing",
  description: "Usage invoices and discounts",
  state: "proposed",
};

const ARCHIVED_LEGACY: PlanningTheme = {
  id: "theme-legacy",
  title: "Legacy Auth",
  description: "Retired auth stack",
  state: "archived",
};

function makeDeps(responder: (url: string, init: { method?: string; body?: string }) => { status: number; body?: string }) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const logs: Array<{ stage: string; msg: string }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, body });
    const res = responder(url, { method, body });
    return {
      status: res.status,
      text: async () => res.body ?? "",
      json: async () => (res.body ? JSON.parse(res.body) : {}),
    };
  };
  return {
    calls,
    logs,
    deps: {
      fetchImpl,
      log: (stage: string, msg: string) => logs.push({ stage, msg }),
      errlog: (stage: string, msg: string) => logs.push({ stage, msg }),
    },
  };
}

test("freezePlanningInputs computes deterministic SHA-256 digests for ticket and repository", () => {
  const input: PlanningInput = {
    goalId: "goal-sso",
    ticket: {
      id: "tkt-1",
      title: "Validate SSO callback state",
      body: "Check apps/receiver/internal/auth/handler.go for constant-time compare.",
      owner: "acme",
      repo: "boop",
      number: 42,
    },
    repoRef: "main",
    repoSha: "0123456789abcdef0123456789abcdef01234567",
    repoFiles: ["b.go", "a.go"],
    themes: [CONFIRMED_AUTH],
  };

  const first = freezePlanningInputs(input);
  const second = freezePlanningInputs({ ...input, repoFiles: ["a.go", "b.go"] });

  assert.match(first.ticketBodyDigest, /^[0-9a-f]{64}$/);
  assert.match(first.repoContextDigest, /^[0-9a-f]{64}$/);
  assert.match(first.combinedInputDigest, /^[0-9a-f]{64}$/);
  assert.equal(first.repoContextDigest, second.repoContextDigest);
  assert.equal(first.combinedInputDigest, second.combinedInputDigest);
  assert.deepEqual(first.referencedPaths, ["apps/receiver/internal/auth/handler.go"]);

  // Preserves valid pre-computed BOOP-560 bodyDigest when supplied.
  const precomputed = "a".repeat(64);
  const frozenPreset = freezePlanningInputs({
    ...input,
    ticket: { ...input.ticket, bodyDigest: precomputed },
  });
  assert.equal(frozenPreset.ticketBodyDigest, precomputed);
});

test("resolvePlanningThemes matches confirmed themes and refuses to group under proposed/archived themes", () => {
  const baseInput: PlanningInput = {
    goalId: "goal-sso",
    ticket: {
      id: "tkt-1",
      title: "Harden OAuth callback session check",
      body: "Verify state parameter on SSO sign-in.",
    },
    repoRef: "main",
    repoSha: "0123456789abcdef0123456789abcdef01234567",
    themes: [CONFIRMED_AUTH, PROPOSED_BILLING, ARCHIVED_LEGACY],
  };

  const matched = resolvePlanningThemes(freezePlanningInputs(baseInput), baseInput);
  assert.equal(matched.matchedTheme?.id, CONFIRMED_AUTH.id);
  assert.equal(matched.needsConfirmation, false);
  assert.deepEqual(matched.proposedThemes, []);

  // Ticket pointing to a proposed theme must NOT become a group; surfaces proposal.
  const proposedInput: PlanningInput = {
    ...baseInput,
    ticket: {
      id: "tkt-2",
      title: "Fix invoice discount totals",
      body: "Billing totals double-count discounts.",
      themeId: PROPOSED_BILLING.id,
    },
  };
  const unmatched = resolvePlanningThemes(freezePlanningInputs(proposedInput), proposedInput);
  assert.equal(unmatched.matchedTheme, null);
  assert.equal(unmatched.needsConfirmation, true);
  assert.equal(unmatched.proposedThemes.length, 1);
  assert.equal(unmatched.proposedThemes[0]?.theme_id, PROPOSED_BILLING.id);

  // Ticket with no matching confirmed theme derives a new proposal and keeps items empty.
  const noMatchInput: PlanningInput = {
    ...baseInput,
    ticket: {
      id: "tkt-3",
      title: "Tune notification retries",
      body: "Adjust webhook backoff in apps/alerts/retry.go.",
    },
  };
  const frozenNoMatch = freezePlanningInputs(noMatchInput);
  const themeRes = resolvePlanningThemes(frozenNoMatch, noMatchInput);
  assert.equal(themeRes.matchedTheme, null);
  assert.equal(themeRes.needsConfirmation, true);
  assert.equal(themeRes.proposedThemes.length, 1);

  const plan = buildDevelopmentPlan(frozenNoMatch, themeRes, noMatchInput);
  assert.deepEqual(plan.items, []);
  assert.equal(plan.proposed_themes.length, 1);
});

test("validatePlanItemsHaveConfirmedThemes refuses theme-less and unconfirmed items", () => {
  assert.throws(
    () =>
      validatePlanItemsHaveConfirmedThemes(
        [
          {
            theme_id: "   ",
            ticket_id: "tkt-1",
            title: "No theme",
            scope: "Scope",
            definition_of_done: "DoD",
          },
        ],
        [CONFIRMED_AUTH],
      ),
    (err: unknown) => err instanceof PlanValidationError && err.code === "missing_theme",
  );

  for (const unconfirmed of [PROPOSED_BILLING.id, ARCHIVED_LEGACY.id, "theme-unknown"]) {
    assert.throws(
      () =>
        validatePlanItemsHaveConfirmedThemes(
          [
            {
              theme_id: unconfirmed,
              ticket_id: "tkt-1",
              title: "Unconfirmed theme",
              scope: "Scope",
              definition_of_done: "DoD",
            },
          ],
          [CONFIRMED_AUTH, PROPOSED_BILLING, ARCHIVED_LEGACY],
        ),
      (err: unknown) => err instanceof PlanValidationError && err.code === "unconfirmed_theme",
    );
  }
});

test("validatePlanItemsHaveConfirmedThemes slugifies generated branch segments at the edges", () => {
  const base = { theme_id: CONFIRMED_AUTH.id, scope: "Scope", definition_of_done: "DoD" };
  const items = validatePlanItemsHaveConfirmedThemes(
    [
      // All-punctuation segments collapse to "" and fall back to "work".
      { ...base, ticket_id: "!!!", title: "---" },
      // Leading/trailing punctuation becomes dashes, then is trimmed.
      { ...base, ticket_id: "tkt-2", title: "-Hello_World-" },
      // The 24-char slice lands on the separator: the trailing dash is trimmed.
      { ...base, ticket_id: "tkt-3", title: `${"a".repeat(23)} b` },
    ],
    [CONFIRMED_AUTH],
  );
  assert.deepEqual(
    items.map((i) => i.branch),
    ["boop/plan-work-work", "boop/plan-tkt-2-hello-world", `boop/plan-tkt-3-${"a".repeat(23)}`],
  );
});

test("runPlanningWorkflow posts durable plan and gates downstream dispatch on planPosted === true", async () => {
  const input: PlanningInput = {
    goalId: "goal-sso",
    ticket: {
      id: "tkt-sso-1",
      title: "Validate SSO callback state",
      body: "Verify state parameter in apps/receiver/internal/auth/handler.go.",
      owner: "acme",
      repo: "boop",
      number: 1082,
      themeId: CONFIRMED_AUTH.id,
    },
    repoRef: "main",
    repoSha: "0123456789abcdef0123456789abcdef01234567",
    themes: [CONFIRMED_AUTH],
    dispatchDownstream: true,
  };

  const ctx = {
    dashboardUrl: "http://receiver.local",
    dashboardToken: "tok-plan",
    jobName: "boop-planning-acme-boop-1111111111",
  };

  // Happy path: POST /plan succeeds -> downstream coding-foreman dispatches.
  const ok = makeDeps((url) => {
    if (url.endsWith("/plan")) return { status: 200, body: JSON.stringify({ id: "plan-1" }) };
    if (url.endsWith("/dispatch")) {
      return {
        status: 202,
        body: JSON.stringify({
          workflow_id: "wf-foreman-1",
          run_id: "run-foreman-1",
          status: "queued",
        }),
      };
    }
    return { status: 200, body: "{}" };
  });

  const res = await runPlanningWorkflow(input, ctx, ok.deps);
  assert.equal(res.planPosted, true);
  assert.equal(res.plan.items.length, 1);
  assert.equal(res.plan.items[0]?.theme_id, CONFIRMED_AUTH.id);
  assert.deepEqual(
    res.stages.map((s) => s.id),
    [...PLANNING_STAGE_IDS],
  );
  assert.ok(res.stages.every((s) => s.status === "passed"));
  assert.equal(res.dispatch?.ok, true);
  assert.ok(ok.calls.some((c) => c.url.endsWith("/api/runs/boop-planning-acme-boop-1111111111/plan")));
  assert.ok(ok.calls.some((c) => c.url.endsWith("/api/runs/boop-planning-acme-boop-1111111111/dispatch")));

  // Failure path: POST /plan returns 400/500 -> planPosted is false, NO dispatch!
  const fail = makeDeps((url) => {
    if (url.endsWith("/plan")) return { status: 400, body: JSON.stringify({ field: "items", message: "bad" }) };
    return { status: 200, body: "{}" };
  });
  const failRes = await runPlanningWorkflow(input, ctx, fail.deps);
  assert.equal(failRes.planPosted, false);
  assert.equal(failRes.dispatch, null);
  assert.equal(failRes.stages.at(-1)?.status, "failed");
  assert.equal(
    fail.calls.some((c) => c.url.endsWith("/dispatch")),
    false,
    "must not dispatch downstream when plan persistence fails",
  );
});

test("loadPlanningInputFromEnv parses planning job environment variables", () => {
  const input = loadPlanningInputFromEnv({
    BOOP_GOAL_ID: "goal-sso",
    BOOP_TICKET_ID: "tkt-1",
    BOOP_ISSUE_TITLE: "Validate SSO",
    BOOP_ISSUE_BODY: "Check callback state.",
    BOOP_TICKET_BODY_DIGEST: "b".repeat(64),
    BOOP_TICKET_THEME_ID: "theme-auth",
    BOOP_REPO_OWNER: "acme",
    BOOP_REPO_NAME: "boop",
    BOOP_ISSUE_NUMBER: "42",
    BOOP_REPO_REF: "main",
    BOOP_REPO_SHA: "deadbeef1234567",
    BOOP_THEMES_JSON: JSON.stringify([CONFIRMED_AUTH]),
    BOOP_PLAN_DISPATCH_DOWNSTREAM: "1",
  });
  assert.equal(input.goalId, "goal-sso");
  assert.equal(input.ticket.id, "tkt-1");
  assert.equal(input.ticket.themeId, "theme-auth");
  assert.equal(input.ticket.number, 42);
  assert.equal(input.repoRef, "main");
  assert.equal(input.repoSha, "deadbeef1234567");
  assert.equal(input.themes.length, 1);
  assert.equal(input.dispatchDownstream, true);
});

test("runner entrypoint routes BOOP_PROFILE=planning without requiring PR env vars", async () => {
  const seenUrls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    seenUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "plan-env-1" }),
      json: async () => ({ id: "plan-env-1" }),
    };
  };

  await run(
    {
      BOOP_PROFILE: "planning",
      BOOP_GOAL_ID: "goal-sso",
      BOOP_TICKET_ID: "tkt-env-plan-1",
      BOOP_TICKET_THEME_ID: CONFIRMED_AUTH.id,
      BOOP_REPO_OWNER: "qubitquilt",
      BOOP_REPO_NAME: "boop",
      BOOP_ISSUE_NUMBER: "572",
      BOOP_ISSUE_TITLE: "Validate SSO callback state",
      BOOP_ISSUE_BODY: "Enforce constant-time state verification in apps/receiver/internal/auth/handler.go.",
      BOOP_REPO_REF: "main",
      BOOP_REPO_SHA: "0123456789abcdef0123456789abcdef01234567",
      BOOP_THEMES_JSON: JSON.stringify([CONFIRMED_AUTH]),
      BOOP_DASHBOARD_URL: "http://receiver.local",
      BOOP_DASHBOARD_TOKEN: "tok-plan-env",
      BOOP_JOB_NAME: "boop-planning-qubitquilt-boop-9999999999",
    },
    { fetchImpl, logWriter: () => {} },
  );

  assert.ok(
    seenUrls.some((u) => u.endsWith("/api/runs/boop-planning-qubitquilt-boop-9999999999/plan")),
    `expected POST /plan call, saw ${JSON.stringify(seenUrls)}`,
  );
});
