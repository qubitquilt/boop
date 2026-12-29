import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, BoopCliClient, buildQuery } from "./client.ts";
import type { SessionData } from "./session.ts";

test("buildQuery omits undefined and empty values, preserves false booleans", () => {
  assert.equal(
    buildQuery({ a: "1", b: undefined, c: "", d: false, e: true, f: 5 }),
    "?a=1&d=false&e=true&f=5",
  );
  assert.equal(buildQuery({}), "");
});

test("BoopCliClient retries GET on 503 and sends Accept: application/json", async () => {
  let calls = 0;
  const seenAccept: string[] = [];
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    maxRetries: 3,
    stderr: () => undefined,
    fetchImpl: async (_url, init) => {
      calls += 1;
      seenAccept.push((init?.headers as Record<string, string>).Accept ?? "");
      if (calls === 1) return new Response("temp fail", { status: 503 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const res = await client.requestJson<{ ok: boolean }>("GET", "/api/me");
  assert.deepEqual(res, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(seenAccept, ["application/json", "application/json"]);
});

test("BoopCliClient refreshes session once on 401 and persists update", async () => {
  let refreshed: SessionData | null = null;
  let calls = 0;
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    session: {
      cookie_value: "old-jwt",
      tenant_id: "acme",
      role: "member",
      issued_at: "2026-01-01T00:00:00Z",
      expires_at: "2027-01-01T00:00:00Z",
    },
    onSessionRefresh: (s) => {
      refreshed = s;
    },
    fetchImpl: async (url, init) => {
      calls += 1;
      const u = String(url);
      if (u.endsWith("/auth/tenant/acme/refresh")) {
        return new Response(
          JSON.stringify({ session_jwt: "new-jwt", expires_at: "2028-01-01T00:00:00Z" }),
          { status: 200 },
        );
      }
      const cookie = (init?.headers as Record<string, string>).Cookie;
      if (cookie === "boop_session=old-jwt") {
        return new Response("expired", { status: 401 });
      }
      assert.equal(cookie, "boop_session=new-jwt");
      return new Response(JSON.stringify({ sub: "42" }), { status: 200 });
    },
  });
  const me = await client.requestJson<{ sub: string }>("GET", "/api/me");
  assert.equal(me.sub, "42");
  assert.equal(calls, 3);
  assert.equal(refreshed?.cookie_value, "new-jwt");
});

test("BoopCliClient prefers admin_cookie_value on /api/admin/*", async () => {
  let seenCookie = "";
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    session: {
      cookie_value: "tenant-jwt",
      admin_cookie_value: "admin-jwt",
      tenant_id: "acme",
      role: "member",
      issued_at: "2026-01-01T00:00:00Z",
      expires_at: "2027-01-01T00:00:00Z",
    },
    fetchImpl: async (_url, init) => {
      seenCookie = (init?.headers as Record<string, string>).Cookie ?? "";
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await client.requestJson("GET", "/api/admin/system/health");
  assert.equal(seenCookie, "boop_admin_session=admin-jwt");
});

test("BoopCliClient does not run tenant refresh on admin 401", async () => {
  let refreshCalled = false;
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    session: {
      cookie_value: "tenant-jwt",
      admin_cookie_value: "admin-jwt",
      tenant_id: "acme",
      role: "member",
      issued_at: "2026-01-01T00:00:00Z",
      expires_at: "2027-01-01T00:00:00Z",
    },
    fetchImpl: async (url) => {
      if (String(url).includes("/refresh")) {
        refreshCalled = true;
        return new Response("{}", { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    },
  });
  await assert.rejects(
    () => client.requestJson("GET", "/api/admin/system/health"),
    (err: unknown) => err instanceof ApiError && err.status === 401,
  );
  assert.equal(refreshCalled, false);
});

test("BoopCliClient throws typed ApiError on 4xx", async () => {
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    fetchImpl: async () => new Response("forbidden", { status: 403 }),
  });
  await assert.rejects(
    () => client.requestJson("GET", "/api/tenants/acme/config"),
    (err: unknown) => err instanceof ApiError && err.status === 403 && err.body === "forbidden",
  );
});
