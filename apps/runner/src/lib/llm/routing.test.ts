import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { callModel } from "./call.ts";
import { closeEngine } from "./host.ts";
import { toOpenRouterRouting } from "./routing.ts";
import { startUpstream, type ModelRequest } from "../opencode/loop_upstream_test_helpers.ts";

test("camelCase preferences map to OpenRouter's snake_case keys", () => {
  assert.deepEqual(
    toOpenRouterRouting({
      order: ["anthropic"],
      allowFallbacks: false,
      requireParameters: true,
      dataCollection: "deny",
      preferredMinThroughput: 20,
      preferredMaxLatency: 3,
      maxPrice: { prompt: 1 },
    }),
    {
      order: ["anthropic"],
      allow_fallbacks: false,
      require_parameters: true,
      data_collection: "deny",
      preferred_min_throughput: 20,
      preferred_max_latency: 3,
      max_price: { prompt: 1 },
    },
  );
});

test("keys with no rename pass through, and absent input yields nothing", () => {
  assert.deepEqual(toOpenRouterRouting({ zdr: true } as never), { zdr: true });
  assert.equal(toOpenRouterRouting(null), undefined);
  assert.equal(toOpenRouterRouting({}), undefined);
});

test("the env-configured routing reaches the OpenRouter request body", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-routing-"));
  const upstream = await startUpstream(() => ({ kind: "text", text: "DONE" }));
  try {
    const result = await callModel("review", {
      model: "minimax/minimax-m3",
      env: {
        OPENROUTER_API_KEY: "k",
        BOOP_LLM_BASE_URL: upstream.baseURL,
        BOOP_OPENCODE_LOCATION: dir,
        BOOP_OPENCODE_DB: path.join(dir, "db.sqlite"),
        BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION: "deny",
        BOOP_OPENROUTER_PROVIDER_ORDER: "anthropic,minimax",
        BOOP_OPENROUTER_MODEL_FALLBACKS: "minimax/minimax-m2.7",
      },
      timeoutMs: 20_000,
      log: () => undefined,
      errlog: () => undefined,
    } as never);
    assert.equal(result.text, "DONE");
    const body = upstream.requests[0] as ModelRequest;
    assert.deepEqual(body.provider, { data_collection: "deny", order: ["anthropic", "minimax"] });
    assert.deepEqual(body.models, ["minimax/minimax-m3", "minimax/minimax-m2.7"]);
  } finally {
    await upstream.close();
    await closeEngine();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an explicit provider preference wins over the env", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-routing-explicit-"));
  const upstream = await startUpstream(() => ({ kind: "text", text: "DONE" }));
  try {
    await callModel("review", {
      model: "minimax/minimax-m3",
      env: {
        OPENROUTER_API_KEY: "k",
        BOOP_LLM_BASE_URL: upstream.baseURL,
        BOOP_OPENCODE_LOCATION: dir,
        BOOP_OPENCODE_DB: path.join(dir, "db.sqlite"),
        BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION: "allow",
      },
      providerRouting: { dataCollection: "deny" },
      timeoutMs: 20_000,
      log: () => undefined,
      errlog: () => undefined,
    } as never);
    assert.deepEqual((upstream.requests[0] as ModelRequest).provider, { data_collection: "deny" });
  } finally {
    await upstream.close();
    await closeEngine();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
