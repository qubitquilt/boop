// Preflight status for `bun run review`.
//
// Two questions answered before the first LLM call is paid for:
//
//   1. Are the necessary keys / files there?
//      - OPENROUTER_API_KEY (the runner reads the staged file,
//        but the env var is what stages it)
//      - the skill mount (SKILL.md — the runner's sniff stage
//        aborts without it)
//      - agents.yaml (optional; missing = defaults)
//
//   2. What model + temperature does each call site resolve to,
//      and where did the value come from?
//
// Model resolution reuses loadAgentSettings — the exact loader
// the runner uses mid-pipeline — so the table cannot drift from
// what the run actually does. Source attribution (env >
// agents.yaml > default) is derived by resolving the same layers
// independently and comparing.

import fs from "node:fs/promises";
import path from "node:path";

import {
  loadAgentSettings,
  applyEnvOverrides,
  _INTERNAL,
  type AgentSettings,
} from "../src/lib/agents_config.ts";
import { SKILL_NAMES } from "../src/lib/experts/registry.ts";
import type { Ctx, Deps } from "../src/types.ts";

export type ConfigSource = "env" | "agents.yaml" | "default";

export type StatusRow = {
  site: string;
  model: string | null;
  modelSource: ConfigSource;
  temperature: number | null;
  temperatureSource: ConfigSource;
};

export type KeyRow = {
  name: string;
  ok: boolean;
  detail: string;
};

export type PreflightStatus = {
  keys: KeyRow[];
  agentsFile: { present: boolean };
  modelRows: StatusRow[];
};

type Role = "walkthrough" | "narrator" | "ste_polisher";
const ROLES: Role[] = ["walkthrough", "narrator", "ste_polisher"];

// Attribution: the env-only resolution contains DEFAULT_SETTINGS +
// env, so any field it populated comes from env. Everything else
// populated in the merged settings came from agents.yaml. Fields
// null in both fall through to ctx.openrouterModel (the global
// default) or the model's own default temperature.
function sourceFor<T>(
  merged: T | null | undefined,
  envOnly: T | null | undefined,
): ConfigSource {
  if (envOnly != null && merged === envOnly) return "env";
  if (merged != null) return "agents.yaml";
  return "default";
}

function rowFor(
  site: string,
  merged: { model: string | null; temperature: number | null },
  envOnly: { model: string | null; temperature: number | null },
  globalModel: string,
): StatusRow {
  return {
    site,
    model: merged.model ?? globalModel,
    modelSource: merged.model ? sourceFor(merged.model, envOnly.model) : "default",
    temperature: merged.temperature,
    temperatureSource: merged.temperature != null
      ? sourceFor(merged.temperature, envOnly.temperature)
      : "default",
  };
}

