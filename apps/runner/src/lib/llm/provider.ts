// Provider selection helpers shared by the host, the handshake, the
// Decisions gate, and the retrospective path. No imports: safe to use
// from any module without a cycle.

/** The provider a run calls. Unset means OpenRouter. */
export function selectedProviderID(env: Record<string, string | undefined>): string {
  return (env.BOOP_LLM_PROVIDER ?? "").trim() || "openrouter";
}

/** The env var that holds the credential for a provider. */
export function credentialEnvName(providerID: string): string {
  if (providerID === "openrouter") return "OPENROUTER_API_KEY";
  if (providerID === "opencode") return "OPENCODE_API_KEY";
  return "BOOP_LLM_API_KEY";
}
