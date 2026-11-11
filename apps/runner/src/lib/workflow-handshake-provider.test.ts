// The handshake and the API-key gate follow the selected provider. An
// OpenCode-only deployment must not need the OpenRouter key file.

import { test } from "node:test";
import assert from "node:assert/strict";

import { handshakeStage } from "./workflow_macro_stages.ts";
import { apiKeyGate } from "./workflow_context_stages.ts";
import { fakeCtx, fakeOctokit, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, State } from "../types.ts";

// Local mode: no App mint, so the only secret the handshake may read is
// the provider's own key.
const localCtx = { ...fakeCtx, githubAppId: "" } as unknown as Ctx;

function depsWith(env: Record<string, string>, reads: string[], fileBody = "or-file-key") {
  const base = recordingDeps();
  return {
    ...base,
    env,
    fs: {
      readFile: async (p: string) => {
        reads.push(p);
        return fileBody;
      },
    },
  } as unknown as Deps;
}

const overrides = { makeOctokit: () => fakeOctokit() } as never;

test("OpenCode provider: the handshake uses OPENCODE_API_KEY and never reads the OpenRouter file", async () => {
  const reads: string[] = [];
  const deps = depsWith({ BOOP_LLM_PROVIDER: "opencode", OPENCODE_API_KEY: "oc-key" }, reads);
  const state: State = {};
  await handshakeStage(localCtx, deps, overrides, state);
  assert.equal(state.openrouterApiKey, "oc-key");
  assert.equal(reads.includes(fakeCtx.openrouterKeyPath), false, "the OpenRouter key file must not be read");
});

test("OpenCode provider without its key fails naming the variable", async () => {
  const deps = depsWith({ BOOP_LLM_PROVIDER: "opencode" }, []);
  await assert.rejects(handshakeStage(localCtx, deps, overrides, {}), /OPENCODE_API_KEY is not set/);
});

test("OpenRouter (default) still reads its mounted key file", async () => {
  const reads: string[] = [];
  const deps = depsWith({}, reads, "or-file-key");
  const state: State = {};
  await handshakeStage(localCtx, deps, overrides, state);
  assert.deepEqual(reads, [fakeCtx.openrouterKeyPath]);
  assert.equal(state.openrouterApiKey, "or-file-key");
  assert.equal(deps.env.OPENROUTER_API_KEY, "or-file-key");
});

test("the gate passes with the selected provider's key and names the gap without one", async () => {
  assert.deepEqual(await apiKeyGate({ openrouterApiKey: "k" } as State, fakeCtx, {} as Deps), { ok: true });
  assert.deepEqual(await apiKeyGate({} as State, fakeCtx, {} as Deps), {
    ok: false,
    reason: "no model provider api key",
  });
});
