import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveProvider } from "./host.ts";

test("defaults to OpenRouter and reads OPENROUTER_API_KEY", () => {
  const p = resolveProvider({ OPENROUTER_API_KEY: "sk-or-x" });
  assert.equal(p.providerID, "openrouter");
  assert.equal(p.apiKey, "sk-or-x");
  assert.equal(p.label, "OpenRouter");
  assert.equal(p.baseURL, undefined);
});

test("BOOP_LLM_PROVIDER=opencode reads OPENCODE_API_KEY", () => {
  const p = resolveProvider({ BOOP_LLM_PROVIDER: "opencode", OPENCODE_API_KEY: "oc-x" });
  assert.equal(p.providerID, "opencode");
  assert.equal(p.apiKey, "oc-x");
  assert.equal(p.label, "OpenCode");
});

test("a custom provider reads the generic key and a base URL override", () => {
  const p = resolveProvider({
    BOOP_LLM_PROVIDER: "acme",
    BOOP_LLM_API_KEY: "a-x",
    BOOP_LLM_BASE_URL: "https://llm.example/v1",
  });
  assert.equal(p.providerID, "acme");
  assert.equal(p.apiKey, "a-x");
  assert.equal(p.baseURL, "https://llm.example/v1");
  assert.equal(p.label, "acme");
});

test("a missing credential fails closed with the variable name", () => {
  assert.throws(() => resolveProvider({}), /OPENROUTER_API_KEY is not set/);
  assert.throws(
    () => resolveProvider({ BOOP_LLM_PROVIDER: "opencode" }),
    /OPENCODE_API_KEY is not set/,
  );
  assert.throws(
    () => resolveProvider({ BOOP_LLM_PROVIDER: "acme" }),
    /BOOP_LLM_API_KEY is not set/,
  );
});
