/**
 * Classify an authenticated warm-up response. Returns the landed path
 * when the minted cookie did not authenticate, or null when it did.
 *
 * `endsWith("/login")`, not `=== "/login"`: a middleware drift to a
 * scoped login (/t/<slug>/login) is still an unauthenticated landing.
 * Lives here, not in support.js, so `warm-up.test.mjs` can load without
 * the JWT helper graph.
 */
export function unauthenticatedWarmUpLanding(status, finalUrl) {
  const landed = new URL(finalUrl).pathname;
  if (status === 401 || status === 403 || landed.endsWith("/login")) {
    return landed;
  }
  return null;
}

/**
 * Warm every target, then fail once with the complete miss list.
 *
 * A transport miss used to `continue` before the authenticated-landing
 * verdict, so a port drift or a cold compile could skip the cookie and
 * claims assertion. An auth miss used to throw in place, aborting the
 * remaining warm-ups. Both are recorded; the loop always finishes.
 *
 * `fetchImpl` is injectable so node:test can pin both branches without a
 * server.
 */
export async function warmUpTargets(
  targets,
  { fetchImpl = fetch, timeoutMs = 20000 } = {},
) {
  const misses = [];
  for (const [url, cookie] of targets) {
    let res;
    try {
      res = await fetchImpl(url, {
        ...(cookie ? { headers: { cookie } } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      misses.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    try {
      if (cookie) {
        const landed = unauthenticatedWarmUpLanding(res.status, res.url);
        if (landed !== null) {
          misses.push(
            `${url}: not authenticated (status ${res.status}, landed ${landed}); check the session secret and claims`,
          );
        }
      }
    } finally {
      // Consume/cancel the body: an unread body leaves the socket open.
      try {
        await res.body?.cancel?.();
      } catch {
        // best-effort cleanup; the miss verdict is already recorded
      }
    }
  }
  if (misses.length) {
    throw new Error(
      `warm-up missed ${misses.length} target(s):\n${misses.join("\n")}`,
    );
  }
}