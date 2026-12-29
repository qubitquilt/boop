/**
 * BOOP-37 / 281 / 283 / 284: the tenant-UI fetcher's
 * unit tests. Same fake-fetch discipline as client.test.ts
 * — the new TenantApiClient routes hit the right paths with
 * the right methods + bodies, and errors surface through
 * the shared BoopApiError.
 */

import { test } from "bun:test";
import assert from "node:assert/strict";

import { BoopApiError, TenantApiClient, tenantLoginURL } from "./tenant.ts";
import type { components } from "./types.gen.ts";

type Recorded = { url: string; method: string; headers: Record<string, string>; body?: string };

function fakeFetch(respond: (r: Recorded) => { status: number; body?: string }) {
  const calls: Recorded[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined });
    const { status, body } = respond(calls[calls.length - 1]);
    return new Response(body ?? "", { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

test("tenantLoginURL builds the receiver OAuth entry point", () => {
  assert.equal(tenantLoginURL("acme"), "/auth/tenant/acme/login");
  assert.equal(tenantLoginURL("a b"), "/auth/tenant/a%20b/login");
});

test("getTenantRun hits the detail route", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: JSON.stringify({ id: "r1", total_tokens: 1500 }) }));
  const client = new TenantApiClient("http://receiver", impl);
  const run = await client.getTenantRun("acme", "r1");
  assert.equal(run.id, "r1");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/runs/r1");
  assert.equal(calls[0].method, "GET");
});

test("getTenantRunSummary uses the curated summary route", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ run_id: "r1", verdict: "approve" }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const got = await client.getTenantRunSummary("acme", "r1");
  assert.equal(got.verdict, "approve");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/runs/r1/summary");
  assert.equal(typeof (client as unknown as Record<string, unknown>)["presignArtifactDownload"], "undefined");
});

test("testTenantModel posts the model body", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: JSON.stringify({ id: "openai/gpt-4o", name: "GPT-4o" }) }));
  const client = new TenantApiClient("http://receiver", impl);
  const got = await client.testTenantModel("acme", "openai/gpt-4o");
  assert.equal(got.name, "GPT-4o");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body, JSON.stringify({ model: "openai/gpt-4o" }));
});

test("listSkills decodes the catalog", async () => {
  const { impl } = fakeFetch(() => ({ status: 200, body: JSON.stringify({ skills: [{ id: "magic-values", title: "Magic Values" }] }) }));
  const client = new TenantApiClient("http://receiver", impl);
  const got = await client.listSkills();
  assert.equal(got.skills[0].id, "magic-values");
});

test("listTenantProfiles hits /api/tenants/{id}/profiles and encodes slug", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({
      profiles: [
        {
          name: "review",
          engine: "opencode",
          token_permissions: { contents: "read", issues: "write", pull_requests: "write" },
          repository_scope: "repo",
          enabled_tools: [],
          job_deadline_seconds: 0,
          resource_class: "standard",
        },
        {
          name: "review-autofix",
          engine: "opencode",
          token_permissions: { contents: "write", issues: "write", pull_requests: "write" },
          repository_scope: "repo",
          enabled_tools: [],
          job_deadline_seconds: 0,
          resource_class: "standard",
        },
      ],
    }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const got = await client.listTenantProfiles("acme corp");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme%20corp/profiles");
  assert.equal(got.profiles.length, 2);
  assert.equal(got.profiles[1].name, "review-autofix");
});

test("secrets round trip: GET stamps, PUT encrypts", async () => {
  const { impl, calls } = fakeFetch((r) =>
    r.method === "PUT"
      ? { status: 200, body: JSON.stringify({ kind: "openrouter", fingerprint: "sha256:abcd1234ef56", rotated_at: "2026-01-01T00:00:00Z", updated_by: "github:4242" }) }
      : { status: 200, body: JSON.stringify({ secrets: [] }) },
  );
  const client = new TenantApiClient("http://receiver", impl);
  const listed = await client.listTenantSecrets("acme");
  assert.equal(listed.secrets.length, 0);
  const stamp = await client.putTenantSecret("acme", "openrouter", "sk-or-v1");
  assert.equal(stamp.fingerprint, "sha256:abcd1234ef56");
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[1].body, JSON.stringify({ value: "sk-or-v1" }));
  assert.equal(calls[1].url, "http://receiver/api/tenants/acme/secrets/openrouter");
});

