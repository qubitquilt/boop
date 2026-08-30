import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyEnvOverrides,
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
  sink: {
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  } = {},
): Deps {
  return {
    fs: { readFile: read } as unknown as Deps["fs"],
    paths: { repoDir: "/tmp/repo", configSrc: "/tmp/cfg", netrc: "", gitconfig: "" },
    log: sink.log || (() => {}),
    errlog: sink.errlog || (() => {}),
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

// Capture both log channels separately so each test can assert
// which channel fired. Severity in this runner is dispatched at
// the call site (deps.log = INFO, deps.errlog = ERROR); there is
// no warn level. Boot-log assertions check both channels.
type LogEntry = { stage: string; msg: string; extra?: Record<string, unknown> };
function captureSinks() {
  const log: LogEntry[] = [];
  const errlog: LogEntry[] = [];
  return {
    log,
    errlog,
    sinks: {
      log: (stage: string, msg: string, extra?: Record<string, unknown>) => {
        log.push({ stage, msg, extra });
      },
      errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => {
        errlog.push({ stage, msg, extra });
      },
    },
  };
}

test("loadAgentSettings returns defaults and emits an INFO 'loaded' line when file is missing", async () => {
  const { log, errlog, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.walkthrough, { model: null, temperature: null });
  assert.deepEqual(s.experts, {});
  // ENOENT is a deliberate boot state, not a failure: INFO
  // channel only, no errlog line.
  assert.equal(log.length, 1, "missing-file path emits one INFO log line");
  assert.equal(errlog.length, 0, "missing-file path emits no errlog line");
  assert.equal(log[0].stage, "agents_config");
  assert.equal(log[0].msg, "loaded");
  assert.equal(log[0].extra?.present, false);
  assert.equal(log[0].extra?.reason, "missing");
});

test("loadAgentSettings routes parse failure through errlog with reason=parse-failed", async () => {
  const { log, errlog, sinks } = captureSinks();
  const deps = makeDeps(
    async () => "{ broken: json, also: ",
    sinks,
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.experts, {});
  // Parse-failed = errlog channel so it surfaces on the
  // dashboard's boot-error panel without needing the ingester
  // to read a nested `level` field.
  assert.equal(log.length, 0, "parse-failed path emits no INFO log line");
  assert.equal(errlog.length, 1, "parse-failed path emits one errlog line");
  assert.equal(errlog[0].stage, "agents_config");
  assert.equal(errlog[0].msg, "load failed");
  assert.equal(errlog[0].extra?.present, true);
  assert.equal(errlog[0].extra?.reason, "parse-failed");
});

test("loadAgentSettings routes non-ENOENT read failures through errlog with reason=read-failed", async () => {
  const { log, errlog, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("permission denied") as Error & { code: string };
      err.code = "EACCES";
      throw err;
    },
    sinks,
  );
  const s = await loadAgentSettings(baseCtx, deps);
  assert.deepEqual(s.walkthrough, { model: null, temperature: null });
  assert.deepEqual(s.experts, {});
  // EACCES (and any non-ENOENT read failure) is a true error
  // condition: errlog channel, no INFO line. Distinct from
  // ENOENT (operator never wired the mount) and parse-failed
  // (file on disk but unparseable).
  assert.equal(log.length, 0, "read-failed path emits no INFO log line");
  assert.equal(errlog.length, 1, "read-failed path emits one errlog line");
  assert.equal(errlog[0].stage, "agents_config");
  assert.equal(errlog[0].msg, "load failed");
  assert.equal(errlog[0].extra?.present, false);
  assert.equal(errlog[0].extra?.reason, "read-failed");
  assert.ok(errlog[0].extra?.err, "read-failed path carries the underlying err");
});

test("loadAgentSettings logs the loaded line when overrides are present", async () => {
  const { log, errlog, sinks } = captureSinks();
  const deps = makeDeps(
    // Use a real provider/model name. The "a/b" fake in earlier
    // revisions introduced a phantom provider (`a`) that did not
    // resolve to anything real; the post-2026-08-28 cross-provider
    // warning would log a confusing line. Real model names keep
    // the test focused on the loaded-line contract.
    async () => JSON.stringify({ walkthrough: { model: "anthropic/claude-3.5-haiku" } }),
    sinks,
  );
  await loadAgentSettings(baseCtx, deps);
  // The 'loaded' line plus the cross-provider warning (walkthrough
  // resolves to anthropic, narrator falls through to baseCtx's
  // openrouter/minimax/minimax-m3 = provider 'openrouter'). The
  // warning is now a documented boot-time contract; the test
  // exists to pin the loaded-line shape, so we filter for it.
  const loaded = log.find((l) => l.msg === "loaded");
  assert.ok(loaded, "expected a 'loaded' log line");
  assert.equal(loaded.extra?.present, true);
  assert.equal(loaded.extra?.walkthrough, "custom");
  assert.equal(errlog.length, 0);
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

// --- env overrides (BOOP_AGENT_<ROLE>_MODEL / _TEMPERATURE) -------------
//
// .env.local is the operator's escape hatch for "I am running this
// locally, do not let the production ConfigMap dictate what model
// the narrator calls." The env layer wins over the YAML layer so
// the operator only overrides the one model they are testing.

test("applyEnvOverrides wins for walkthrough model + temperature", () => {
  const base = settingsFromOverrides({
    walkthrough: { model: "yaml-model", temperature: 0.4 },
  });
  const env = {
    BOOP_AGENT_WALKTHROUGH_MODEL: "env-model",
    BOOP_AGENT_WALKTHROUGH_TEMPERATURE: "0.1",
  };
  const merged = applyEnvOverrides(base, env);
  assert.equal(merged.walkthrough.model, "env-model");
  assert.equal(merged.walkthrough.temperature, 0.1);
});

test("applyEnvOverrides wins for narrator + ste_polisher", () => {
  const base = settingsFromOverrides({});
  const env = {
    BOOP_AGENT_NARRATOR_MODEL: "anthropic/claude-3.5-sonnet",
    BOOP_AGENT_NARRATOR_TEMPERATURE: "0.3",
    BOOP_AGENT_STE_POLISHER_MODEL: "anthropic/claude-3.5-haiku",
    BOOP_AGENT_STE_POLISHER_TEMPERATURE: "0.1",
  };
  const merged = applyEnvOverrides(base, env);
  assert.equal(merged.narrator.model, "anthropic/claude-3.5-sonnet");
  assert.equal(merged.narrator.temperature, 0.3);
  assert.equal(merged.ste_polisher.model, "anthropic/claude-3.5-haiku");
  assert.equal(merged.ste_polisher.temperature, 0.1);
});

test("applyEnvOverrides wins for an expert named via BOOP_AGENT_EXPERT_<NAME>_MODEL", () => {
  const base = settingsFromOverrides({
    experts: { "regression-hunter": { model: "yaml-model", temperature: 0.5 } },
  });
  const env = {
    BOOP_AGENT_EXPERT_REGRESSION_HUNTER_MODEL: "env-model",
    BOOP_AGENT_EXPERT_REGRESSION_HUNTER_TEMPERATURE: "0.05",
  };
  const merged = applyEnvOverrides(base, env);
  assert.deepEqual(merged.experts["regression-hunter"], {
    model: "env-model",
    temperature: 0.05,
  });
});

test("applyEnvOverrides can introduce a new expert without a YAML entry", () => {
  // The YAML layer knows nothing about api-design, but the
  // operator's env adds it on the fly. Useful when an operator
  // is debugging a single expert without rewriting the mount.
  const base = settingsFromOverrides({});
  const env = {
    BOOP_AGENT_EXPERT_API_DESIGN_MODEL: "minimax/minimax-m3",
  };
  const merged = applyEnvOverrides(base, env);
  assert.equal(merged.experts["api-design"]?.model, "minimax/minimax-m3");
  assert.equal(merged.experts["api-design"]?.temperature, null);
});

test("applyEnvOverrides ignores empty strings, garbage numbers, and out-of-range temperatures", () => {
  // A model name is any non-empty trimmed string (the runner
  // does not validate OpenRouter model ids — the SDK does, and
  // a typo surfaces on the first call). Temperatures are
  // validated here because the SDK silently uses its own
  // default on a bad value, which makes "did my temperature
  // take?" hard to answer.
  const base = settingsFromOverrides({
    walkthrough: { model: "yaml-model", temperature: 0.2 },
  });
  const merged = applyEnvOverrides(base, {
    BOOP_AGENT_WALKTHROUGH_MODEL: "   ",
    BOOP_AGENT_WALKTHROUGH_TEMPERATURE: "not-a-number",
    BOOP_AGENT_NARRATOR_TEMPERATURE: "-1",
    BOOP_AGENT_STE_POLISHER_TEMPERATURE: "99",
  });
  assert.equal(merged.walkthrough.model, "yaml-model");
  assert.equal(merged.walkthrough.temperature, 0.2);
  assert.equal(merged.narrator.temperature, null);
  assert.equal(merged.ste_polisher.temperature, null);
});

test("loadAgentSettings merges YAML + env (env wins) and logs envOverrides on the boot line", async () => {
  const { log, sinks } = captureSinks();
  const deps = makeDeps(
    async () =>
      JSON.stringify({
        walkthrough: { model: "yaml-walkthrough" },
        narrator: { model: "yaml-narrator", temperature: 0.4 },
        experts: { readability: { model: "yaml-readability" } },
      }),
    sinks,
  );
  const env = {
    BOOP_AGENT_NARRATOR_MODEL: "env-narrator",
    BOOP_AGENT_EXPERT_READABILITY_MODEL: "env-readability",
  };
  const s = await loadAgentSettings(baseCtx, deps, env);
  assert.equal(s.walkthrough.model, "yaml-walkthrough");
  assert.equal(s.narrator.model, "env-narrator");
  assert.equal(s.narrator.temperature, 0.4);
  assert.equal(s.experts["readability"]?.model, "env-readability");
  const loaded = log.find((l) => l.msg === "loaded");
  assert.ok(loaded, "expected a 'loaded' log line");
  assert.equal(loaded.extra?.present, true);
  assert.equal(loaded.extra?.reason, "loaded");
  assert.equal(loaded.extra?.envOverrides, 2);
});

test("loadAgentSettings honours env overrides even when the YAML file is missing", async () => {
  const { log, errlog, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  const s = await loadAgentSettings(baseCtx, deps, {
    BOOP_AGENT_NARRATOR_MODEL: "env-only-narrator",
  });
  assert.equal(s.narrator.model, "env-only-narrator");
  // ENOENT keeps the existing boot-log contract: one INFO
  // line with reason=missing, no errlog line. The env-override
  // count rides on that same line.
  assert.equal(errlog.length, 0);
  assert.equal(log.length, 1);
  assert.equal(log[0]?.extra?.reason, "missing");
  assert.equal(log[0]?.extra?.envOverrides, 1);
});

test("loadAgentSettings honours env overrides even when the YAML file fails to parse", async () => {
  const { errlog, sinks } = captureSinks();
  const deps = makeDeps(
    async () => "{ broken: json, also: ",
    sinks,
  );
  const s = await loadAgentSettings(baseCtx, deps, {
    BOOP_AGENT_NARRATOR_MODEL: "env-wins-despite-broken-yaml",
  });
  assert.equal(s.narrator.model, "env-wins-despite-broken-yaml");
  // parse-failed routes through errlog only, no INFO "loaded"
  // line. Env overrides still apply because the operator's
  // tuning must not be silently lost on a YAML typo.
  assert.equal(errlog.length, 1);
  assert.equal(errlog[0]?.extra?.reason, "parse-failed");
});

test("env-override expert names accept dashes via underscore translation", () => {
  // regression-hunter → BOOP_AGENT_EXPERT_REGRESSION_HUNTER_MODEL
  const base = settingsFromOverrides({});
  const merged = applyEnvOverrides(base, {
    BOOP_AGENT_EXPERT_REGRESSION_HUNTER_MODEL: "minimax/minimax-m3",
    BOOP_AGENT_EXPERT_TEST_QUALITY_MODEL: "anthropic/claude-3.5-haiku",
    BOOP_AGENT_EXPERT_API_DESIGN_MODEL: "anthropic/claude-3.5-sonnet",
    BOOP_AGENT_EXPERT_ERROR_HANDLING_MODEL: "anthropic/claude-3.5-haiku",
    BOOP_AGENT_EXPERT_DESIGN_PATTERN_MODEL: "minimax/minimax-m3",
  });
  assert.equal(merged.experts["regression-hunter"]?.model, "minimax/minimax-m3");
  assert.equal(merged.experts["test-quality"]?.model, "anthropic/claude-3.5-haiku");
  assert.equal(merged.experts["api-design"]?.model, "anthropic/claude-3.5-sonnet");
  assert.equal(merged.experts["error-handling"]?.model, "anthropic/claude-3.5-haiku");
  assert.equal(merged.experts["design-pattern"]?.model, "minimax/minimax-m3");
});

// --- cross-provider routing warning --------------------------------------
//
// 2026-08-28 qubitquilt/boop#214 incident: the operator's .env.local
// routed the walkthrough to deepseek/deepseek-v4-flash-0731 and the
// narrator to z-ai/glm-5.2. The walkthrough's refusal-style apology
// was fed into the narrator, which then emitted a partial response
// that did not contain the structured block. The cross-provider
// seam (deepseek/* → z-ai/*) made the failure worse — the narrator
// had to do cross-family restatement of the walkthrough.
//
// The runner logs a one-line warning at boot when walkthrough.model
// and narrator.model resolve to different providers. The warning
// is informational — operators may deliberately A/B-test cross-
// provider routing — but observable, so an operator chasing a parse
// failure sees the seam on the dashboard.

test("loadAgentSettings logs 'cross-provider routing detected' when walkthrough + narrator differ", async () => {
  // The 2026-08-28 incident shape: walkthrough on deepseek, narrator
  // on z-ai. The warning fires.
  const { log, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  await loadAgentSettings(baseCtx, deps, {
    BOOP_AGENT_WALKTHROUGH_MODEL: "deepseek/deepseek-v4-flash-0731",
    BOOP_AGENT_NARRATOR_MODEL: "z-ai/glm-5.2",
  });
  const warn = log.find((l) => l.msg === "cross-provider routing detected");
  assert.ok(warn, "expected a cross-provider warning");
  assert.equal(warn.extra?.walkthrough_provider, "deepseek");
  assert.equal(warn.extra?.narrator_provider, "z-ai");
  assert.equal(warn.extra?.walkthrough_model, "deepseek/deepseek-v4-flash-0731");
  assert.equal(warn.extra?.narrator_model, "z-ai/glm-5.2");
  assert.match(warn.extra?.hint || "", /cross-provider seam/);
});

test("loadAgentSettings does NOT warn when walkthrough + narrator resolve to the same provider", async () => {
  // Both roles on deepseek — same instruction hierarchy, no
  // cross-model seam. The warning must not fire on a deliberate
  // same-provider routing.
  const { log, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  await loadAgentSettings(baseCtx, deps, {
    BOOP_AGENT_WALKTHROUGH_MODEL: "deepseek/deepseek-v4-flash-0731",
    BOOP_AGENT_NARRATOR_MODEL: "deepseek/deepseek-v3.1",
  });
  const warn = log.find((l) => l.msg === "cross-provider routing detected");
  assert.equal(warn, undefined, "no warning when both roles are on the same provider");
});

test("loadAgentSettings does NOT warn when walkthrough + narrator are unset (both fall through to OPENROUTER_MODEL)", async () => {
  // The default case: no per-agent overrides, both roles fall
  // through to ctx.openrouterModel which is minimax/minimax-m3.
  // Same provider, no warning.
  const { log, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  await loadAgentSettings(baseCtx, deps, {});
  const warn = log.find((l) => l.msg === "cross-provider routing detected");
  assert.equal(warn, undefined, "no warning when both roles fall through to OPENROUTER_MODEL");
});

test("loadAgentSettings warns when only the narrator overrides cross-provider", async () => {
  // walkthrough unset (falls through to OPENROUTER_MODEL =
  // minimax/minimax-m3); narrator explicitly routed to a different
  // provider. The seam is real and the warning must fire.
  const { log, sinks } = captureSinks();
  const deps = makeDeps(
    async () => {
      const err = new Error("noent") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
    sinks,
  );
  await loadAgentSettings(baseCtx, deps, {
    BOOP_AGENT_NARRATOR_MODEL: "z-ai/glm-5.2",
  });
  const warn = log.find((l) => l.msg === "cross-provider routing detected");
  assert.ok(warn, "expected a cross-provider warning");
  assert.equal(warn.extra?.walkthrough_provider, "minimax");
  assert.equal(warn.extra?.narrator_provider, "z-ai");
});