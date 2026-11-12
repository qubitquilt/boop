import { credentialEnvName } from "./provider.ts";
import { readSecretFile } from "../security.ts";
import type { FsLike } from "../../types.ts";

// The tenant provider profile the receiver mounts for a Job.
//
// Shape (written by the receiver, never generated from env):
//   { "provider": "openrouter" | "opencode" | "custom",
//     "model": "<provider model id>",
//     "base_url"?: "https://…",
//     "protocol"?: "openai-compatible" | "anthropic-compatible" }
//
// The key is a sibling file (`BOOP_PROVIDER_KEY_PATH`), read through
// readSecretFile so its 0400 mount errors keep the usual labels.

export type ProviderProfile = {
  provider: string;
  model: string;
  baseUrl?: string;
  protocol?: string;
};

const PROVIDERS = new Set(["openrouter", "opencode", "custom"]);
const PROTOCOLS = new Set(["openai-compatible", "anthropic-compatible"]);

export function parseProviderProfile(raw: string): ProviderProfile {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("provider config is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("provider config must be an object");
  }
  const v = value as Record<string, unknown>;
  const provider = typeof v.provider === "string" ? v.provider.trim() : "";
  const model = typeof v.model === "string" ? v.model.trim() : "";
  if (!PROVIDERS.has(provider)) {
    throw new Error(`provider config has an unsupported provider: ${provider || "(empty)"}`);
  }
  if (!model) {
    throw new Error("provider config has no model");
  }
  const baseUrl = typeof v.base_url === "string" ? v.base_url.trim() : "";
  const protocol = typeof v.protocol === "string" ? v.protocol.trim() : "";
  if (protocol && !PROTOCOLS.has(protocol)) {
    throw new Error(`provider config has an unsupported protocol: ${protocol}`);
  }
  return {
    provider,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(protocol ? { protocol } : {}),
  };
}
export type AppliedProviderProfile = {
  provider: string;
  model: string;
  key: string;
};

/**
 * Load and apply the mounted tenant profile to the run env. Returns null
 * when the Job carries no profile (the legacy platform/BYOK path). A
 * mounted profile that cannot be read, parsed, or keyed fails closed.
 */
export async function applyProviderProfile(args: {
  env: Record<string, string | undefined>;
  fs: Pick<FsLike, "readFile">;
}): Promise<AppliedProviderProfile | null> {
  const { env, fs } = args;
  const configPath = (env.BOOP_PROVIDER_CONFIG_PATH ?? "").trim();
  if (!configPath) return null;
  let raw: string;
  try {
    raw = String(await fs.readFile(configPath, "utf8"));
  } catch (err) {
    throw new Error(
      `read provider config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const profile = parseProviderProfile(raw);
  env.BOOP_LLM_PROVIDER = profile.provider;
  env.OPENROUTER_MODEL = profile.model;
  if (profile.baseUrl) env.BOOP_LLM_BASE_URL = profile.baseUrl;
  else delete env.BOOP_LLM_BASE_URL;
  if (profile.protocol) env.BOOP_LLM_PROTOCOL = profile.protocol;
  else delete env.BOOP_LLM_PROTOCOL;

  const keyPath = (env.BOOP_PROVIDER_KEY_PATH ?? "").trim();
  let key = "";
  if (keyPath) {
    key = await readSecretFile(credentialEnvName(profile.provider), keyPath, fs);
  }
  if (!key && profile.provider !== "custom") {
    throw new Error(`${credentialEnvName(profile.provider)} is not set for the mounted provider profile`);
  }
  if (key) env[credentialEnvName(profile.provider)] = key;
  return { provider: profile.provider, model: profile.model, key };
}
