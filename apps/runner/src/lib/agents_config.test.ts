import { test } from "node:test";
import assert from "node:assert/strict";

import {
  loadAgentSettings,
  parseRaw,
  pickExpertModel,
  pickExpertTemperature,
  pickModel,
  pickTemperature,
  settingsFromOverrides,
} from "./agents_config.ts";
import type { Ctx, Deps } from "../types.ts";

const baseCtx = {
  configSrc: "/tmp/cfg",
  openrouterModel: "openrouter/minimax/minimax-m3",
} as unknown as Ctx;

function makeDeps(
  read: (path: string, enc?: string) => Promise<string | Buffer>,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void = () => {},
): Deps {
  return {
    fs: { readFile: read } as unknown as Deps["fs"],
    paths: { repoDir: "/tmp/repo", configSrc: "/tmp/cfg", netrc: "", gitconfig: "" },
    log,
    errlog: () => {},
  } as unknown as Deps;
}

// --- parseRaw --------------------------------------------------------------

test("parseRaw parses JSON", () => {
  const out = parseRaw('{"walkthrough": {"model": "a/b", "temperature": 0.3}}');
  assert.deepEqual(out, { walkthrough: { model: "a/b", temperature: 0.3 } });
});

test("parseRaw parses simple YAML", () => {
  const yaml = [
    "walkthrough:",
    "  model: a/b",
    "  temperature: 0.3",
    "experts:",
    "  regression-hunter:",
    "    model: c/d",
    "    temperature: 0.1",
  ].join("\n");
  const out = parseRaw(yaml);
  assert.deepEqual(out, {
    walkthrough: { model: "a/b", temperature: 0.3 },
    experts: { "regression-hunter": { model: "c/d", temperature: 0.1 } },
  });
});

test("parseRaw strips comments", () => {
  const yaml = [
    "# header",
    "walkthrough: a/b # inline",
    "experts:",
    "  # comment",
    "  regression-hunter: c/d",
  ].join("\n");
  const out = parseRaw(yaml);
  assert.deepEqual(out, {
    walkthrough: "a/b",
    experts: { "regression-hunter": "c/d" },
  });
});

test("parseRaw rejects odd indentation", () => {
  const yaml = ["experts:", "   regression-hunter: x"].join("\n");
  assert.equal(parseRaw(yaml), null);
});

test("parseRaw returns null for empty input", () => {
  assert.equal(parseRaw(""), null);
  assert.equal(parseRaw("   \n  \n"), null);
});

test("parseRaw returns null for non-object root", () => {
  // a top-level scalar is not a valid agents.yaml shape
  assert.equal(parseRaw("just a string"), null);
  assert.equal(parseRaw("- a\n- b"), null);
});

// --- settingsFromOverrides -------------------------------------------------

test("settingsFromOverrides carries overrides through", () => {
  const s = settingsFromOverrides({
    walkthrough: { model: "a/b", temperature: 0.2 },
    narrator: { temperature: 0.3 },
    ste_polisher: {},
    experts: { "regression-hunter": { model: "c/d" } },
  });
  assert.deepEqual(s.walkthrough, { model: "a/b", temperature: 0.2 });
  assert.deepEqual(s.narrator, { model: null, temperature: 0.3 });
  assert.deepEqual(s.ste_polisher, { model: null, temperature: null });
  assert.deepEqual(s.experts["regression-hunter"], { model: "c/d", temperature: null });
});

// --- loadAgentSettings -----------------------------------------------------

test("loadAgentSettings returns defaults when file is missing", async () => {
  const deps = makeDeps(async () => {
    const err = new Error("noent") as Error & { code: string };
    err.code = "ENOENT";
    throw err;
  });
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.walkthrough, { model: null, temperature: null });
  assert.deepEqual(s.experts, {});
});

test("loadAgentSettings logs and falls through on parse failure", async () => {
  let logged: Record<string, unknown> | null = null;
  const deps = makeDeps(
    async () => "this is not: valid: yaml: at all",
    (_stage, _msg, extra) => {
      logged = extra || null;
    },
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.experts, {});
  assert.equal(logged, null);
});

test("loadAgentSettings loads JSON file and exposes it on settings", async () => {
  const deps = makeDeps(async () =>
    JSON.stringify({
      walkthrough: { model: "a/b", temperature: 0.2 },
      narrator: { model: "c/d" },
      experts: { "regression-hunter": { temperature: 0.1 } },
    }),
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.walkthrough, { model: "a/b", temperature: 0.2 });
  assert.deepEqual(s.narrator, { model: "c/d", temperature: null });
  assert.deepEqual(s.experts["regression-hunter"], { model: null, temperature: 0.1 });
});

test("loadAgentSettings rejects out-of-range temperatures", async () => {
  const deps = makeDeps(async () =>
    JSON.stringify({
      walkthrough: { model: "a/b", temperature: 5 },
      narrator: { temperature: -1 },
    }),
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.equal(s.walkthrough.model, "a/b");
  assert.equal(s.walkthrough.temperature, null);
  assert.equal(s.narrator.temperature, null);
});

test("loadAgentSettings ignores non-object expert entries", async () => {
  const deps = makeDeps(async () =>
    JSON.stringify({
      experts: {
        "regression-hunter": "not-an-object",
        "test-quality": { model: "x/y" },
      },
    }),
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.equal(s.experts["regression-hunter"], undefined);
  assert.deepEqual(s.experts["test-quality"], { model: "x/y", temperature: null });
});

// --- pick helpers ----------------------------------------------------------

test("pickModel returns override when set", () => {
  const s = settingsFromOverrides({ walkthrough: { model: "a/b" } });
  assert.equal(pickModel(s, "walkthrough", baseCtx), "a/b");
});

test("pickModel falls back to ctx.openrouterModel", () => {
  const s = settingsFromOverrides({});
  assert.equal(pickModel(s, "walkthrough", baseCtx), "openrouter/minimax/minimax-m3");
});

test("pickExpertModel honors ctx.openrouterModel when expert unset", () => {
  const s = settingsFromOverrides({});
  assert.equal(
    pickExpertModel(s, "regression-hunter", baseCtx),
    "openrouter/minimax/minimax-m3",
  );
});

test("pickTemperature returns null when role missing", () => {
  const s = settingsFromOverrides({});
  assert.equal(pickTemperature(s, "narrator"), null);
  assert.equal(pickExpertTemperature(s, "regression-hunter"), null);
});