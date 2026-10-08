import type { Page } from "@playwright/test";

/**
 * Console error collection.
 *
 * There is deliberately NO page.route() API mocking in this file.
 * Both consoles fetch the receiver two ways — the browser through the
 * same-origin /api rewrite, and the RSC layer directly during SSR —
 * and page.route() only covers the first. A second mock layer just
 * shadows the real one and 404s whatever it forgot.
 *
 * All receiver fixtures live in e2e/mock-receiver.mjs, which answers
 * both paths.
 */

/**
 * Collect console errors and uncaught exceptions. Filters the noise a
 * Next dev server always emits (favicon, aborted prefetches, the
 * DevTools nudge) so a real error is not lost in it.
 */
export function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const t = msg.text();
    if (/favicon|ERR_ABORTED|Download the React DevTools/i.test(t)) return;
    errors.push(t);
  });
  page.on("pageerror", (err) => errors.push(String(err)));
  return errors;
}