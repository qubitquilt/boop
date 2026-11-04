/**
 * The mock receiver's recent-request log (BOOP-479).
 *
 * The tenant console's run detail fetches each tab's slice server-side,
 * so Playwright's page.route() cannot see those reads. The log is what
 * makes the e2e "a tab switch issues only that tab's calls" assertion
 * possible: the specs read it over HTTP.
 *
 * Kept in its own module so the fixture server stays a route table plus
 * handlers. `handle` is one call on purpose: it answers the log's own
 * two endpoints and records everything else, so the "log endpoints never
 * record themselves" rule cannot be broken by calling record and answer
 * in the wrong order. Bounded, because an idle suite must not grow it
 * without limit.
 */

import { sendJSON } from "./http.mjs";

const DEFAULT_LIMIT = 200;

export function createRequestLog({ limit = DEFAULT_LIMIT } = {}) {
  const requests = [];

  return {
    /**
     * Answer GET /mock/requests and POST /mock/requests/reset, or record
     * the request. Returns true when the request was the log's own; the
     * caller then stops.
     */
    handle({ req, res, pathname }) {
      if (pathname === "/mock/requests") {
        sendJSON(res, 200, { requests: [...requests] });
        return true;
      }
      if (pathname === "/mock/requests/reset") {
        if (req.method === "POST") {
          requests.length = 0;
          sendJSON(res, 200, { reset: true });
        } else {
          sendJSON(res, 405, { error: "mock receiver: reset is a POST" });
        }
        return true;
      }
      if (requests.length >= limit) requests.shift();
      requests.push({ method: req.method, path: pathname });
      return false;
    },
  };
}
