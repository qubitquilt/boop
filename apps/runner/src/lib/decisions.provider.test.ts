// Decisions are an OpenRouter-only feature. On any other model provider
// the switch is off, including an explicit per-decision override.

import { test } from "node:test";
import assert from "node:assert/strict";

import { isDecisionEnabled } from "./decisions/policy.ts";

test("OpenRouter (default) honours a per-decision override", () => {
  assert.equal(isDecisionEnabled("pr_type", { BOOP_DECISION_PR_TYPE: "1" }), true);
  assert.equal(isDecisionEnabled("pr_type", { BOOP_LLM_PROVIDER: "openrouter", BOOP_DECISION_PR_TYPE: "1" }), true);
});

test("a non-OpenRouter provider disables decisions, even with an explicit override", () => {
  assert.equal(isDecisionEnabled("pr_type", { BOOP_LLM_PROVIDER: "opencode", BOOP_DECISION_PR_TYPE: "1" }), false);
  assert.equal(isDecisionEnabled("verdict", { BOOP_LLM_PROVIDER: "acme", BOOP_DECISION_VERDICT: "true" }), false);
});

test("the module-wide brake still applies on OpenRouter", () => {
  assert.equal(isDecisionEnabled("pr_type", { BOOP_DECISIONS_ENABLED: "0", BOOP_DECISION_PR_TYPE: "1" }), false);
});
