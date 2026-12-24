import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  adminRetrospectivesFixture,
  adminRunsQuery,
} from "../e2e/mock/fixtures/admin.mjs";
import {
  tenantAuditFixture,
  tenantPrsFixture,
  tenantReportFixture,
  tenantTicketsFixture,
} from "../e2e/mock/fixtures/tenant.mjs";
import { ROUTES } from "../e2e/mock/routes.mjs";
import { createMockServer, parseMockPort } from "../e2e/mock/server.mjs";

/**
 * Pins the mock receiver's split into route table / fixtures /
 * handlers.
 *
 * These run before CodeceptJS and bind an ephemeral port, so a broken
 * import, a dropped route, or a handler that stops answering is a
 * one-second failure instead of a browser suite timing out on the
 * first navigation.
 */

let server;
let base;

before(async () => {
  server = createMockServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test("every surface's read routes stay addressable", () => {
  const required = [
    "/api/me/tenants",
    "/api/tenants/acme/config",
    "/api/tenants/other-workspace",
    "/api/tenants/acme/runs/run-99",
    "/api/tenants/acme/profiles",
    "/api/tenants/other-workspace/profiles",
    "/api/tenants/acme/prs/qubitquilt/boop/357",
    "/api/tenants/acme/tickets",
    "/api/tenants/other-workspace/tickets",
    "/api/tenants/acme/initiatives",
    "/api/tenants/other-workspace/initiatives",
    "/api/tenants/acme/goals",
    "/api/tenants/other-workspace/goals",
    "/api/tenants/acme/themes",
    "/api/admin/tenants/acme",
    "/api/admin/profiles",
    "/api/admin/metrics",
    "/api/admin/metrics/by-tenant",
    "/api/admin/retrospectives",
    "/api/admin/runs/run-staged-1",
    "/api/admin/settings/secret-rotation",
  ];
  for (const path of required) {
    assert.ok(ROUTES.has(path), `missing route ${path}`);
  }
});

test("function-valued fixtures narrow on the query the pages send", () => {
  assert.deepEqual(
    adminRunsQuery(new URLSearchParams("status=failed")).runs.map((r) => r.id),
    ["run-legacy-1"],
  );
  assert.deepEqual(
    adminRunsQuery(new URLSearchParams("tenant=acme")).runs.map((r) => r.id),
    ["run-staged-1"],
  );
  assert.deepEqual(
    adminRetrospectivesFixture(new URLSearchParams("stratum=baseline")).retrospectives.map(
      (r) => r.id,
    ),
    ["retro-run-1"],
  );
  assert.deepEqual(
    tenantAuditFixture(new URLSearchParams("action=secret.update")).events.map(
      (e) => e.ID,
    ),
    [2],
  );
  assert.equal(
    tenantPrsFixture(new URLSearchParams("status=reviewed")).prs.length,
    1,
  );
  assert.equal(
    tenantPrsFixture(new URLSearchParams("status=failed")).prs.length,
    0,
  );
  assert.equal(
    tenantPrsFixture(new URLSearchParams("repo=qubitquilt/boop")).prs.length,
    1,
  );
  assert.deepEqual(
    tenantTicketsFixture(new URLSearchParams("adopted=false")).tickets.map(
      (t) => t.id,
    ),
    ["tkt-482", "tkt-auth-1"],
  );
  assert.deepEqual(
    tenantTicketsFixture(new URLSearchParams("state=not_run")).tickets.map(
      (t) => t.id,
    ),
    ["tkt-482"],
  );
  assert.deepEqual(
    tenantTicketsFixture(new URLSearchParams("source=linear_issue")).tickets.map(
      (t) => t.id,
    ),
    ["tkt-lin-19"],
  );
  const page1 = tenantTicketsFixture(new URLSearchParams("limit=2"));
  assert.deepEqual(
    page1.tickets.map((t) => t.id),
    ["tkt-482", "tkt-lin-19"],
  );
  assert.equal(page1.next_cursor, "tkt-lin-19");
  const page2 = tenantTicketsFixture(
    new URLSearchParams(`limit=2&cursor=${page1.next_cursor}`),
  );
  assert.deepEqual(
    page2.tickets.map((t) => t.id),
    ["tkt-auth-1"],
  );
  assert.equal(page2.next_cursor, undefined);
  assert.deepEqual(
    tenantTicketsFixture(new URLSearchParams("limit=2&cursor=unknown")).tickets,
    [],
  );
  assert.deepEqual(
    tenantTicketsFixture(new URLSearchParams(""), "other-workspace").tickets,
    [],
  );
  assert.throws(() => tenantReportFixture("by-nope"), /unknown report dimension/);
});

test("the server serves reads with the CORS header the browser needs", async () => {
  const res = await fetch(`${base}/api/admin/runs?status=failed`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const body = await res.json();
  assert.deepEqual(body.runs.map((r) => r.id), ["run-legacy-1"]);
});

test("an unknown read is a 404 and an unknown write is a 501", async () => {
  assert.equal((await fetch(`${base}/api/no-such-route`)).status, 404);
  assert.equal(
    (await fetch(`${base}/api/no-such-route`, { method: "POST" })).status,
    501,
  );
});

test("the queue failure switch fails the named GET but never a write", async () => {
  const headers = { cookie: "boop_mock_queue_fail=queued" };
  const failed = await fetch(`${base}/api/admin/runs?status=queued`, { headers });
  assert.equal(failed.status, 500);
  // The read-path write refusal still owns POSTs, even with the switch on.
  const written = await fetch(`${base}/api/admin/runs?status=queued`, {
    method: "POST",
    headers,
  });
  assert.equal(written.status, 501);
});

test("a config PATCH echoes the merged document", async () => {
  const res = await fetch(`${base}/api/tenants/acme/config/budget`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ monthly_usd_cap: 55 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.budget.monthly_usd_cap, 55);
  // The other fields survive the merge.
  assert.equal(body.runner_image.digest, "sha256:abc123def4567890");
});

test("the config failure switch still fails the load", async () => {
  const res = await fetch(`${base}/api/tenants/acme/config`, {
    headers: { "x-boop-fail-config": "1" },
  });
  assert.equal(res.status, 500);
});

test("the admin raw reads serve log and artifact bytes on the same origin", async () => {
  const logs = await fetch(`${base}/api/admin/runs/run-staged-1/logs/raw`);
  assert.equal(logs.status, 200);
  assert.match(await logs.text(), /minted installation token/);
  assert.equal(logs.headers.get("access-control-allow-origin"), "*");

  const diff = await fetch(`${base}/api/admin/runs/run-staged-1/artifacts/1/raw`);
  assert.equal(diff.status, 200);
  assert.match(await diff.text(), /^--- a\/src\/x\.ts/);

  const response = await fetch(`${base}/api/admin/runs/run-staged-1/artifacts/2/raw`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { verdict: "approve", findings: 0 });

  const missing = await fetch(`${base}/api/admin/runs/run-staged-1/artifacts/3/raw`);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /artifact not found/);

  const noLogs = await fetch(`${base}/api/admin/runs/run-unknown/logs/raw`);
  assert.equal(noLogs.status, 404);
});

test("tenant raw artifact routes are unavailable", async () => {
  for (const path of ["artifacts", "artifacts/11/download", "artifacts/response/download", "artifacts/unknown/raw"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(`${base}/api/tenants/acme/runs/run-99/${path}`, { method });
      assert.equal(response.status, 404);
    }
  }
});

test("the mock port parser fails closed", () => {
  assert.equal(parseMockPort(undefined), 8080);
  assert.equal(parseMockPort("8080"), 8080);
  for (const bad of ["", "0", "99999", "abc", " 8080 "]) {
    assert.throws(() => parseMockPort(bad), /MOCK_RECEIVER_PORT/);
  }
  assert.throws(() => parseMockPort(0, "mock receiver port"), /mock receiver port/);
  assert.throws(() => parseMockPort(99999, "mock receiver port"), /mock receiver port/);
});

test("the entrypoint exits 1 on an invalid MOCK_RECEIVER_PORT", () => {
  const entry = fileURLToPath(new URL("../e2e/mock-receiver.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [entry], {
    env: { ...process.env, MOCK_RECEIVER_PORT: "abc" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /MOCK_RECEIVER_PORT must be numeric/);
});

test("a write to a read path is refused, not served as a 200", async () => {
  const res = await fetch(`${base}/api/tenants/acme/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 501);
});

test("the identity switch answers member and receiver-outage states", async () => {
  const member = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_role=member" },
  });
  assert.equal(member.status, 200);
  assert.equal((await member.json()).tenants[0].role, "member");

  const multiWorkspace = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_multi=1" },
  });
  assert.equal(multiWorkspace.status, 200);
  assert.deepEqual(
    (await multiWorkspace.json()).tenants.map((tenant) => tenant.id),
    ["acme", "other-workspace"],
  );

  const down = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_receiver=down" },
  });
  assert.equal(down.status, 500);

  const unauthorized = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_receiver=unauthorized" },
  });
  assert.equal(unauthorized.status, 401);
});

test("the membership list switch answers each shape and rejects a typo", async () => {
  const stale = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_list=empty-without-slug" },
  });
  assert.equal(stale.status, 200);
  assert.deepEqual((await stale.json()).tenants, []);

  const malformed = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_list=missing-key" },
  });
  assert.equal(malformed.status, 200);
  assert.equal("tenants" in (await malformed.json()), false);

  const typo = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_list=empty-without-slg" },
  });
  assert.equal(typo.status, 500);
  assert.match((await typo.json()).error, /empty-without-slg/);
});

test("a receiver checkout outranks a membership list switch", async () => {
  const down = await fetch(`${base}/api/me/tenants`, {
    headers: { cookie: "boop_test_list=missing-key; boop_test_receiver=down" },
  });
  assert.equal(down.status, 500);
  assert.match((await down.json()).error, /injected outage/);

  const unauthorized = await fetch(`${base}/api/me/tenants`, {
    headers: {
      cookie: "boop_test_list=missing-key; boop_test_receiver=unauthorized",
    },
  });
  assert.equal(unauthorized.status, 401);
});

test("the settings and settings-adjacent writes acknowledge their contracts", async () => {
  const flag = await fetch(`${base}/api/admin/settings/flags/acme/code_graph`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false, rollout_pct: 25 }),
  });
  assert.equal(flag.status, 200);

  const flagDelete = await fetch(`${base}/api/admin/settings/flags/acme/code_graph`, {
    method: "DELETE",
  });
  assert.equal(flagDelete.status, 204);

  const secret = await fetch(`${base}/api/tenants/acme/secrets/openrouter`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: "sk-or-v1-test" }),
  });
  assert.equal((await secret.json()).fingerprint, "new1234567890");

  const resync = await fetch(
    `${base}/api/tenants/acme/repos/qubitquilt/boop/resync`,
    { method: "POST" },
  );
  assert.equal((await resync.json()).onboarding_state, "ready");

  const repoDelete = await fetch(`${base}/api/tenants/acme/repos/qubitquilt/boop`, {
    method: "DELETE",
  });
  assert.equal(repoDelete.status, 204);

  const role = await fetch(`${base}/api/tenants/acme/members/5151`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "admin" }),
  });
  assert.equal((await role.json()).role, "admin");

  const memberDelete = await fetch(`${base}/api/tenants/acme/members/5151`, {
    method: "DELETE",
  });
  assert.equal(memberDelete.status, 204);
});

test("the removal failure switch carries the status it is given", async () => {
  const paths = [
    "/api/tenants/acme/repos/qubitquilt/boop",
    "/api/tenants/acme/members/5151",
  ];
  for (const path of paths) {
    // 500 is the generic failure branch; 409 is the last-admin refusal,
    // which the members page answers with its own explanation. 400 and
    // 599 pin the inclusive edges of the accepted range.
    for (const status of [400, 409, 500, 599]) {
      const failed = await fetch(`${base}${path}`, {
        method: "DELETE",
        headers: { "x-boop-fail-delete": String(status) },
      });
      assert.equal(failed.status, status, `${path} ignored the ${status} switch`);
    }

    // The same path still acknowledges without the header, so the switch
    // cannot mask a broken handler.
    const ok = await fetch(`${base}${path}`, { method: "DELETE" });
    assert.equal(ok.status, 204, `${path} stopped acknowledging`);

    // A value that is not a 4xx/5xx must not fail the write, so a typo in
    // a spec cannot pass as an injected failure. The parser accepts a
    // three-digit decimal only, so `Number`'s exponential and hexadecimal
    // forms cannot smuggle one through either. 399 and 600 are the
    // three-digit decimals just outside the accepted range, so they pin
    // the bound rather than the format.
    for (const junk of ["banana", "5e2", "0x1f4", "399", "600"]) {
      const ignored = await fetch(`${base}${path}`, {
        method: "DELETE",
        headers: { "x-boop-fail-delete": junk },
      });
      assert.equal(
        ignored.status,
        204,
        `${path} failed on the invalid switch value ${junk}`,
      );
    }
  }
});

test("a rejected write keeps its field-level error", async () => {
  const res = await fetch(`${base}/api/admin/settings/admins`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ display_name: "no email" }),
  });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    field: "email",
    message: "email is required",
  });
});

test("a write to a handler-served read path is refused and does not flip state", async () => {
  const post = await fetch(`${base}/api/admin/runs/run-live-1/logs/stream`, {
    method: "POST",
  });
  assert.equal(post.status, 501);
  const live = await fetch(`${base}/api/admin/runs/run-live-1`);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).status, "running");
});

test("every handler-served read path refuses a write", async () => {
  const paths = [
    ["/api/me/tenants", { cookie: "boop_test_role=member" }],
    ["/api/admin/runs/run-staged-1/logs/raw", {}],
    ["/api/admin/runs/run-staged-1/artifacts/1/raw", {}],
    ["/api/admin/runs/run-live-1", {}],
    ["/api/admin/runs/run-live-1/logs/stream", {}],
    ["/api/admin/system/health", {}],
    ["/api/admin/runs/run-fallback-1/logs/stream", {}],
    ["/api/admin/runs/run-fallback-1", {}],
    ["/api/tenants/acme/config", { "x-boop-fail-config": "1" }],
    ["/api/tenants/acme/runs/run-99/summary", {}],
    ["/api/signup/status", {}],
  ];
  for (const [path, headers] of paths) {
    const res = await fetch(`${base}${path}`, { method: "POST", headers });
    assert.equal(res.status, 501, `${path} served a POST`);
  }
});

test("the live run flips to terminal only after its stream is served", async () => {
  const before = await (await fetch(`${base}/api/admin/runs/run-live-1`)).json();
  assert.equal(before.status, "running");

  const stream = await fetch(`${base}/api/admin/runs/run-live-1/logs/stream`);
  assert.equal(stream.status, 200);
  assert.match(await stream.text(), /event: end/);

  const after = await (await fetch(`${base}/api/admin/runs/run-live-1`)).json();
  assert.equal(after.status, "succeeded");
});

test("the non-POST rerun still answers 405 without CORS", async () => {
  const res = await fetch(`${base}/api/admin/runs/run-staged-1/rerun`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("the request log records reads and the reset clears it", async () => {
  await fetch(`${base}/mock/requests/reset`, { method: "POST" });
  await fetch(`${base}/api/tenants/acme/runs/run-99`);
  await fetch(`${base}/api/tenants/acme/runs/run-99/findings`);

  const logged = await (await fetch(`${base}/mock/requests`)).json();
  // The log's own endpoints never enter the log, so the reset POST is
  // absent and the two reads are the only entries.
  assert.deepEqual(logged.requests, [
    { method: "GET", path: "/api/tenants/acme/runs/run-99" },
    { method: "GET", path: "/api/tenants/acme/runs/run-99/findings" },
  ]);

  // A GET on the reset path is a usage error, not a silent clear.
  const wrongMethod = await fetch(`${base}/mock/requests/reset`);
  assert.equal(wrongMethod.status, 405);

  await fetch(`${base}/mock/requests/reset`, { method: "POST" });
  const cleared = await (await fetch(`${base}/mock/requests`)).json();
  assert.deepEqual(cleared.requests, []);
});

test("ticket detail and adopt handlers enforce method, lookup, and validation", async () => {
  const listPage1 = await (await fetch(`${base}/api/tenants/acme/tickets?limit=2`)).json();
  assert.deepEqual(
    listPage1.tickets.map((t) => t.id),
    ["tkt-482", "tkt-lin-19"],
  );
  assert.equal(listPage1.next_cursor, "tkt-lin-19");
  const listPage2 = await (
    await fetch(`${base}/api/tenants/acme/tickets?limit=2&cursor=${listPage1.next_cursor}`)
  ).json();
  assert.deepEqual(
    listPage2.tickets.map((t) => t.id),
    ["tkt-auth-1"],
  );
  assert.equal(listPage2.next_cursor, undefined);
  assert.deepEqual(
    (await (await fetch(`${base}/api/tenants/other-workspace/tickets`)).json()).tickets,
    [],
  );

  const detail = await fetch(`${base}/api/tenants/acme/tickets/tkt-482`);
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.ticket.state, "not_run");
  assert.deepEqual(detailBody.adoptions, []);

  assert.equal(
    (await fetch(`${base}/api/tenants/acme/tickets/missing`)).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/api/tenants/other-workspace/tickets/tkt-482`)).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${base}/api/tenants/other-workspace/tickets/tkt-482/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal_id: "goal-billing" }),
      })
    ).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/api/tenants/acme/tickets/tkt-482`, { method: "POST" })).status,
    501,
  );

  const badAdopt = await fetch(`${base}/api/tenants/acme/tickets/tkt-482/adopt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal_id: "   " }),
  });
  assert.equal(badAdopt.status, 400);
  assert.deepEqual(await badAdopt.json(), {
    field: "goal_id",
    message: "is required",
  });

  const adopted = await fetch(`${base}/api/tenants/acme/tickets/tkt-482/adopt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal_id: "goal-billing", theme_id: "theme-billing" }),
  });
  assert.equal(adopted.status, 200);
  const adoptedBody = await adopted.json();
  assert.equal(adoptedBody.ticket.goal_id, "goal-billing");
  assert.equal(adoptedBody.ticket.theme_id, "theme-billing");
  assert.equal(adoptedBody.adoption.adopted_by, "user:4242");
});

test("runner profile endpoints and run facets match the BOOP-548 contract", async () => {
  for (const path of [
    "/api/admin/profiles",
    "/api/tenants/acme/profiles",
    "/api/tenants/other-workspace/profiles",
  ]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200, `${path} did not return 200`);
    const body = await res.json();
    assert.deepEqual(
      body.profiles.map((p) => p.name),
      ["review", "review-autofix", "triage", "planning"],
    );
    assert.equal(body.profiles[0].token_permissions.contents, "read");
    assert.equal(body.profiles[1].token_permissions.contents, "write");
    assert.equal(body.profiles[2].token_permissions.contents, "read");
    assert.equal(body.profiles[2].token_permissions.issues, "write");
    assert.equal(body.profiles[2].job_deadline_seconds, 600);
    assert.equal(body.profiles[2].resource_class, "light");
    assert.equal(body.profiles[3].token_permissions.contents, "read");
    assert.equal(body.profiles[3].token_permissions.metadata, "read");
    assert.equal(body.profiles[3].token_permissions.issues, "read");
    assert.equal(body.profiles[3].job_deadline_seconds, 900);
    assert.equal(body.profiles[3].resource_class, "light");
    assert.ok(Array.isArray(body.profiles[0].enabled_tools));
  }

  const adminRuns = await (await fetch(`${base}/api/admin/runs`)).json();
  assert.equal(adminRuns.runs[0].facet, "review");
  assert.equal(adminRuns.runs[1].facet, "review-autofix");

  const tenantRun = await (await fetch(`${base}/api/tenants/acme/runs/run-99`)).json();
  assert.equal(tenantRun.facet, "review");
});

test("goals and initiatives routes enforce nesting, threshold bounds, and tenant isolation", async () => {
  const initiatives = await (await fetch(`${base}/api/tenants/acme/initiatives`)).json();
  assert.deepEqual(
    initiatives.initiatives.map((i) => i.id),
    ["init-platform", "init-auth"],
  );
  assert.deepEqual(
    (await (await fetch(`${base}/api/tenants/other-workspace/initiatives`)).json()).initiatives,
    [],
  );

  // 3rd-level nesting rejected with 400 {field: "parent_id"}.
  const grandchild = await fetch(`${base}/api/tenants/acme/initiatives`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Too deep", parent_id: "init-auth" }),
  });
  assert.equal(grandchild.status, 400);
  const grandchildBody = await grandchild.json();
  assert.equal(grandchildBody.field, "parent_id");

  // Top-level parent accepted with 201.
  const child = await fetch(`${base}/api/tenants/acme/initiatives`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Billing", parent_id: "init-platform" }),
  });
  assert.equal(child.status, 201);

  // Cross-tenant detail returns 404.
  assert.equal(
    (await fetch(`${base}/api/tenants/other-workspace/initiatives/init-platform`)).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/api/tenants/other-workspace/goals/goal-sso`)).status,
    404,
  );

  // Goals list & detail.
  const goals = await (await fetch(`${base}/api/tenants/acme/goals`)).json();
  assert.deepEqual(
    goals.goals.map((g) => g.id),
    ["goal-sso", "goal-explore"],
  );
  const goalDetail = await (await fetch(`${base}/api/tenants/acme/goals/goal-sso`)).json();
  assert.equal(goalDetail.criteria.length, 2);

  // Out-of-bounds threshold rejected with 400.
  const badThreshold = await fetch(`${base}/api/tenants/acme/goals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Bad bar",
      criteria: [{ dimension: "code-correctness", question: "Safe?", threshold: 0.99 }],
    }),
  });
  assert.equal(badThreshold.status, 400);
  assert.equal((await badThreshold.json()).field, "criteria");

  // Zero criteria goal accepted with 201, and PATCH updates state.
  const zeroGoal = await fetch(`${base}/api/tenants/acme/goals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Zero criteria", criteria: [] }),
  });
  assert.equal(zeroGoal.status, 201);
  assert.deepEqual((await zeroGoal.json()).criteria, []);

  const patched = await fetch(`${base}/api/tenants/acme/goals/goal-sso`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: "met", criteria: [] }),
  });
  assert.equal(patched.status, 200);
  const patchedBody = await patched.json();
  assert.equal(patchedBody.state, "met");
  assert.deepEqual(patchedBody.criteria, []);

  // BOOP-572 / BOOP-554: durable goal plan endpoint returns plan, null, or 404 across tenants.
  const ssoPlanRes = await fetch(`${base}/api/tenants/acme/goals/goal-sso/plan`);
  assert.equal(ssoPlanRes.status, 200);
  const ssoPlanBody = await ssoPlanRes.json();
  assert.equal(ssoPlanBody.plan.id, "plan-sso-1");
  assert.equal(ssoPlanBody.plan.status, "in_flight");
  assert.equal(ssoPlanBody.plan.theme_groups.length, 1);
  assert.equal(ssoPlanBody.plan.theme_groups[0].theme_id, "theme-auth");
  assert.equal(ssoPlanBody.plan.theme_groups[0].items[0].state, "in_flight");
  assert.equal(ssoPlanBody.plan.theme_groups[0].items[0].pr_number, 357);
  assert.equal(
    ssoPlanBody.plan.theme_groups[0].items[0].pr_url,
    "https://github.com/qubitquilt/boop/pull/357",
  );

  const unplannedRes = await fetch(`${base}/api/tenants/acme/goals/goal-explore/plan`);
  assert.equal(unplannedRes.status, 200);
  assert.deepEqual(await unplannedRes.json(), { plan: null });

  assert.equal(
    (await fetch(`${base}/api/tenants/other-workspace/goals/goal-sso/plan`)).status,
    404,
  );
});
