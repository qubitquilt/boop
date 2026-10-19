// Per-agent model + temperature overrides.
//
// QUB-NNN: load a small YAML/JSON file from the runner-config
// ConfigMap and surface it on `ctx` so each LLM call site
// (walkthrough, expert, narrator, ste-polisher) picks its own
// model + temperature without a code change.
//
// Why a ConfigMap and not env vars: the boop-deploy skill
// promises that skill/lens file edits ship without rebuilding
// the runner image (configMapGenerator hot-reloads via
// ArgoCD). Operator tweaks — "try claude-3.5-sonnet for
// regression-hunter", "drop narrator temperature to 0.2" —
//
// now ship the same way: commit, push, ArgoCD syncs, the next
// PR review picks up the new values.
//
// File format. Either JSON or a small YAML subset
// (key: value, nested objects via 2-space indent, `:` followed
// by a space, comments starting with `#`) — the parser handles
// both. No external YAML dep; the subset is enough for this
// shape and keeps `agents.yaml` editable by hand.
//
//   walkthrough: { model: <id>, temperature: <0-2> }
//   narrator:    { model: <id>, temperature: <0-2> }
//   ste_polisher:{ model: <id>, temperature: <0-2> }
//   experts:
//     regression-hunter: { model: <id>, temperature: <0-2> }
//     test-quality:      { model: <id>, temperature: <0-2> }
//     ...
//
// Missing keys fall through to `ctx.openrouterModel` and
// OpenRouter's default temperature (omit `temperature` to use
// the model's own default).
//
// Missing file = current behavior. A misconfigured file (parse
// error, wrong type) logs through errlog and falls through to
// defaults; the runner never fails a review because of a config
// typo, but an operator chasing a "why did my override not take?"
// question sees the cause on stderr at boot instead of having to
// read the pre-review telemetry after the fact.
//
// "Missing" and "unparseable" / "read-failed" land on different
// log channels so the three failure modes stay distinguishable
// in the dashboard:
//   - missing       = the ConfigMap mount did not land the file
//                     (cluster drift, kustomize miss, fresh deploy)
//                     -> deps.log msg="loaded" present: false
//   - read-failed   = the file is unreadable (permission denied,
//                     transient fs error). Rare but observable.
//                     -> deps.errlog msg="load failed" reason set
//   - parse-failed  = the file is on disk but agents.yaml's
//                     YAML/JSON subset parser rejected it (typo,
//                     mixed indentation, wrong shape).
//                     -> deps.errlog msg="load failed" reason set

import type { Ctx, Deps } from "../types.ts";
import { stripFrontmatter } from "./prompt_parts.ts";
import { parseRoutingBands, type RoutingTable } from "./model_routing.ts";

export type AgentOverrides = {
  walkthrough?: { model?: string; temperature?: number };
  narrator?: { model?: string; temperature?: number };
  ste_polisher?: { model?: string; temperature?: number };
  experts?: Record<string, { model?: string; temperature?: number }>;
};

export type AgentSettings = {
  walkthrough: { model: string | null; temperature: number | null };
  narrator: { model: string | null; temperature: number | null };
  ste_polisher: { model: string | null; temperature: number | null };
  experts: Record<string, { model: string | null; temperature: number | null }>;
};

const DEFAULT_SETTINGS: AgentSettings = {
  walkthrough: { model: null, temperature: null },
  narrator: { model: null, temperature: null },
  ste_polisher: { model: null, temperature: null },
  experts: {},
};

const AGENTS_FILE = "agents.yaml";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readOverride(v: unknown, field: "model"): string | null;
function readOverride(v: unknown, field: "temperature"): number | null;
function readOverride(
  v: unknown,
  field: "model" | "temperature",
): string | number | null {
  if (!isPlainObject(v)) return null;
  const value = v[field];
  if (field === "model") {
    return typeof value === "string" && value.length > 0 ? value : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value < 0 || value > 2) return null;
    return value;
  }
  return null;
}

export function parseRaw(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return parseSimpleYaml(trimmed);
}

