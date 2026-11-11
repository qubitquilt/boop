// A tenant provider profile drives the embedded host end to end: the
// profile's provider/model/base URL are applied and the custom package
// is registered even when the model is not in the catalog.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { callModel } from "./call.ts";
import { closeEngine } from "./host.ts";
import { startUpstream, type ModelRequest } from "../opencode/loop_upstream_test_helpers.ts";

test("a custom provider endpoint receives the profile's model", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-custom-"));
  const upstream = await startUpstream(() => ({ kind: "text", text: "DONE" }));
  try {
    const result = await callModel("review", {
      model: "my-model",
      env: {
        BOOP_LLM_PROVIDER: "custom",
        BOOP_LLM_BASE_URL: upstream.baseURL,
        BOOP_LLM_PROTOCOL: "openai-compatible",
        OPENROUTER_MODEL: "my-model",
        BOOP_OPENCODE_LOCATION: dir,
        BOOP_OPENCODE_DB: path.join(dir, "db.sqlite"),
      },
      timeoutMs: 20_000,
      log: () => undefined,
      errlog: () => undefined,
    } as never);
    assert.equal(result.text, "DONE");
    const body = upstream.requests[0] as ModelRequest;
    assert.equal(body?.model, "my-model");
  } finally {
    await upstream.close();
    await closeEngine();
    await fs.rm(dir, { recursive: true, force: true });
  }
});