export async function collectPreflight(opts: {
  configSrc: string;
  env: NodeJS.ProcessEnv;
  globalModel: string;
}): Promise<PreflightStatus> {
  const { configSrc, env, globalModel } = opts;

  const agentsYamlPath = path.join(configSrc, "skills", "boop", "agents.yaml");
  let agentsPresent = false;
  try {
    await fs.access(agentsYamlPath);
    agentsPresent = true;
  } catch {
    agentsPresent = false;
  }

  const skillMdOk = await fs
    .access(path.join(configSrc, "skills", "boop", "SKILL.md"))
    .then(() => true)
    .catch(() => false);

  // Resolve through the real loader (file + env merge, with the
  // runner's own missing/parse-failure semantics).
  const ctx = {
    configSrc,
    openrouterModel: globalModel,
  } as Ctx;
  const deps = { fs } as unknown as Deps;
  const merged = await loadAgentSettings(ctx, deps, env);

  // env layer alone (defaults + env) for source attribution.
  const envOnly = applyEnvOverrides(_INTERNAL.DEFAULT_SETTINGS, env);

  const modelRows: StatusRow[] = [];
  for (const role of ROLES) {
    modelRows.push(rowFor(role, merged[role], envOnly[role], globalModel));
  }
  // The expert pool: registry names first (stable order), then
  // any env-introduced expert keys the loader picked up.
  const expertNames = [
    ...SKILL_NAMES,
    ...Object.keys(merged.experts).filter((n) => !n || !SKILL_NAMES.includes(n)),
  ];
  const seen = new Set<string>();
  for (const name of expertNames) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    modelRows.push(
      rowFor(
        `expert:${name}`,
        merged.experts[name] ?? { model: null, temperature: null },
        envOnly.experts[name] ?? { model: null, temperature: null },
        globalModel,
      ),
    );
  }
  // The classifier is deliberately not overridable per-agent
  // (classify.ts) — informational row.
  modelRows.push({
    site: "classifier",
    model: globalModel,
    modelSource: "default",
    temperature: null,
    temperatureSource: "default",
  });

  const keys: KeyRow[] = [
    {
      name: "OPENROUTER_API_KEY",
      ok: !!env.OPENROUTER_API_KEY,
      detail: env.OPENROUTER_API_KEY ? "set" : "MISSING — required",
    },
    {
      name: "skill mount (SKILL.md)",
      ok: skillMdOk,
      detail: skillMdOk
        ? path.join(configSrc, "skills", "boop", "SKILL.md")
        : `missing at ${configSrc}/skills/boop/SKILL.md`,
    },
    {
      name: "agents.yaml",
      ok: true, // optional file — never a failure
      detail: agentsPresent
        ? agentsYamlPath
        : `optional; absent at ${agentsYamlPath} — every site falls through to the global model`,
    },
    {
      name: "agent tools",
      ok: true,
      detail: env.BOOP_TOOLS_ENABLED === "0" ? "disabled (BOOP_TOOLS_ENABLED=0)" : "enabled",
    },
  ];

  return { keys, agentsFile: { present: agentsPresent }, modelRows };
}

// Format for the console: "  <site>  <model> (<source>)  temp=<t|model default> (<source>)"
export function formatPreflight(status: PreflightStatus): string[] {
  const lines: string[] = [];
  for (const k of status.keys) {
    lines.push(`${k.ok ? "ok" : "FAIL"}  ${k.name}: ${k.detail}`);
  }
  lines.push("resolved models (source: env > agents.yaml > default):");
  const width = Math.max(...status.modelRows.map((r) => r.site.length));
  for (const r of status.modelRows) {
    const site = r.site.padEnd(width);
    const temp = r.temperature != null
      ? `${r.temperature} (${r.temperatureSource})`
      : `model default`;
    lines.push(`  ${site}  ${r.model ?? "(unset)"} (${r.modelSource})  temp=${temp}`);
  }
  return lines;
}

// The scope gate: does the staged diff range cover the PR?
//
// `localFiles` is how many files the staged range actually
// touches. `githubFiles` is how many the PR changes, straight
// from the API — the ground truth. A range that reaches far past
// it means the review is not looking at the PR: the runner falls
// back to a two-dot range when the merge base is unresolvable, and
// that fallback compares two trees, widening the scope to
// everything that differs between the two tips. On 2026-10-21 a
// 14-file PR was reviewed as 10,801 files.
//
// The tolerance is 2x because the local count is taken with
// --no-renames, which counts a renamed file twice (delete + add)
// where GitHub counts it once. A correct range is therefore at
// most 2x the PR's count, and the comparison is strict, so an
// all-renames PR still passes.
//
// An unknown GitHub count (the API did not return one) is not a
// mismatch: there is nothing to compare against.
export function scopeMismatch(
  localFiles: number,
  githubFiles: number | null | undefined,
): boolean {
  if (typeof githubFiles !== "number" || !Number.isFinite(githubFiles)) return false;
  if (githubFiles <= 0) return false;
  return localFiles > githubFiles * 2;
}