// Tiny YAML subset parser. Handles:
//
//   key: value
//   nested:
//     child: value
//     child2: value
//   list:
//     - item
//   comments starting with `#`
//   quoted strings ("..." or '...')
//   numbers (int / float, incl. negative)
//
// Indentation: 2 spaces. Mixed indentation is rejected. The
// shape we accept has no lists-of-objects, no anchors, no
// multi-line scalars — the agents.yaml contract is fixed.
function parseSimpleYaml(input: string): unknown {
  const lines = input.split(/\r?\n/);
  const root: Record<string, unknown> = {};
  // stack of [indent, container]
  const stack: Array<{ indent: number; container: Record<string, unknown> | unknown[] }> = [
    { indent: -1, container: root },
  ];
  for (let raw of lines) {
    const commentIdx = raw.indexOf("#");
    if (commentIdx >= 0) raw = raw.slice(0, commentIdx);
    if (!raw.trim()) continue;
    const indentMatch = raw.match(/^(\s*)/);
    const indent = indentMatch?.[1]?.length ?? 0;
    if (indent % 2 !== 0) return null;
    const stripped = raw.slice(indent);
    // Pop back to the parent level: anything strictly less
    // than the current top's indent is a sibling or above.
    // Equal indent is also a sibling of the top, so we pop
    // until the top's indent is strictly less than ours.
    while (stack.length > 1) {
      const top = stack[stack.length - 1]!;
      if (top.indent < indent) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1]!.container;
    if (Array.isArray(parent)) {
      // list items: `- value`
      const item = stripped.replace(/^\s*-\s*/, "");
      if (item.includes(":")) {
        // object item
        const obj: Record<string, unknown> = {};
        const [k, ...rest] = item.split(":");
        const key = k?.trim() ?? "";
        const valuePart = rest.join(":").trim();
        if (valuePart) {
          obj[key] = parseScalar(valuePart);
        } else {
          obj[key] = null;
          stack.push({ indent: indent + 2, container: obj });
        }
        parent.push(obj);
      } else {
        parent.push(parseScalar(item));
      }
      continue;
    }
    const colonIdx = stripped.indexOf(":");
    if (colonIdx < 0) return null;
    const key = stripped.slice(0, colonIdx).trim();
    const valuePart = stripped.slice(colonIdx + 1).trim();
    if (!key) return null;
    if (!valuePart) {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, container: child });
    } else {
      parent[key] = parseScalar(valuePart);
    }
  }
  return root;
}

function parseScalar(value: string): unknown {
  if (value === "null" || value === "~") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  if (/^-?\d+$/.test(value)) return parseInt(value, 10);
  if (/^-?\d+\.\d+$/.test(value)) return parseFloat(value);
  return value;
}

function parseOverrides(raw: string | null | undefined): {
  overrides: AgentOverrides;
  parseError: string | null;
} {
  if (!raw || !raw.trim()) return { overrides: {}, parseError: null };
  const parsed = parseRaw(raw);
  if (parsed === null) {
    return { overrides: {}, parseError: "parse-failed" };
  }
  if (!isPlainObject(parsed)) {
    return { overrides: {}, parseError: "parse-failed" };
  }
  const out: AgentOverrides = {};
  for (const k of ["walkthrough", "narrator", "ste_polisher"] as const) {
    const v = parsed[k];
    const model = readOverride(v, "model");
    const temperature = readOverride(v, "temperature");
    if (model != null || temperature != null) {
      out[k] = {
        ...(model != null ? { model } : {}),
        ...(temperature != null ? { temperature } : {}),
      };
    }
  }
  const expertsRaw = parsed.experts;
  if (isPlainObject(expertsRaw)) {
    const experts: Record<string, { model?: string; temperature?: number }> = {};
    for (const [name, cfg] of Object.entries(expertsRaw)) {
      if (!isPlainObject(cfg)) continue;
      const model = readOverride(cfg, "model");
      const temperature = readOverride(cfg, "temperature");
      if (model != null || temperature != null) {
        experts[name] = {
          ...(model != null ? { model } : {}),
          ...(temperature != null ? { temperature } : {}),
        };
      }
    }
    if (Object.keys(experts).length > 0) out.experts = experts;
  }
  return { overrides: out, parseError: null };
}