test("member mutations use the right verbs", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: "{}" }));
  const client = new TenantApiClient("http://receiver", impl);
  await client.setTenantMemberRole("acme", 777, "admin");
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/members/777");
  assert.equal(calls[0].body, JSON.stringify({ role: "admin" }));
  await client.removeTenantMember("acme", 777);
  assert.equal(calls[1].method, "DELETE");
  await client.inviteTenantMember("acme", "bob");
  assert.equal(calls[2].method, "POST");
  assert.equal(calls[2].body, JSON.stringify({ login: "bob" }));
});

test("422 from the config PATCH surfaces as BoopApiError.param", async () => {
  const { impl } = fakeFetch(() => ({
    status: 422,
    body: JSON.stringify({ field: "persona", message: "name is required" }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  await assert.rejects(
    () => client.patchTenantConfigField("acme", "persona", {}),
    (err: unknown) => err instanceof BoopApiError && err.status === 422 && err.param?.field === "persona",
  );
});

test("listTenantTickets lists with optional query params and encodes tenant id", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ tickets: [], next_cursor: "cur-2" }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const all = await client.listTenantTickets("acme");
  assert.equal(all.tickets.length, 0);
  assert.equal(all.next_cursor, "cur-2");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/tickets");

  await client.listTenantTickets("acme corp", {
    adopted: false,
    state: "not_run",
    source: "github_issue",
    goal_id: "goal-1",
    cursor: "cur-1",
    limit: 25,
  });
  assert.equal(calls[1].method, "GET");
  const parsed = new URL(calls[1].url);
  assert.equal(parsed.pathname, "/api/tenants/acme%20corp/tickets");
  assert.equal(parsed.searchParams.get("adopted"), "false");
  assert.equal(parsed.searchParams.get("state"), "not_run");
  assert.equal(parsed.searchParams.get("source"), "github_issue");
  assert.equal(parsed.searchParams.get("goal_id"), "goal-1");
  assert.equal(parsed.searchParams.get("cursor"), "cur-1");
  assert.equal(parsed.searchParams.get("limit"), "25");
});

test("getTenantTicket fetches one ticket and encodes both ids", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({
      ticket: {
        id: "tkt/1",
        source: "github_issue",
        external_id: "acme/boop#482",
        state: "not_run",
        title: "Billing invoices are wrong",
        body: "Fix totals",
        body_digest: "deadbeef",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      adoptions: [],
    }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const detail = await client.getTenantTicket("acme", "tkt/1");
  assert.equal(detail.ticket.id, "tkt/1");
  assert.equal(detail.adoptions.length, 0);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/tickets/tkt%2F1");
});

test("adoptTenantTicket posts goal_id and optional theme_id", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({
      ticket: {
        id: "tkt-1",
        source: "github_issue",
        external_id: "acme/boop#482",
        state: "not_run",
        title: "Billing invoices are wrong",
        body: "Fix totals",
        body_digest: "deadbeef",
        goal_id: "goal-42",
        theme_id: "theme-billing",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:05:00Z",
      },
      adoption: {
        id: "adp-1",
        ticket_id: "tkt-1",
        goal_id: "goal-42",
        theme_id: "theme-billing",
        adopted_by: "user:4242",
        adopted_at: "2026-12-01T00:05:00Z",
      },
    }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const res = await client.adoptTenantTicket("acme", "tkt-1", {
    goal_id: "goal-42",
    theme_id: "theme-billing",
  });
  assert.equal(res.ticket.goal_id, "goal-42");
  assert.equal(res.adoption.adopted_by, "user:4242");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/tickets/tkt-1/adopt");
  assert.equal(
    calls[0].body,
    JSON.stringify({ goal_id: "goal-42", theme_id: "theme-billing" }),
  );
});

test("initiatives CRUD hits the right routes and encodes ids", async () => {
  const { impl, calls } = fakeFetch((r) => {
    if (r.method === "GET" && r.url.endsWith("/initiatives")) {
      return { status: 200, body: JSON.stringify({ initiatives: [] }) };
    }
    return {
      status: r.method === "POST" ? 201 : 200,
      body: JSON.stringify({
        id: "init-1",
        title: "Platform",
        description: "Core work",
        created_at: "2026-12-23T00:00:00Z",
        updated_at: "2026-12-23T00:00:00Z",
      }),
    };
  });
  const client = new TenantApiClient("http://receiver", impl);
  const listed = await client.listTenantInitiatives("acme corp");
  assert.equal(listed.initiatives.length, 0);
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme%20corp/initiatives");

  const created = await client.createTenantInitiative("acme", {
    title: "Platform",
    description: "Core work",
  });
  assert.equal(created.id, "init-1");
  assert.equal(calls[1].method, "POST");

  const fetched = await client.getTenantInitiative("acme", "init/1");
  assert.equal(fetched.id, "init-1");
  assert.equal(calls[2].url, "http://receiver/api/tenants/acme/initiatives/init%2F1");

  const updated = await client.updateTenantInitiative("acme", "init-1", {
    title: "Platform v2",
    parent_id: "",
  });
  assert.equal(updated.id, "init-1");
  assert.equal(calls[3].method, "PATCH");
  assert.equal(calls[3].body, JSON.stringify({ title: "Platform v2", parent_id: "" }));
});

test("goals CRUD hits the right routes and sends criteria payloads", async () => {
  const { impl, calls } = fakeFetch((r) => {
    if (r.method === "GET" && r.url.endsWith("/goals")) {
      return { status: 200, body: JSON.stringify({ goals: [] }) };
    }
    return {
      status: r.method === "POST" ? 201 : 200,
      body: JSON.stringify({
        id: "goal-1",
        title: "Support SSO",
        why: "Enterprise sign-in",
        state: "draft",
        criteria: [],
        created_at: "2026-12-23T00:00:00Z",
        updated_at: "2026-12-23T00:00:00Z",
      }),
    };
  });
  const client = new TenantApiClient("http://receiver", impl);
  const listed = await client.listTenantGoals("acme");
  assert.equal(listed.goals.length, 0);

  const created = await client.createTenantGoal("acme", {
    title: "Support SSO",
    why: "Enterprise sign-in",
    criteria: [
      {
        dimension: "ticket-completion",
        question: "Does it deliver what the ticket asked for?",
        threshold: 0.8,
      },
    ],
  });
  assert.equal(created.id, "goal-1");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, "http://receiver/api/tenants/acme/goals");

  const got = await client.getTenantGoal("acme", "goal/1");
  assert.equal(got.id, "goal-1");
  assert.equal(calls[2].url, "http://receiver/api/tenants/acme/goals/goal%2F1");

  const patched = await client.updateTenantGoal("acme", "goal-1", {
    state: "active",
    criteria: [],
  });
  assert.equal(patched.id, "goal-1");
  assert.equal(calls[3].method, "PATCH");
  assert.equal(calls[3].body, JSON.stringify({ state: "active", criteria: [] }));
});

test("getTenantGoalPlan fetches /api/tenants/{id}/goals/{goalId}/plan and handles null or populated plans", async () => {
  const { impl, calls } = fakeFetch((r) => {
    if (r.url.includes("goal-empty")) {
      return { status: 200, body: JSON.stringify({ plan: null }) };
    }
    return {
      status: 200,
      body: JSON.stringify({
        plan: {
          id: "plan-1",
          goal_id: "goal/1",
          run_id: "boop-planning-acme-boop-1111111111",
          status: "ready",
          input_ticket_digest: "deadbeef",
          input_repo_ref: "main",
          input_repo_sha: "01234567",
          theme_groups: [],
          items: [],
          proposed_themes: [],
          created_at: "2026-12-23T00:00:00Z",
          updated_at: "2026-12-23T00:00:00Z",
        },
      }),
    };
  });
  const client = new TenantApiClient("http://receiver", impl);
  const empty = await client.getTenantGoalPlan("acme", "goal-empty");
  assert.equal(empty.plan, null);
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/goals/goal-empty/plan");

  const populated = await client.getTenantGoalPlan("acme corp", "goal/1");
  assert.equal(populated.plan?.id, "plan-1");
  assert.equal(calls[1].url, "http://receiver/api/tenants/acme%20corp/goals/goal%2F1/plan");
});

test("acceptance result and merge record fetchers hit the tenant routes (BOOP-556)", async () => {
  const result = {
    run_id: "run-1",
    attempt: 1,
    dimension: "code-correctness",
    question: "Is the change safe?",
    threshold: 0.8,
    answer: "Two findings block the change.",
    confidence: 0.62,
    met: false,
    evidence: ["Two findings block the change.", "Nil pointer dereference"],
    source: "jev",
    recorded_at: "2026-12-29T00:00:00Z",
  };
  const merge = {
    id: "merge-1",
    tenant_id: "acme",
    plan_id: "plan-1",
    plan_item_id: "item-1",
    foreman_run_id: "foreman-1",
    goal_id: "goal-1",
    owner: "acme",
    repo: "widget",
    pr_number: 42,
    head_sha: "abc1234",
    outcome: "merge_refused_by_branch_protection",
    created_at: "2026-12-29T00:00:00Z",
  };
  const { impl, calls } = fakeFetch((call) => ({
    status: 200,
    body: JSON.stringify(
      call.url.includes("merge-records") ? { records: [merge] } : { results: [result] },
    ),
  }));
  const client = new TenantApiClient("http://receiver", impl);

  const goal = await client.getTenantGoalAcceptanceResults("acme", "goal-1");
  assert.equal(goal.results[0]?.met, false);
  assert.equal(calls[0].url, "http://receiver/api/tenants/acme/goals/goal-1/acceptance-results");

  const run = await client.getTenantRunAcceptanceResults("acme", "run-1");
  assert.equal(run.results[0]?.confidence, 0.62);
  assert.equal(calls[1].url, "http://receiver/api/tenants/acme/runs/run-1/acceptance-results");

  const pr = await client.getTenantPRAcceptanceResults("acme", "acme", "widget", 42);
  assert.equal(pr.results[0]?.evidence.length, 2);
  assert.equal(calls[2].url, "http://receiver/api/tenants/acme/prs/acme/widget/42/acceptance-results");

  const merges = await client.listTenantPRMergeRecords("acme", "acme", "widget", 42);
  assert.equal(merges.records[0]?.outcome, "merge_refused_by_branch_protection");
  assert.equal(calls[3].url, "http://receiver/api/tenants/acme/prs/acme/widget/42/merge-records");
});

test("listTenantThemeKnowledge hits the theme knowledge route and encodes both segments", async () => {
  const entry = {
    id: "entry-1",
    tenant_id: "acme",
    theme_id: "auth/1",
    run_id: "run-1",
    ticket_id: "ticket-1",
    pr_ref: "qubitquilt/boop#42",
    body: "Token refresh retries on 401.",
    impact: "Cut refresh failures.",
    confidence: 0.85,
    learned_at: "2026-12-24T09:00:00Z",
  };
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ entries: [entry] }),
  }));
  const client = new TenantApiClient("http://receiver", impl);
  const got = await client.listTenantThemeKnowledge("acme corp", "auth/1");
  assert.equal(calls[0].method, "GET");
  assert.equal(
    calls[0].url,
    "http://receiver/api/tenants/acme%20corp/themes/auth%2F1/knowledge",
  );
  assert.equal(got.entries.length, 1);
  assert.equal(got.entries[0].run_id, "run-1");
  assert.equal(got.entries[0].ticket_id, "ticket-1");
});

// Keep the generated-schema reference honest: the shared
// types compile against the wire shapes the screens read.
type _Repo = components["schemas"]["TenantRepo"];
type _Kpi = components["schemas"]["TenantKpi"];
type _Ticket = components["schemas"]["Ticket"];
type _TicketAdoption = components["schemas"]["TicketAdoption"];
type _Initiative = components["schemas"]["Initiative"];
type _Goal = components["schemas"]["Goal"];
type _Plan = components["schemas"]["Plan"];
type _AcceptanceResult = components["schemas"]["AcceptanceResult"];
type _MergeRecord = components["schemas"]["MergeRecord"];
