import { test } from "node:test";
import assert from "node:assert/strict";

import { parseProviderProfile } from "./profile.ts";

test("parses a provider profile", () => {
  assert.deepEqual(
    parseProviderProfile(
      JSON.stringify({ provider: "custom", model: "my-model", base_url: "https://llm.example/v1", protocol: "openai-compatible" }),
    ),
    { provider: "custom", model: "my-model", baseUrl: "https://llm.example/v1", protocol: "openai-compatible" },
  );
  assert.deepEqual(parseProviderProfile(JSON.stringify({ provider: "openrouter", model: "minimax/minimax-m3" })), {
    provider: "openrouter",
    model: "minimax/minimax-m3",
  });
});

test("rejects a malformed profile", () => {
  assert.throws(() => parseProviderProfile("not json"), /valid JSON/);
  assert.throws(() => parseProviderProfile("[]"), /must be an object/);
  assert.throws(() => parseProviderProfile(JSON.stringify({ provider: "acme", model: "m" })), /unsupported provider/);
  assert.throws(() => parseProviderProfile(JSON.stringify({ provider: "openrouter" })), /no model/);
  assert.throws(
    () => parseProviderProfile(JSON.stringify({ provider: "custom", model: "m", protocol: "grpc" })),
    /unsupported protocol/,
  );
});