export function settingsFromOverrides(overrides: AgentOverrides): AgentSettings {
  const out: AgentSettings = {
    walkthrough: {
      model: overrides.walkthrough?.model ?? null,
      temperature: overrides.walkthrough?.temperature ?? null,
    },
    narrator: {
      model: overrides.narrator?.model ?? null,
      temperature: overrides.narrator?.temperature ?? null,
    },
    ste_polisher: {
      model: overrides.ste_polisher?.model ?? null,
      temperature: overrides.ste_polisher?.temperature ?? null,
    },
    experts: {},
  };
  for (const [name, cfg] of Object.entries(overrides.experts || {})) {
    out.experts[name] = {
      model: cfg.model ?? null,
      temperature: cfg.temperature ?? null,
    };
  }
  return out;
}

// Load the agent overrides from the runner-config ConfigMap.
// Resolves the file via the rtk adapter when present (mirrors
// how lens bodies are loaded) and falls back to raw fs.readFile.
// Returns the merged settings object the call sites read. Boot-log
// contract (missing / read-failed / parse-failed / loaded) lives
// in the file header above — keep that one in sync if the routing
// changes.
//
// `env` defaults to `process.env`. Pass an explicit fixture from
// tests so the test never reaches into the real environment.
// Env-derived overrides win over agents.yaml values, so the
// local-run .env.local file is the highest-precedence source
// (it overrides both the K8s ConfigMap and `OPENROUTER_MODEL`).
// The env keys recognised are:
//   BOOP_AGENT_WALKTHROUGH_MODEL      BOOP_AGENT_WALKTHROUGH_TEMPERATURE
//   BOOP_AGENT_NARRATOR_MODEL         BOOP_AGENT_NARRATOR_TEMPERATURE
//   BOOP_AGENT_STE_POLISHER_MODEL     BOOP_AGENT_STE_POLISHER_TEMPERATURE
//   BOOP_AGENT_EXPERT_<NAME>_MODEL    BOOP_AGENT_EXPERT_<NAME>_TEMPERATURE
// where <NAME> is the expert name with dashes turned into
// underscores and uppercased (e.g. `regression-hunter` →
// `BOOP_AGENT_EXPERT_REGRESSION_HUNTER_MODEL`).
export async function loadAgentSettings(
  ctx: Ctx,
  deps: Deps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentSettings> {
  const cfgSrc = deps.paths?.configSrc || ctx.configSrc;
  const path = `${cfgSrc}/skills/boop/${AGENTS_FILE}`;
  const reader: (p: string) => Promise<string> =
    deps.rtk && typeof deps.rtk.readFile === "function"
      ? async (p: string) => deps.rtk!.readFile(p, "utf8")
      : async (p: string) => {
          const data = await deps.fs.readFile(p, "utf8");
          return typeof data === "string" ? data : data.toString("utf8");
        };
  let raw: string | null = null;
  try {
    raw = await reader(path);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "ENOENT") {
      deps.errlog?.("agents_config", "load failed", {
        path,
        present: false,
        reason: "read-failed",
        err: String(err instanceof Error ? err.message : err),
      });
      // A read failure is a true error; env overrides still
      // apply, but the boot log line is the errlog above, not
      // an INFO "loaded" line. The existing read-failed test
      // pins this distinction.
      return applyEnvOverrides(DEFAULT_SETTINGS, env);
    }
    // ENOENT is a deliberate boot state — operators may not
    // have staged the file. One INFO "loaded" line carries the
    // env-override count alongside the missing-file signal so
    // an operator chasing "why is my env var winning?" sees
    // both answers in one line.
    const merged = applyEnvOverrides(DEFAULT_SETTINGS, env);
    return logLoaded(deps, path, merged, DEFAULT_SETTINGS, /* fromFile */ false, /* reason */ "missing", ctx);
  }
  const cleaned = stripFrontmatter(raw || "").trim();
  const { overrides, parseError } = parseOverrides(cleaned);
  const fileSettings = settingsFromOverrides(overrides);
  if (parseError) {
    deps.errlog?.("agents_config", "load failed", {
      path,
      present: true,
      reason: "parse-failed",
      walkthrough: fileSettings.walkthrough.model ? "custom" : "default",
      narrator: fileSettings.narrator.model ? "custom" : "default",
      ste_polisher: fileSettings.ste_polisher.model ? "custom" : "default",
      expertCount: Object.keys(fileSettings.experts).length,
    });
    // Even when the file is unparseable, env overrides still
    // take effect (a misconfigured YAML must not silently lose
    // the operator's per-call-site env tuning). The existing
    // parse-failed test pins that this path emits an errlog
    // line and no INFO "loaded" line.
    return applyEnvOverrides(fileSettings, env);
  }
  const merged = applyEnvOverrides(fileSettings, env);
  return logLoaded(deps, path, merged, fileSettings, /* fromFile */ true, /* reason */ "loaded", ctx);
}

