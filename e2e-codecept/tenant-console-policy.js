// Observed 2026-11-04 with Playwright 1.64.1 / Chromium 156.0.8078.4:
// a local HTTP server answered the review POST with 409 JSON. The original
// capture log was not retained; the duplicate-trigger browser scenario
// checks this copied text against actual console events on every run.
export const observedChromium409 =
  "Failed to load resource: the server responded with a status of 409 (Conflict)";

// Console delivery can trail the duplicate UI update. Wait within a bound
// for the wording, without claiming attribution to a particular request.
export async function waitForChromium409(resourceErrors, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!resourceErrors.includes(observedChromium409)) {
    if (Date.now() >= deadline) {
      throw new Error(`Missing Chromium 409 console message: ${JSON.stringify(resourceErrors)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
