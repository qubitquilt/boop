/**
 * Cross-surface handlers: the persona preview POST and the signup
 * status poll.
 */

import { readJSON, sendJSON } from "../http.mjs";

const PREVIEW_FINDING = {
  severity: "high",
  title: "Blocking: the loop skips the last element",
  body: "The window ends one short, so the final element is never visited.",
  path: "src/example.ts",
  line: 9,
  rationale: "The range is [0, n) but the read uses n - 1.",
};

const LIST_SHAPE = /boop_test_list=(empty-without-slug|missing-key)(?:;|$)/;

/** The raw `boop_test_list` value, for both the shape match and the typo error. */
function injectedListValue(req) {
  return /boop_test_list=([^;]*)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
}

export const miscHandlers = [
  {
    // Receiver outage and auth answers come first. A spec that sets one
    // of these means "the receiver is unavailable or unauthenticated",
    // and that answer outranks any list-shape switch on the same
    // request — the order in the single handler this split replaced.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      /boop_test_receiver=(down|unauthorized)(?:;|$)/.test(
        req.headers.cookie ?? "",
      ),
    handle: ({ req, res }) => {
      if ((req.headers.cookie ?? "").includes("boop_test_receiver=down")) {
        sendJSON(res, 500, { error: "mock receiver: injected outage" });
        return;
      }
      sendJSON(res, 401, { error: "mock receiver: unauthenticated" });
    },
  },
  {
    // BOOP-474: the membership list's shape switch, kept apart from the
    // identity switch so each cookie controls one concern. The two
    // values name the answer's shape: a 200 whose 60s cache row predates
    // the grant (`empty-without-slug`), or a malformed 200 with no
    // `tenants` key at all (`missing-key`).
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      LIST_SHAPE.test(req.headers.cookie ?? ""),
    handle: ({ req, res }) => {
      const shape = injectedListValue(req);
      sendJSON(res, 200, shape === "missing-key" ? {} : { tenants: [] });
    },
  },
  {
    // BOOP-474: an unrecognized list value (a typo) must not fall through
    // to the admin default. Name it so the spec fails at the source.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      /boop_test_list=/.test(req.headers.cookie ?? ""),
    handle: ({ req, res }) => {
      sendJSON(res, 500, {
        error: `mock receiver: unknown boop_test_list value "${injectedListValue(req)}"`,
      });
    },
  },
  {
    // Test-only identity switch. The suite can ask the mock to answer
    // `/api/me/tenants` as a member or a multi-workspace user by setting
    // a cookie; the browser's fetch and the middleware's live membership
    // lookup both forward it. Without one of these cookies the route
    // table's default (admin) answers. List shapes are the handlers
    // above; this regex covers identity only.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      /boop_test_(role|multi)=/.test(req.headers.cookie ?? ""),
    handle: ({ req, res }) => {
      const cookie = req.headers.cookie ?? "";
      const role = cookie.includes("boop_test_role=member") ? "member" : "admin";
      const tenants = [{ id: "acme", slug: "acme", role }];
      if (cookie.includes("boop_test_multi=1")) {
        tenants.push({ id: "other-workspace", slug: "other-workspace", role: "member" });
      }
      sendJSON(res, 200, {
        tenants,
      });
    },
  },
  {
    // BOOP-48: the persona preview pane's POST.
    match: ({ pathname, req }) =>
      req.method === "POST" && /^\/api\/admin\/personas\/[^/]+\/preview$/.test(pathname),
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (body?.addendum !== undefined && typeof body.addendum !== "object") {
          sendJSON(res, 400, {
            field: "addendum",
            message: "addendum must be an object",
          });
          return;
        }
        sendJSON(res, 200, {
          finding: PREVIEW_FINDING,
          rendered: `**${PREVIEW_FINDING.title}** — ${PREVIEW_FINDING.body}`,
        });
      });
    },
  },
  {
    // BOOP-114: any installation id is already provisioned in this
    // fixture, which is the ready branch the signup page hands off to
    // OAuth from.
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/signup/status",
    handle: ({ res }) => {
      sendJSON(res, 200, {
        ready: true,
        tenant: { id: "acme", display_name: "Acme Corp" },
      });
    },
  },
];