// logLoaded emits the single boot "loaded" log line on the INFO
// channel. Pulled out of `loadAgentSettings` so the env-override
// accounting lives next to the YAML-load accounting and the two
// paths cannot diverge on log shape. `reason` is "loaded" for
// the success path and "missing" for the ENOENT boot state;
// read-failed and parse-failed do not call this helper (they
// route through errlog instead).
function logLoaded(
  deps: Deps,
  path: string,
  merged: AgentSettings,
  fileSettings: AgentSettings,
  fromFile: boolean,
  reason: "loaded" | "missing",
  ctx: Ctx,
): AgentSettings {
  const envOverrideCount = countEnvOverrides(merged, fileSettings);
  deps.log?.("agents_config", "loaded", {
    path,
    present: fromFile,
    reason,
    walkthrough: merged.walkthrough.model ? "custom" : "default",
    narrator: merged.narrator.model ? "custom" : "default",
    ste_polisher: merged.ste_polisher.model ? "custom" : "default",
    expertCount: Object.keys(merged.experts).length,
    envOverrides: envOverrideCount,
  });
  // Cross-provider warning. The walkthrough's prose is consumed
  // verbatim by the experts and the narrator; routing the
  // walkthrough and the narrator to different providers
  // introduces a cross-model seam — the narrator has to do
  // cross-family restatement of the walkthrough, and a tool-use
  // walkthrough that emits a refusal-style apology (the 2026-08-28
  // qubitquilt/boop#214 failure shape) compounds the seam. The
  // detector resolves each role's effective model against
  // `ctx.openrouterModel` (the same fallback the call sites use),
  // then checks whether the providers disagree. Operator intent
  // (deliberate A/B routing) is preserved exactly — we just log
  // once so the seam is observable on the dashboard instead of
  // being a surprise at run-time.
  detectCrossProviderRouting(deps, merged, ctx);
  return merged;
}

// modelProvider extracts the provider prefix from a model id
// (`deepseek/deepseek-v4-flash-0731` → "deepseek",
// `minimax/minimax-m3` → "minimax"). The slash is OpenRouter's
// canonical provider/model separator; a model id without a slash
// is treated as its own provider (e.g. `gpt-4` → "gpt-4"). The
// function is intentionally narrow — only used for the cross-
// provider routing warning, not for any routing decision.
function modelProvider(model: string | null | undefined): string | null {
  if (!model || typeof model !== "string") return null;
  const slash = model.indexOf("/");
  if (slash <= 0) return null;
  return model.slice(0, slash).toLowerCase();
}

