// OpenRouter app identity and broadcast session id.
//
// The Decisions API (lib/decisions/client.ts) still speaks the
// OpenRouter alpha endpoint, so it keeps sending the BoopPr identity
// headers and a capped session id. Model calls go through the OpenCode
// host and carry the same identity as provider headers instead.

export function broadcastSessionId(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return [...value].slice(0, 256).join("");
}

export function buildAppIdentity(env: Record<string, string | undefined>): {
  httpReferer?: string;
  appTitle?: string;
  appCategories?: string;
} {
  const out: { httpReferer?: string; appTitle?: string; appCategories?: string } = {};
  if (typeof env.OPENROUTER_HTTP_REFERER === "string" && env.OPENROUTER_HTTP_REFERER !== "") {
    out.httpReferer = env.OPENROUTER_HTTP_REFERER;
  }
  if (typeof env.OPENROUTER_APP_TITLE === "string" && env.OPENROUTER_APP_TITLE !== "") {
    out.appTitle = env.OPENROUTER_APP_TITLE;
  }
  if (typeof env.OPENROUTER_APP_CATEGORIES === "string" && env.OPENROUTER_APP_CATEGORIES !== "") {
    out.appCategories = env.OPENROUTER_APP_CATEGORIES;
  }
  return out;
}
