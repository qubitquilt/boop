import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchRemoteReviewContext, reviewContextToEnv } from "./review-context.ts";
import { BoopCliClient } from "./client.ts";
import type { SessionData } from "./session.ts";

const validSession: SessionData = {
  cookie_value: "jwt-ok",
  tenant_id: "acme",
  role: "member",
  issued_at: "2026-01-01T00:00:00Z",
  expires_at: "2099-01-01T00:00:00Z",
};

test("reviewContextToEnv maps hosted context and preserves explicit model override", () => {
  const env = reviewContextToEnv(
    {
      tenant_id: "acme",
      persona_slug: "strict",
      models_json: '{"default":"remote-model"}',
      model_routing_json: '{"small":"fast"}',
      feature_flags_json: '{"learnings":true}',
      approved_mined_rules: [
        { id: 7, rule_body: "Check errors", source_prs: [11], confidence: 0.9, approved: true },
      ],
      repo_learnings: { owner: "acme", repo: "app", body: "# Notes\n", revision: 3 },
    },
    { workdir: "/tmp/work", modelOverride: "local-override" },
  );
  assert.equal(env.BOOP_PERSONA_SLUG, "strict");
  assert.equal(env.BOOP_MODELS_JSON, undefined);
  assert.equal(env.BOOP_MODEL_ROUTING_JSON, undefined);
  assert.equal(env.BOOP_FEATURE_FLAGS_JSON, '{"learnings":true}');
  assert.match(env.BOOP_LOCAL_MINED_RULES_JSON ?? "", /Check errors/);
  assert.equal(env.BOOP_LOCAL_LEARNINGS_JSON, JSON.stringify({ body: "# Notes\n", revision: 3 }));
  assert.equal(env.BOOP_LEARNINGS_FILE, "/tmp/work/learnings.md");
});

test("fetchRemoteReviewContext skips network in offline mode", async () => {
  let called = false;
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    session: validSession,
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });
  const res = await fetchRemoteReviewContext({
    client,
    session: validSession,
    tenantId: "acme",
    owner: "acme",
    repo: "app",
    offline: true,
    stderr: () => undefined,
  });
  assert.equal(res, null);
  assert.equal(called, false);
});

test("fetchRemoteReviewContext falls back to offline when unauthenticated", async () => {
  const notices: string[] = [];
  const res = await fetchRemoteReviewContext({
    client: null,
    session: null,
    tenantId: undefined,
    owner: "acme",
    repo: "app",
    offline: false,
    stderr: (line) => notices.push(line),
  });
  assert.equal(res, null);
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? "", /offline mode/i);
});

test("fetchRemoteReviewContext fetches GET /api/tenants/{id}/review-context", async () => {
  let seenUrl = "";
  const client = new BoopCliClient({
    baseUrl: "https://app.booppr.com",
    session: validSession,
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return new Response(
        JSON.stringify({
          tenant_id: "acme",
          approved_mined_rules: [],
          repo_learnings: null,
        }),
        { status: 200 },
      );
    },
  });
  const res = await fetchRemoteReviewContext({
    client,
    session: validSession,
    tenantId: "acme",
    owner: "acme",
    repo: "widget",
    offline: false,
    stderr: () => undefined,
  });
  assert.equal(seenUrl, "https://app.booppr.com/api/tenants/acme/review-context?owner=acme&repo=widget");
  assert.equal(res?.tenant_id, "acme");
});
