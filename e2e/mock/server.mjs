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
  return createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    /** @type {MockContext} */
    const ctx = { req, res, pathname, searchParams };

    for (const handler of HANDLERS) {
      if (handler.match(ctx)) {
        handler.handle(ctx);
        return;
      }
    }

    // Function-valued routes render from the query string (the runs,
    // audit, and retrospective filters).
    const route = ROUTES.get(pathname);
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
 * Listen on the loopback interface. `MOCK_RECEIVER_PORT` overrides the
 * fixed :8080 the e2e workspace points at (used by the fixture probe in
 * development; CI always uses the default).
 */
export function startMockReceiver(port = Number(process.env.MOCK_RECEIVER_PORT ?? 8080)) {
  const server = createMockServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`mock receiver listening on http://127.0.0.1:${port}`);
  });
  return server;
}
