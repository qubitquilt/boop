/**
 * BOOP-33: the typed fetcher's unit tests. A fake fetch
 * mimics the receiver so the tests run without a network
 * round-trip: happy-path body decode, the 401/403/422
 * error surfaces, and the {field, message} param shape
 * the receiver's bad-param + validation bodies use.
 */

import { test } from "bun:test";
import assert from "node:assert/strict";

import { BoopApiClient, BoopApiError, type Me } from "./client.ts";
import { listAdminProfiles } from "./admin.ts";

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

test("me decodes the claims body", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ sub: "4242", exp: 1, iat: 0, jti: "x", tenants: [{ id: "acme", role: "member" }], platform_admin: true }),
  }));
  const client = new BoopApiClient("http://receiver", impl);
  const me: Me = await client.me();
  assert.equal(me.sub, "4242");
  assert.equal(me.platform_admin, true);
  assert.equal(calls[0].url, "http://receiver/api/me");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers["Accept"], "application/json");
});

test("meTenants narrows the live-membership shape (BOOP-78 source)", async () => {
  const { impl } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ tenants: [{ id: "acme", role: "admin" }, { id: "other", role: "member" }] }),
  }));
  const client = new BoopApiClient("http://receiver", impl);
  const got = await client.meTenants();
  assert.equal(got.tenants.length, 2);
  assert.equal(got.tenants[0].id, "acme");
});

test("path values are URL-encoded", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: "{}" }));
  const client = new BoopApiClient("http://receiver", impl);
  await client.tenantSummary("ac me");
  assert.equal(calls[0].url, "http://receiver/api/tenants/ac%20me");
});

test("422 surfaces the field+reason param shape", async () => {
  const { impl } = fakeFetch(() => ({
    status: 422,
    body: JSON.stringify({ field: "persona", message: "missing required key" }),
  }));
  const client = new BoopApiClient("http://receiver", impl);
  try {
    await client.patchAdminConfigField("acme", "persona", {}, "why");
    assert.fail("expected 422");
  } catch (err) {
    assert.ok(err instanceof BoopApiError);
    const e = err as BoopApiError;
    assert.equal(e.status, 422);
    assert.equal(e.param?.field, "persona");
    assert.equal(e.param?.message, "missing required key");
  }
});

test("400 with a plain-text body still throws with status", async () => {
  const { impl } = fakeFetch(() => ({ status: 400, body: "Accept: application/json required" }));
  const client = new BoopApiClient("http://receiver", impl);
  try {
    await client.adminAudit();
    assert.fail("expected 400");
  } catch (err) {
    assert.ok(err instanceof BoopApiError);
    const e = err as BoopApiError;
    assert.equal(e.status, 400);
    assert.equal(e.param, undefined);
  }
});

test("admin override PATCH posts the {doc, override_reason} envelope", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: JSON.stringify({ tenant_id: "acme" }),
  }));
  const client = new BoopApiClient("http://receiver", impl);
  await client.patchAdminConfigField("acme", "persona", { voice: "x" }, "TICKET-1");
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].url, "http://receiver/api/admin/tenants/acme/config/persona");
  const sent = JSON.parse(calls[0].body || "{}");
  assert.deepEqual(sent, { doc: { voice: "x" }, override_reason: "TICKET-1" });
});

test("listAdminProfiles hits /api/admin/profiles and decodes profiles", async () => {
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
      ],
    }),
  }));
  const client = new BoopApiClient("http://receiver", impl);
  const res = await listAdminProfiles(client);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "http://receiver/api/admin/profiles");
  assert.equal(res.profiles.length, 1);
  assert.equal(res.profiles[0].name, "review");
  assert.equal(res.profiles[0].engine, "opencode");
});
