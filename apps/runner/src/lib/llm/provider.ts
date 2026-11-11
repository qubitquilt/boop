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

/**
 * The provider's credential from the env, or a throw naming the exact
 * variable. The handshake reads OpenRouter's key from its mounted file
 * instead, so it uses credentialEnvName directly; every other caller
 * shares this helper so the message cannot drift. `allowMissing` is for
 * a keyless custom endpoint, which is configured by its mounted profile.
 */
export function requireProviderKey(
  env: Record<string, string | undefined>,
  providerID: string,
  allowMissing = false,
): string {
  const varName = credentialEnvName(providerID);
  const key = env[varName];
  if (!key && !allowMissing) {
    throw new Error(`${varName} is not set (BOOP_LLM_PROVIDER=${providerID})`);
  }
  return key ?? "";
}
