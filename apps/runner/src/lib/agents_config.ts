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
// Returns the merged settings object the call sites read.
//
// Boot-log contract. The runner has two log channels: `deps.log`
// (INFO) and `deps.errlog` (ERROR). The runner does not have a
// warn level — severity is dispatched at the call site, not via
// a `level` field in the extra payload. The function emits one
// log line per load outcome so the boot sequence is greppable
// on `stage="agents_config"`:
//
//   - file present + parseable   -> deps.log   msg="loaded"
//   - file missing (ENOENT)      -> deps.log   msg="loaded",
//                                              present: false
//   - file present + read failed -> deps.errlog msg="load failed",
//                                              reason: "read-failed"
//   - file present + unparseable -> deps.errlog msg="load failed",
//                                              reason: "parse-failed"
//
// The "loaded" line is intentionally one INFO line per boot so
// operators can confirm the ConfigMap mount without scanning
// stderr; failure paths go through errlog so they surface on
// the dashboard's boot-error panel without needing the ingester
// to inspect a nested `level` field.
export async function loadAgentSettings(
  ctx: Ctx,
  deps: Deps,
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
    } else {
      deps.log?.("agents_config", "loaded", {
        path,
        present: false,
        reason: "missing",
      });
    }
    return DEFAULT_SETTINGS;
  }
  const cleaned = stripFrontmatter(raw || "").trim();
  const { overrides, parseError } = parseOverrides(cleaned);
  const settings = settingsFromOverrides(overrides);
  if (parseError) {
    deps.errlog?.("agents_config", "load failed", {
      path,
      present: true,
      reason: "parse-failed",
      walkthrough: settings.walkthrough.model ? "custom" : "default",
      narrator: settings.narrator.model ? "custom" : "default",
      ste_polisher: settings.ste_polisher.model ? "custom" : "default",
      expertCount: Object.keys(settings.experts).length,
    });
    return settings;
  }
  deps.log?.("agents_config", "loaded", {
    path,
    present: true,
    walkthrough: settings.walkthrough.model ? "custom" : "default",
    narrator: settings.narrator.model ? "custom" : "default",
    ste_polisher: settings.ste_polisher.model ? "custom" : "default",
    expertCount: Object.keys(settings.experts).length,
  });
  return settings;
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

export const _INTERNAL = { DEFAULT_SETTINGS, AGENTS_FILE };