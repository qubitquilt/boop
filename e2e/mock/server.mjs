/**
 * The mock receiver's HTTP server.
 *
 * Reads answer from the fixture route table in ./routes.mjs. Writes and
 * the few stateful reads (the live stream, the config failure switch)
 * live in ./handlers, checked first and in a fixed order.
 *
 * Both consoles reach the receiver two ways:
 *
 *   1. browser → `/api/*` same-origin rewrite → receiver
 *   2. server-side render → `BOOP_RECEIVER_URL` + `/api/*`
 *
 * Playwright's page.route() only covers (1); SSR needs a real listener,
 * which is why this is a server and not a request mock.
 */

import { createServer } from "node:http";

import { sendJSON } from "./http.mjs";
import { ROUTES } from "./routes.mjs";
import { adminWriteHandlers } from "./handlers/admin.mjs";
import { miscHandlers } from "./handlers/misc.mjs";
import { systemHandlers } from "./handlers/system.mjs";
import { tenantHandlers } from "./handlers/tenant.mjs";

const HANDLERS = [
  ...systemHandlers,
  ...adminWriteHandlers,
  ...tenantHandlers,
  ...miscHandlers,
];

/**
 * @typedef {object} MockContext
 * @property {import("node:http").IncomingMessage} req
 * @property {import("node:http").ServerResponse} res
 * @property {string} pathname
 * @property {URLSearchParams} searchParams
 */

/**
 * One handler is `{ match(ctx), handle(ctx) }`. `match` must be cheap
 * and side-effect free; `handle` owns the response.
 */
export function createMockServer() {
  /**
   * BOOP-479: the recent-request log. The tenant console's run detail
   * fetches each tab's slice server-side, so Playwright's
   * page.route() cannot see those reads — the log is what makes the
   * "a tab switch issues only that tab's calls" assertion possible.
   * Bounded: an idle suite must not grow it without limit. The log's
   * own endpoints answer before the handlers and stay out of the log,
   * so a reader resetting between reads does not count itself.
   */
  const REQUEST_LOG_LIMIT = 200;
  const requests = [];

  return createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");

    if (pathname === "/mock/requests") {
      sendJSON(res, 200, { requests: [...requests] });
      return;
    }
    if (pathname === "/mock/requests/reset") {
      if (req.method === "POST") {
        requests.length = 0;
        sendJSON(res, 200, { reset: true });
      } else {
        sendJSON(res, 405, { error: "mock receiver: reset is a POST" });
      }
      return;
    }

    if (requests.length >= REQUEST_LOG_LIMIT) requests.shift();
    requests.push({ method: req.method, path: pathname });

    /** @type {MockContext} */
    const ctx = { req, res, pathname, searchParams };

    for (const handler of HANDLERS) {
      if (handler.match(ctx)) {
        handler.handle(ctx);
        return;
      }
    }

    // Function-valued routes render from the query string (the runs,
    // audit, and retrospective filters). Reads only: a write to a read
    // path must fall through to the 501 refusal below, not be served as
    // a 200 GET.
    const route = req.method === "GET" ? ROUTES.get(pathname) : undefined;
    if (route !== undefined) {
      const body = typeof route === "function" ? route(searchParams) : route;
      sendJSON(res, 200, body);
      return;
    }

    // Unmatched GETs get a clean 404 so the page takes its own "no
    // data" branch rather than a crash. Writes are refused: a spec that
    // needs one should stub it in a handler module.
    sendJSON(res, req.method === "GET" ? 404 : 501, {
      error: `mock receiver: no route for ${pathname}`,
    });
  });
}

/**
 * Parse a mock receiver port fail-closed. Unset means the fixed :8080;
 * a set-but-empty or non-numeric value, port 0, or an out-of-range
 * value throws before `net` sees it. `source` names the caller-visible
 * value in the error: the env var by default, or a caller label when
 * the value came from argv or a fixture.
 */
export function parseMockPort(value, source = "MOCK_RECEIVER_PORT") {
  if (value === undefined) return 8080;
  const raw = String(value);
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${source} must be numeric: "${raw}"`);
  }
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65535) {
    throw new Error(`${source} out of range: "${raw}"`);
  }
  return port;
}

/**
 * Listen on the loopback interface. `MOCK_RECEIVER_PORT` overrides the
 * fixed :8080 the e2e workspace points at (used by the fixture probe in
 * development; CI always uses the default).
 */
export function startMockReceiver(port = parseMockPort(process.env.MOCK_RECEIVER_PORT)) {
  const parsed = parseMockPort(port, "mock receiver port");
  const server = createMockServer();
  server.listen(parsed, "127.0.0.1", () => {
    console.log(`mock receiver listening on http://127.0.0.1:${parsed}`);
  });
  return server;
}
