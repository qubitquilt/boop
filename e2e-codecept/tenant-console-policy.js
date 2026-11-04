// Observed 2026-11-04 with Playwright 1.64.1 / Chromium 156.0.8078.4:
// a local HTTP server answered the review POST with 409 JSON. The original
// capture log was not retained; the duplicate-trigger browser scenario
// checks this copied text against actual console events on every run.
export const expectedChromium409 =
  "Failed to load resource: the server responded with a status of 409 (Conflict)";

export const chromium409Pattern = `^${RegExp.escape(expectedChromium409)}$`;

/**
 * Wait for the expected text, rejecting on timeout with the collected errors.
 * This checks wording only, not attribution to a particular request.
 * @param {string[]} resourceErrors The live mutable array filled by the
 *   console listener. Pass that same array, not a snapshot or filtered copy:
 *   later events must remain visible to each poll.
 * @param {{ timeoutMs?: number }} options Maximum wait in milliseconds.
 * @returns {Promise<void>} Resolves on a match; rejects if the bound expires.
 */
export async function waitForChromium409(resourceErrors, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!resourceErrors.includes(expectedChromium409)) {
    if (Date.now() >= deadline) {
      throw new Error(`Missing Chromium 409 console message: ${JSON.stringify(resourceErrors)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