// detectCrossProviderRouting walks the merged settings and
// logs a one-line warning when two roles that share context
// resolve to different providers. The roles that share context
// are walkthrough + narrator (walkthrough prose flows into the
// narrator prompt). The detector resolves each role against
// ctx.openrouterModel via the same fallback the call sites use
// (`pickModel`) so the warning reflects the model the SDK
// actually sees at run time, not the merged-settings shape.
//
// Expert mismatches are intentionally NOT warned — experts run
// in parallel and produce independent findings, so the
// cross-model seam does not apply. The ste-polisher routes
// separately too; it polishes its own draft and never reads
// another role's output, so it is also excluded.
function detectCrossProviderRouting(
  deps: Deps,
  merged: AgentSettings,
  ctx: Ctx,
): void {
  // Use the same resolution path the call sites use: pickModel
  // walks role → settings → ctx.openrouterModel. Mirroring it
  // here means the warning reflects the effective model at
  // run time, not the inline "settings.walkthrough.model"
  // which may be null.
  const walkthroughModel = pickModel(merged, "walkthrough", ctx);
  const narratorModel = pickModel(merged, "narrator", ctx);
  // Strip the openrouter/ prefix before extracting the
  // provider. ctx.openrouterModel is allowed to carry the
  // `openrouter/<id>` form (some operators + the receiver
  // forward it); without this strip, every walkthrough falls
  // into the `openrouter` provider and the warning never fires
  // for cross-provider routing.
  const walkthroughProvider = modelProvider(stripProviderPrefix(walkthroughModel));
  const narratorProvider = modelProvider(stripProviderPrefix(narratorModel));
  if (
    walkthroughProvider &&
    narratorProvider &&
    walkthroughProvider !== narratorProvider
  ) {
    deps.log?.("agents_config", "cross-provider routing detected", {
      walkthrough_provider: walkthroughProvider,
      walkthrough_model: stripProviderPrefix(walkthroughModel),
      narrator_provider: narratorProvider,
      narrator_model: stripProviderPrefix(narratorModel),
      hint:
        "walkthrough prose flows into the narrator prompt verbatim; " +
        "a cross-provider seam (e.g. deepseek/* → z-ai/*) can produce " +
        "tool-use failures that compound into parse failures (the " +
        "2026-08-28 qubitquilt/boop#214 incident). Consider routing " +
        "both roles to the same provider family. Set BOOP_AGENT_NARRATOR_MODEL " +
        "to the walkthrough model to silence this warning.",
    });
  }
}

// stripProviderPrefix drops the leading `openrouter/` from a
// model id when present. It is the detector-side equivalent of
// `stripOpenRouterPrefix` in openrouter.ts; importing that
// helper would create a circular dep, so the detector keeps its
// own copy. The set of prefixes is intentionally narrow —
// anything beyond `openrouter/` would be a real OpenRouter id
// and we must not strip it.
function stripProviderPrefix(model: string | null | undefined): string | null {
  if (!model || typeof model !== "string") return null;
  if (model.startsWith("openrouter/")) return model.slice("openrouter/".length);
  return model;
}

// pickModel: resolve an agent's model — explicit override wins,
// otherwise ctx.openrouterModel. Strips the openrouter/ prefix
// the same way the rest of the runner does.
export function pickModel(
  settings: AgentSettings,
  role: "walkthrough" | "narrator" | "ste_polisher",
  ctx: Ctx,
): string | null {
  const fromSettings = settings[role].model;
  if (fromSettings) return fromSettings;
  return ctx.openrouterModel || null;
}

export function pickExpertModel(
  settings: AgentSettings,
  name: string,
  ctx: Ctx,
): string | null {
  const fromSettings = settings.experts[name]?.model;
  if (fromSettings) return fromSettings;
  return ctx.openrouterModel || null;
}

export function pickTemperature(
  settings: AgentSettings,
  role: "walkthrough" | "narrator" | "ste_polisher",
): number | null {
  return settings[role].temperature;
}

export function pickExpertTemperature(
  settings: AgentSettings,
  name: string,
): number | null {
  return settings.experts[name]?.temperature ?? null;
}

export const _INTERNAL = { DEFAULT_SETTINGS, AGENTS_FILE, envKeyForExpert };

