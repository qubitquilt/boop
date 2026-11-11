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