// Process-wide OpenCode host for model calls.
//
// The host is expensive to build, so one instance serves every call in
// a Job. Its working location is a scratch directory outside the review
// clone: no project config, AGENTS.md, or plugin from the PR is ever
// discovered. Provider and credential come from the Job env, so the
// same runner can point at OpenRouter or OpenCode.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SessionRegistry, createHost, type Host } from "../opencode/host.ts";
import { buildAppIdentity } from "./identity.ts";
import { requireProviderKey, selectedProviderID } from "./provider.ts";

export type ProviderConfig = {
  providerID: string;
  apiKey: string;
  baseURL?: string;
  model?: string;
  protocol?: string;
  label: string;
};

export type Engine = {
  host: Host;
  registry: SessionRegistry;
  provider: ProviderConfig;
  locationDirectory: string;
};

export function resolveProvider(env: Record<string, string | undefined>): ProviderConfig {
  const providerID = selectedProviderID(env);
  const baseURL = (env.BOOP_LLM_BASE_URL ?? "").trim() || undefined;
  // A custom endpoint may legitimately have no key; its mounted profile
  // is the configuration signal.
  const apiKey = requireProviderKey(env, providerID, providerID === "custom");
  return {
    providerID,
    apiKey,
    baseURL,
    model: (env.OPENROUTER_MODEL ?? "").trim() || undefined,
    protocol: (env.BOOP_LLM_PROTOCOL ?? "").trim() || undefined,
    label: providerID === "openrouter" ? "OpenRouter" : providerID === "opencode" ? "OpenCode" : providerID,
  };
}

let enginePromise: Promise<Engine> | null = null;
let engineKey = "";

function keyOf(provider: ProviderConfig, env: Record<string, string | undefined>): string {
  return [
    provider.providerID,
    provider.baseURL ?? "",
    provider.model ?? "",
    provider.protocol ?? "",
    provider.apiKey,
    env.BOOP_OPENCODE_DB ?? "",
    env.BOOP_OPENCODE_LOCATION ?? "",
  ].join("\u0000");
}

async function build(provider: ProviderConfig, env: Record<string, string | undefined>): Promise<Engine> {
  const locationDirectory =
    (env.BOOP_OPENCODE_LOCATION ?? "").trim() ||
    (await fs.mkdtemp(path.join(os.tmpdir(), "boop-opencode-")));
  await fs.mkdir(locationDirectory, { recursive: true });
  const databasePath =
    (env.BOOP_OPENCODE_DB ?? "").trim() || path.join(locationDirectory, "opencode.db");
  const registry = new SessionRegistry();
  const identity = buildAppIdentity(env);
  const headers: Record<string, string> = {};
  if (identity.httpReferer) headers["HTTP-Referer"] = identity.httpReferer;
  if (identity.appTitle) headers["X-Title"] = identity.appTitle;
  if (identity.appCategories) headers["X-OpenRouter-Categories"] = identity.appCategories;
  const host = await createHost({
    providerID: provider.providerID,
    apiKey: provider.apiKey,
    baseURL: provider.baseURL,
    model: provider.model,
    protocol: provider.protocol,
    headers,
    databasePath,
    locationDirectory,
    registry,
    onError: () => undefined,
  });
  return { host, registry, provider, locationDirectory };
}

/** The process host, built once. A different provider config rebuilds it. */
export function getEngine(env: Record<string, string | undefined>): Promise<Engine> {
  const provider = resolveProvider(env);
  const key = keyOf(provider, env);
  if (!enginePromise || engineKey !== key) {
    engineKey = key;
    enginePromise = build(provider, env);
  }
  return enginePromise;
}

/** Close the shared host, if one was built. Used by tests and shutdown. */
export async function closeEngine(): Promise<void> {
  const pending = enginePromise;
  enginePromise = null;
  engineKey = "";
  if (!pending) return;
  const engine = await pending.catch(() => null);
  await engine?.host.close().catch(() => undefined);
}