// --- env overrides -------------------------------------------------------
//
// BOOP_AGENT_<ROLE>_<FIELD> / BOOP_AGENT_EXPERT_<NAME>_<FIELD> env vars
// override the agents.yaml values. The env wins because .env.local is
// the operator's "I am running this locally, do not let the production
// mount dictate what model I'm calling" escape hatch — production runs
// in the K8s Job still see the ConfigMap values because the env vars
// are unset there. The two layers (YAML + env) compose, so an
// operator can keep the production routing in YAML and only override
// the one model they are testing.
//
// `<FIELD>` is `MODEL` or `TEMPERATURE`. `<ROLE>` is one of
// `WALKTHROUGH` / `NARRATOR` / `STE_POLISHER`. Expert names are
// uppercased and dashes turned into underscores (env vars cannot
// contain `-` on most shells).

const ENV_ROLES = ["walkthrough", "narrator", "ste_polisher"] as const;
type EnvRole = (typeof ENV_ROLES)[number];

function envKeyForExpert(name: string): string {
  return name.toUpperCase().replace(/-/g, "_");
}

function envModelKey(role: EnvRole): string {
  return `BOOP_AGENT_${role.toUpperCase()}_MODEL`;
}
function envTempKey(role: EnvRole): string {
  return `BOOP_AGENT_${role.toUpperCase()}_TEMPERATURE`;
}
function envExpertModelKey(name: string): string {
  return `BOOP_AGENT_EXPERT_${envKeyForExpert(name)}_MODEL`;
}
function envExpertTempKey(name: string): string {
  return `BOOP_AGENT_EXPERT_${envKeyForExpert(name)}_TEMPERATURE`;
}

export function applyEnvOverrides(
  settings: AgentSettings,
  env: NodeJS.ProcessEnv,
): AgentSettings {
  const out: AgentSettings = {
    walkthrough: { ...settings.walkthrough },
    narrator: { ...settings.narrator },
    ste_polisher: { ...settings.ste_polisher },
    experts: { ...settings.experts },
  };
  for (const role of ENV_ROLES) {
    const model = readEnvString(env[envModelKey(role)]);
    if (model != null) {
      out[role].model = model;
    }
    const temp = readEnvNumber(env[envTempKey(role)]);
    if (temp != null) {
      out[role].temperature = temp;
    }
  }
  // Walk both the YAML-supplied expert keys AND any keys present
  // as env vars, so an operator can introduce a new expert via env
  // without first adding it to agents.yaml.
  const expertNames = new Set<string>([
    ...Object.keys(out.experts),
    ...Object.keys(env)
      .filter((k) => k.startsWith("BOOP_AGENT_EXPERT_"))
      .map((k) => envKeyToExpertName(k)),
  ]);
  for (const name of expertNames) {
    const existing = out.experts[name] || { model: null, temperature: null };
    const model = readEnvString(env[envExpertModelKey(name)]);
    const temp = readEnvNumber(env[envExpertTempKey(name)]);
    if (model != null || temp != null) {
      out.experts[name] = {
        model: model != null ? model : existing.model,
        temperature: temp != null ? temp : existing.temperature,
      };
    }
  }
  return out;
}

// envKeyToExpertName reverses envKeyForExpert: takes a full env var
// like "BOOP_AGENT_EXPERT_REGRESSION_HUNTER_MODEL" and returns
// "regression-hunter". The split is on the underscore; the last
// segment is the field (model/temperature) and must be stripped.
function envKeyToExpertName(envKey: string): string {
  const parts = envKey.split("_");
  // Drop the trailing _MODEL / _TEMPERATURE suffix.
  const last = parts[parts.length - 1];
  if (last !== "MODEL" && last !== "TEMPERATURE") return "";
  const stem = parts.slice(0, -1).join("_");
  // Strip the BOOP_AGENT_EXPERT_ prefix.
  const prefix = "BOOP_AGENT_EXPERT_";
  if (!stem.startsWith(prefix)) return "";
  return stem.slice(prefix.length).toLowerCase().replace(/_/g, "-");
}

