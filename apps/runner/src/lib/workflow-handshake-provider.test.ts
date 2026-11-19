// The handshake and the API-key gate follow the selected provider. An
// OpenCode-only deployment must not need the OpenRouter key file.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { handshakeStage } from "./workflow_macro_stages.ts";
import { apiKeyGate } from "./workflow_context_stages.ts";
import { fakeCtx, fakeOctokit, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, State } from "../types.ts";

// Local mode: no App mint, so the only secret the handshake may read is
// the provider's own key.
const localCtx = { ...fakeCtx, localReview: true } as unknown as Ctx;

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
  assert.equal(state.providerApiKey, "oc-key");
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
  assert.equal(state.providerApiKey, "or-file-key");
  assert.equal(deps.env.OPENROUTER_API_KEY, "or-file-key");
});

test("a mounted profile sets the provider, model, and key from its sibling files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-profile-"));
  const configPath = path.join(dir, "provider-config.json");
  const keyPath = path.join(dir, "provider-key");
  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({ provider: "opencode", model: "opencode/jev-1.13" }),
    );
    await fs.writeFile(keyPath, "oc-key");
    const reads: string[] = [];
    const base = recordingDeps();
    const deps = {
      ...base,
      env: {
        BOOP_PROVIDER_CONFIG_PATH: configPath,
        BOOP_PROVIDER_KEY_PATH: keyPath,
        BOOP_LLM_PROVIDER: "openrouter",
      },
      fs: {
        readFile: async (p: string) => {
          reads.push(p);
          if (p === configPath) {
            return JSON.stringify({ provider: "opencode", model: "opencode/jev-1.13" });
          }
          if (p === keyPath) return "oc-key";
          throw new Error(`unexpected read ${p}`);
        },
      },
    } as unknown as Deps;
    const ctx = { ...localCtx, openrouterModel: null } as unknown as Ctx;
    const state: State = {};
    await handshakeStage(ctx, deps, overrides, state);
    assert.equal(ctx.openrouterModel, "opencode/jev-1.13");
    assert.equal(deps.env.BOOP_LLM_PROVIDER, "opencode");
    assert.equal(deps.env.OPENCODE_API_KEY, "oc-key");
    assert.equal(state.providerApiKey, "oc-key");
    assert.equal(reads.includes(fakeCtx.openrouterKeyPath), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the gate passes with a configured profile but no key", async () => {
  const deps = { env: { BOOP_PROVIDER_CONFIG_PATH: "/secrets/provider/provider-config.json" } } as Deps;
  assert.deepEqual(await apiKeyGate({} as State, fakeCtx, deps), { ok: true });
});

test("the gate passes with the selected provider's key and names the gap without one", async () => {
  assert.deepEqual(await apiKeyGate({ providerApiKey: "k" } as State, fakeCtx, {} as Deps), { ok: true });
  assert.deepEqual(await apiKeyGate({} as State, fakeCtx, {} as Deps), {
    ok: false,
    reason: "no model provider api key",
  });
});
