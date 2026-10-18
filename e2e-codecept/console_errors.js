import Helper from "@codeceptjs/helper";

/**
 * Console-error collection — the CodeceptJS stand-in for the Playwright
 * suite's `collectPageErrors`.
 *
 * The framework has no direct `page.on('console')` equivalent, so this
 * helper attaches to the Playwright helper's page in `_before` (which
 * runs after Playwright's own `_before`, when the fresh per-test page
 * exists) and buffers real errors. A scenario opts in by calling
 * `I.seeNoConsoleErrors()` at the end.
 *
 * The noise filter mirrors e2e/lib/console.ts: Next's dev server always
 * emits favicon and aborted-prefetch noise, and the DevTools nudge is
 * not a page error.
 */

const DEFAULT_NOISE = [
  /favicon/i,
  /ERR_ABORTED/,
  /Download the React DevTools/i,
];

export default class ConsoleErrors extends Helper {
  _before(test) {
    this._errors = [];
    this._attached = false;
    this._attach();
    void test;
  }

  _attach() {
    const page = this.helpers?.Playwright?.page;
    if (!page || this._attached) return;
    this._attached = true;
    this._onConsole = (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (DEFAULT_NOISE.some((r) => r.test(text))) return;
      // Push the error at once so a later `seeNoConsoleErrors` cannot
      // miss it; enrich with React's extra diff arguments when they
      // resolve.
      const entry = { text, extra: "" };
      this._errors.push(entry);
      void (async () => {
        try {
          const values = await Promise.all(
            msg.args().map((a) => a.jsonValue().catch(() => null)),
          );
          entry.extra = values
            .filter((v) => typeof v === "string" && v !== text)
            .join("\n");
        } catch {
          // serialization is best-effort
        }
      })();
    };
    this._onPageError = (err) => {
      this._errors.push(String(err));
    };
    page.on("console", this._onConsole);
    page.on("pageerror", this._onPageError);
  }

  /**
   * Fail the test when the page logged an unexpected console error.
   *
   * @param {...string} extra additional regex patterns to tolerate, for
   *   tests that deliberately provoke a console error (a 404 presign, a
   *   500 SSE stream). Same shape as the Playwright suite's ad-hoc filters.
   */
  seeNoConsoleErrors(...extra) {
    this._attach();
    const noise = [...DEFAULT_NOISE, ...extra.map((p) => new RegExp(p))];
    const unexpected = (this._errors ?? [])
      .map((e) => (typeof e === "string" ? { text: e, extra: "" } : e))
      .filter((e) => !noise.some((r) => r.test(e.text)))
      .map((e) => (e.extra ? `${e.text}\n${e.extra}` : e.text));
    if (unexpected.length) {
      throw new Error(`Unexpected console errors:\n${unexpected.join("\n")}`);
    }
  }
}
