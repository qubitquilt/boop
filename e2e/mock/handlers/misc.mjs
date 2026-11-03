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

export const miscHandlers = [
  {
    // BOOP-474: the membership list's shape switch, kept apart from the
    // identity switch so each cookie controls one concern. The two
    // values name the answer's shape: a 200 whose 60s cache row predates
    // the grant (`empty-without-slug`), or a malformed 200 with no
    // `tenants` key at all (`missing-key`). Checked before the identity
    // handler because both answer the same path.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      LIST_SHAPE.test(req.headers.cookie ?? ""),
    handle: ({ req, res }) => {
      const shape = LIST_SHAPE.exec(req.headers.cookie ?? "")?.[1];
      sendJSON(res, 200, shape === "missing-key" ? {} : { tenants: [] });
    },
  },
  {
    // Test-only identity switch. The suite can ask the mock to answer
    // `/api/me/tenants` as a member, multi-workspace user, or receiver
    // outage by setting a cookie; the browser's fetch and the
    // middleware's live membership lookup both forward it. Without one
    // of these cookies the route table's default (admin) answers.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/me/tenants" &&
      /boop_test_(role|receiver|multi)=/.test(req.headers.cookie ?? ""),
    handle: ({ req, res }) => {
      const cookie = req.headers.cookie ?? "";
      if (cookie.includes("boop_test_receiver=down")) {
        sendJSON(res, 500, { error: "mock receiver: injected outage" });
        return;
      }
      if (cookie.includes("boop_test_receiver=unauthorized")) {
        sendJSON(res, 401, { error: "mock receiver: unauthenticated" });
        return;
      }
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
