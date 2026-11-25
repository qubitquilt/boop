// Build-time stub for the optional Claude Agent SDK.
//
// OpenCode's package graph imports this optional peer even when the
// review uses OpenRouter. The standalone `boop-review` binary supports
// the OpenRouter path only, so the local build replaces the optional
// peer with these named exports. Every export fails loudly if the
// unsupported Claude path is ever selected.

function unavailable(): never {
  throw new Error(
    "Claude Agent SDK is not bundled in boop-review; use the OpenRouter provider",
  );
}

export const query = unavailable;
export const deleteSession = unavailable;
export const forkSession = unavailable;
export const getSessionMessages = unavailable;
export const getSessionInfo = unavailable;

export default {};
