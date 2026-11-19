/**
 * Write handlers for the admin surface: the operator controls
 * (rerun/cancel), the danger zone (pause/resume), and the managed admin
 * list (grant/revoke).
 *
 * Each handler answers the contract the page's success path expects; a
 * rejected body is only modelled where the page relies on the
 * rejection.
 */

import { readJSON, sendJSON, sendText } from "../http.mjs";

const RERUN_PATHS = new Set([
  "/api/admin/runs/run-staged-1/rerun",
  "/api/admin/runs/run-legacy-1/rerun",
]);

function cookieValue(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

/**
 * BOOP-541: a read-side failure switch for one queue section. The page
 * forwards the whole incoming Cookie header on its server-side fetch,
 * so a spec can fail exactly one status read without touching the other
 * two. Cookie-triggered, like the tenant config switch: no sticky global
 * flag to leak into the next scenario.
 */
export const adminReadHandlers = [
  {
    match: ({ pathname, req, searchParams }) =>
      req.method === "GET" &&
      pathname === "/api/admin/runs" &&
      searchParams.get("status") === cookieValue(req, "boop_mock_queue_fail") &&
      cookieValue(req, "boop_mock_queue_fail") !== "",
    handle: ({ req, res }) => {
      const status = cookieValue(req, "boop_mock_queue_fail");
      sendJSON(res, 500, { error: `mock receiver: injected ${status} queue failure` });
    },
  },
];

export const adminWriteHandlers = [
  {
    // BOOP-142 / BOOP-143: the rerun mints a new run id. It validates
    // the confirm + reason discipline like the real receiver.
    match: ({ pathname }) => RERUN_PATHS.has(pathname),
    handle: ({ req, res, pathname }) => {
      if (req.method !== "POST") {
        sendText(res, 405, "method not allowed", { cors: false });
        return;
      }
      readJSON(req).then((body) => {
        if (body?.confirm !== true || !String(body.reason ?? "").trim()) {
          sendJSON(res, 400, { field: "confirm", message: "confirm: true required" });
          return;
        }
        const runID = pathname.split("/")[4];
        sendJSON(res, 202, {
          new_run_id: `${runID}-r1`,
          prior_run_id: runID,
          parent_run_id: runID,
        });
      });
    },
  },
  {
    // The cancel records the request; the page's polling shows the
    // transition.
    match: ({ pathname }) =>
      /^\/api\/admin\/runs\/run-(staged-1|legacy-1|fallback-1)\/cancel$/.test(pathname),
    handle: ({ req, res, pathname }) => {
      readJSON(req).then((body) => {
        if (body?.confirm !== true || !String(body.reason ?? "").trim()) {
          sendJSON(res, 400, { field: "confirm", message: "confirm: true required" });
          return;
        }
        sendJSON(res, 202, {
          run_id: pathname.split("/")[4],
          requested_by: "admin:9090",
        });
      });
    },
  },
  {
    // BOOP-43: the danger zone's pause / resume.
    match: ({ pathname, req }) =>
      req.method === "POST" && /^\/api\/admin\/tenants\/acme\/(pause|resume)$/.test(pathname),
    handle: ({ res, pathname }) => {
      sendJSON(res, 200, {
        tenant_id: "acme",
        paused: pathname.endsWith("pause"),
      });
    },
  },
  {
    // BOOP-354: a flag assignment create/update. The page reloads after
    // the write; the mock acknowledges without persisting so the shared
    // fixture (and every other scenario) keeps its shape.
    match: ({ pathname, req }) =>
      req.method === "PUT" &&
      /^\/api\/admin\/settings\/flags\/[^/]+\/[^/]+$/.test(pathname),
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (typeof body?.enabled !== "boolean" || typeof body?.rollout_pct !== "number") {
          sendJSON(res, 400, {
            field: "rollout_pct",
            message: "enabled and rollout_pct are required",
          });
          return;
        }
        sendJSON(res, 200, { saved: true });
      });
    },
  },
  {
    match: ({ pathname, req }) =>
      req.method === "DELETE" &&
      /^\/api\/admin\/settings\/flags\/[^/]+\/[^/]+$/.test(pathname),
    handle: ({ res }) => {
      res.writeHead(204, { "access-control-allow-origin": "*" });
      res.end();
    },
  },
  {
    // BOOP-44: the admin list's grant. BOOP-87: a row here is not a
    // sign-in grant — the page's toast says so — so the fixture only
    // acknowledges the write.
    match: ({ pathname, req }) =>
      req.method === "POST" && pathname === "/api/admin/settings/admins",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (!String(body?.email ?? "").trim()) {
          sendJSON(res, 400, { field: "email", message: "email is required" });
          return;
        }
        sendJSON(res, 201, {
          oidc_sub: String(body.oidc_sub ?? ""),
          email: body.email,
          display_name: body.display_name ?? "",
          added_at: "2026-09-02T11:00:00Z",
          added_by: "admin:4242",
        });
      });
    },
  },
  {
    match: ({ pathname, req }) =>
      req.method === "DELETE" && /^\/api\/admin\/settings\/admins\/[^/]+$/.test(pathname),
    handle: ({ res }) => {
      res.writeHead(204, { "access-control-allow-origin": "*" });
      res.end();
    },
  },
];