function readEnvString(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readEnvNumber(v: string | undefined): number | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (trimmed.length === 0) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n > 2) return null;
  return n;
}

// applyInlineModelsDoc merges the BOOP-30 per-tenant models
// document into the file + env settings. The receiver's PATCH
// validator (apps/receiver/internal/tenantconfig/fields.go)
// accepts an array of `{stage, ...}` entries — one per stage —
// and the runner's agents.yaml is the canonical stage schema:
//   - walkthrough / narrator / ste_polisher map to their
//     AgentSettings role;
//   - any other stage name is treated as a skill name and lands
//     in `experts` (the receiver accepts any stage name; a name
//     no dispatch selects is inert).
// A corrupt or wrong-shaped document returns null — the caller
// logs and keeps the file/env-derived settings. Model must be a
// non-empty string; temperature must be a number in [0, 2]
// (the same bounds readOverride enforces for agents.yaml).
export function applyInlineModelsDoc(
  settings: AgentSettings,
  raw: string | null | undefined,
): { settings: AgentSettings; entries: number } {
  const out: AgentSettings = {
    walkthrough: { ...settings.walkthrough },
    narrator: { ...settings.narrator },
    ste_polisher: { ...settings.ste_polisher },
    experts: { ...settings.experts },
  };
  if (typeof raw !== "string" || raw.trim() === "") {
    return { settings: out, entries: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { settings: out, entries: -1 };
  }
  if (!Array.isArray(parsed)) {
    return { settings: out, entries: -1 };
  }
  let applied = 0;
  for (const entry of parsed) {
    if (!isPlainObject(entry)) continue;
    const stage = typeof entry["stage"] === "string" ? entry["stage"] : "";
    if (!stage) continue;
    const model = readOverride(entry, "model");
    const temperature = readOverride(entry, "temperature");
    const target =
      stage === "walkthrough" || stage === "narrator" || stage === "ste_polisher"
        ? out[stage]
        : (out.experts[stage] ||= { model: null, temperature: null });
    if (model != null) {
      target.model = model;
      applied += 1;
    }
    if (temperature != null) {
      target.temperature = temperature;
      applied += 1;
    }
  }
  return { settings: out, entries: applied };
}

// countEnvOverrides is a small diff between `merged` and the file-only
// settings — it returns the number of (role, field) pairs that the
// env layer changed. Surfaced on the boot "loaded" log line so an
// operator chasing "why is my local model not winning?" sees the
// answer without reading the per-call SDK arguments.
function countEnvOverrides(
  merged: AgentSettings,
  fileSettings: AgentSettings,
): number {
  let n = 0;
  for (const role of ENV_ROLES) {
    if (merged[role].model !== fileSettings[role].model) n++;
    if (merged[role].temperature !== fileSettings[role].temperature) n++;
  }
  const names = new Set<string>([
    ...Object.keys(merged.experts),
    ...Object.keys(fileSettings.experts),
  ]);
  for (const name of names) {
    const m = merged.experts[name] || { model: null, temperature: null };
    const f = fileSettings.experts[name] || { model: null, temperature: null };
    if (m.model !== f.model) n++;
    if (m.temperature !== f.temperature) n++;
  }
  return n;
}

// BOOP-309: the diff-size routing bands.
//
// The bands live here, with the other model configuration, because
// they are the same kind of decision: which model serves a review.
// The table is env-supplied (`BOOP_MODEL_ROUTING_JSON`) and there
// is no default: the model catalogue is a deployment choice, and a
// hard-coded model id in the runner would put it there.
//
// Absent, empty, or malformed table = no routing. The run keeps the
// model it was configured with, and nothing is logged as a routing
// decision — there was no decision.
export function routingBandsFromEnv(
  env: Record<string, string | undefined> | null | undefined,
): RoutingTable | null {
  return parseRoutingBands(env?.BOOP_MODEL_ROUTING_JSON);
}