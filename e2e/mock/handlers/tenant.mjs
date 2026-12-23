/**
 * Write and switch handlers for the tenant surface: the config load
 * failure switch, field PATCHes, the model probe, on-demand review,
 * run feedback, artifact presigns, and the repos / members writes.
 */

import { sendJSON, sendText, readJSON } from "../http.mjs";
import {
  TENANT_CONFIG,
  TENANT_TICKET_ADOPTIONS,
  goalsForTenant,
  initiativesForTenant,
  planForGoal,
  ticketsForTenant,
} from "../fixtures/tenant.mjs";

const CONFIG_FIELD = /^\/api\/(?:admin\/)?tenants\/acme\/config\/([a-z_]+)$/;
const TENANT_TICKET_DETAIL = /^\/api\/tenants\/([^/]+)\/tickets\/([^/]+)$/;
const TENANT_TICKET_ADOPT = /^\/api\/tenants\/([^/]+)\/tickets\/([^/]+)\/adopt$/;
const TENANT_INITIATIVES = /^\/api\/tenants\/([^/]+)\/initiatives$/;
const TENANT_INITIATIVE_DETAIL = /^\/api\/tenants\/([^/]+)\/initiatives\/([^/]+)$/;
const TENANT_GOALS = /^\/api\/tenants\/([^/]+)\/goals$/;
const TENANT_GOAL_DETAIL = /^\/api\/tenants\/([^/]+)\/goals\/([^/]+)$/;
const TENANT_GOAL_PLAN = /^\/api\/tenants\/([^/]+)\/goals\/([^/]+)\/plan$/;

const VALID_CRITERION_DIMENSIONS = new Set([
  "ticket-completion",
  "code-correctness",
  "change-clarity",
  "context-readiness",
  "review-coverage",
  "finding-severity",
]);

const VALID_GOAL_STATES = new Set([
  "draft",
  "active",
  "blocked",
  "met",
  "abandoned",
]);

function validateMockCriteria(criteria) {
  if (criteria === undefined) return { ok: true, items: [] };
  if (!Array.isArray(criteria)) {
    return { ok: false, field: "criteria", message: "criteria must be an array" };
  }
  const seen = new Set();
  const items = [];
  const now = "2026-12-23T15:00:00Z";
  for (let i = 0; i < criteria.length; i += 1) {
    const c = criteria[i];
    const dim = String(c?.dimension ?? "").trim();
    if (!VALID_CRITERION_DIMENSIONS.has(dim)) {
      return { ok: false, field: "criteria", message: `unknown criterion dimension "${dim}"` };
    }
    if (seen.has(dim)) {
      return { ok: false, field: "criteria", message: `duplicate criterion dimension "${dim}"` };
    }
    seen.add(dim);
    const question = String(c?.question ?? "").trim();
    if (!question) {
      return { ok: false, field: "criteria", message: `criterion "${dim}" question is required` };
    }
    const threshold = c?.threshold === undefined ? 0.8 : Number(c.threshold);
    if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 0.95) {
      return {
        ok: false,
        field: "criteria",
        message: `criterion "${dim}" threshold must be within [0.5, 0.95]`,
      };
    }
    items.push({
      id: `crit-${dim}-${i}`,
      dimension: dim,
      question,
      threshold,
      position: i,
      created_at: now,
      updated_at: now,
    });
  }
  return { ok: true, items };
}

/**
 * The header-triggered removal failure, carrying the status the spec
 * wants. 500 pins the generic failure branch; 409 pins the last-admin
 * refusal, which the page keeps as its own explanation. The value must
 * be a three-digit decimal: `Number` would otherwise accept exponential,
 * hexadecimal, and whitespace forms, so a malformed test header could
 * still inject a real error status. Anything else is ignored rather than
 * failing the write, so a typo in a spec cannot turn a sentinel into a
 * false pass.
 */
function injectedDeleteStatus(req) {
  const raw = req.headers["x-boop-fail-delete"];
  if (raw === undefined || !/^\d{3}$/.test(raw)) return null;
  const status = Number(raw);
  return status >= 400 && status <= 599 ? status : null;
}

/**
 * BOOP-474: the tenant summary read's status switch, the read-side twin
 * of the delete failure switch. The shell splits these statuses two
 * ways — 401/403/404 renders not-found, everything else reaches the
 * error boundary — so the switch carries the whole 400-599 range and
 * lets a spec pin any of them. The three-digit match keeps the value
 * from taking exponential or partial forms.
 *
 * Cookie-driven rather than header-triggered: the server render forwards
 * the visitor's cookies but not their headers, so a header switch would
 * never reach the layout's own fetch.
 */
function injectedTenantStatus(req) {
  const match = /(?:^|;\s*)boop_test_tenant=(\d{3})(?:;|$)/.exec(
    req.headers.cookie ?? "",
  );
  if (!match) return null;
  const status = Number(match[1]);
  return status >= 400 && status <= 599 ? status : null;
}

export const tenantHandlers = [
  {
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      /^\/api\/tenants\/[^/]+$/.test(pathname) &&
      injectedTenantStatus(req) !== null,
    handle: ({ req, res }) => {
      // match() only selects this handler once the switch parsed a status.
      const status = injectedTenantStatus(req);
      sendJSON(res, status, {
        error: `mock receiver: injected tenant summary failure ${status}`,
      });
    },
  },
  {
    // BOOP-341: a load-failure switch for the tenant config. The lens
    // editor is only safe to write from loaded state — a PATCH replaces
    // the whole array, so a save issued against the empty default
    // erases every stored lens — and the spec that pins that gate needs
    // a way to make the fetch fail. Header-triggered rather than a
    // sticky flag: a global toggle would leak into whatever else was in
    // flight.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      pathname === "/api/tenants/acme/config" &&
      req.headers["x-boop-fail-config"] === "1",
    handle: ({ res }) => {
      sendJSON(res, 500, { error: "mock receiver: injected config failure" });
    },
  },
  {
    // BOOP-40: the settings screens PATCH one config field at a time.
    // Echo the merged document back; the page's local state already
    // holds the new value, so persisting here would only leak state
    // between scenarios.
    match: ({ pathname, req }) => req.method === "PATCH" && CONFIG_FIELD.test(pathname),
    handle: ({ req, res, pathname }) => {
      const field = CONFIG_FIELD.exec(pathname)[1];
      readJSON(req).then((doc) => {
        if (doc === null) {
          sendJSON(res, 400, { field, message: "invalid JSON" });
          return;
        }
        sendJSON(res, 200, { ...TENANT_CONFIG, [field]: doc });
      });
    },
  },
  {
    // BOOP-39: the models screen's per-row probe.
    match: ({ pathname, req }) =>
      req.method === "POST" && pathname === "/api/tenants/acme/models/test",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (!String(body?.model ?? "").trim()) {
          sendJSON(res, 400, { field: "model", message: "model is required" });
          return;
        }
        sendJSON(res, 200, {
          id: String(body.model),
          name: "Anthropic: Claude 3.5 Sonnet",
          context_length: 200000,
          prompt_cost_usd_per_mtok: 3,
          completion_cost_usd_per_mtok: 15,
        });
      });
    },
  },
  {
    // BOOP-128: "Review now" on the PRs feed.
    match: ({ pathname, req }) =>
      req.method === "POST" &&
      /^\/api\/tenants\/acme\/prs\/[^/]+\/[^/]+\/\d+\/review$/.test(pathname),
    handle: ({ res }) => {
      sendJSON(res, 202, { run_id: "run-pr-review-1", status: "queued" });
    },
  },
  {
    // BOOP-38: the feedback tab's submit.
    match: ({ pathname, req }) =>
      req.method === "POST" && pathname === "/api/tenants/acme/runs/run-99/feedback",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (typeof body?.rating !== "number") {
          sendJSON(res, 400, { field: "rating", message: "rating is required" });
          return;
        }
        sendJSON(res, 201, {
          id: "fb-1",
          run_id: "run-99",
          tenant_id: "acme",
          submitted_by_user_id: 4242,
          rating: body.rating,
          category: body.category ?? "other",
          comment: body.comment,
          finding_pks: body.finding_pks ?? [],
          created_at: "2026-09-02T11:00:00Z",
        });
      });
    },
  },
  {
    match: ({ pathname }) => /^\/api\/tenants\/[^/]+\/runs\/[^/]+\/artifacts(?:\/|$)/.test(pathname),
    handle: ({ res }) => sendText(res, 404, "not found"),
  },
  {
    match: ({ pathname, req }) => req.method === "GET" && pathname === "/api/tenants/acme/runs/run-99/summary",
    handle: ({ res }) => sendText(res, 404, "summary not recorded"),
  },
  {
    // BOOP-41: the repos screen's add.
    match: ({ pathname, req }) =>
      req.method === "POST" && pathname === "/api/tenants/acme/repos",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (!String(body?.owner ?? "").trim() || !String(body?.name ?? "").trim()) {
          sendJSON(res, 400, { field: "owner", message: "owner and name are required" });
          return;
        }
        sendJSON(res, 202, {
          owner: body.owner,
          name: body.name,
          default_branch: "main",
          lfs_enabled: false,
          onboarding_state: "provisioning",
        });
      });
    },
  },
  {
    // BOOP-41: the members screen's invite.
    match: ({ pathname, req }) =>
      req.method === "POST" && pathname === "/api/tenants/acme/members",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (!String(body?.login ?? "").trim()) {
          sendJSON(res, 400, { field: "login", message: "login is required" });
          return;
        }
        sendJSON(res, 201, {
          user_id: 6161,
          login: body.login,
          role: "member",
          created_at: "2026-09-02T11:00:00Z",
        });
      });
    },
  },
  {
    // BOOP-40 D4-D5: replacing the tenant's OpenRouter key. The page
    // renders the returned fingerprint/stamp only; the value is never
    // echoed.
    match: ({ pathname, req }) =>
      req.method === "PUT" && pathname === "/api/tenants/acme/secrets/openrouter",
    handle: ({ req, res }) => {
      readJSON(req).then((body) => {
        if (!String(body?.value ?? "").trim()) {
          sendJSON(res, 400, { field: "value", message: "value is required" });
          return;
        }
        sendJSON(res, 200, {
          kind: "openrouter",
          fingerprint: "new1234567890",
          rotated_at: "2026-09-02T12:00:00Z",
          updated_by: "user:4242",
        });
      });
    },
  },
  {
    // BOOP-41: the repos screen's per-row resync.
    match: ({ pathname, req }) =>
      req.method === "POST" &&
      /^\/api\/tenants\/acme\/repos\/[^/]+\/[^/]+\/resync$/.test(pathname),
    handle: ({ res }) => {
      sendJSON(res, 200, {
        owner: "qubitquilt",
        name: "boop",
        default_branch: "main",
        lfs_enabled: false,
        onboarding_state: "ready",
      });
    },
  },
  {
    // BOOP-41: the repos screen's remove (the confirmation is the
    // page's job; the receiver just drops the allowlist row).
    match: ({ pathname, req }) =>
      req.method === "DELETE" &&
      /^\/api\/tenants\/acme\/repos\/[^/]+\/[^/]+$/.test(pathname),
    handle: ({ req, res }) => {
      // Header-triggered like the config failure switch: the removal
      // error belongs inside the still-open dialog, and the spec that
      // pins that needs the DELETE to fail on demand without leaking
      // state into the next scenario.
      const failure = injectedDeleteStatus(req);
      if (failure !== null) {
        sendJSON(res, failure, {
          error: `mock receiver: injected removal failure ${failure}`,
        });
        return;
      }
      res.writeHead(204, { "access-control-allow-origin": "*" });
      res.end();
    },
  },
  {
    // BOOP-41: the members screen's role change.
    match: ({ pathname, req }) =>
      req.method === "PATCH" &&
      /^\/api\/tenants\/acme\/members\/\d+$/.test(pathname),
    handle: ({ req, res, pathname }) => {
      readJSON(req).then((body) => {
        sendJSON(res, 200, {
          user_id: Number(pathname.split("/").pop()),
          login: "pug-friend",
          role: body?.role ?? "member",
          created_at: "2026-02-11T14:00:00Z",
        });
      });
    },
  },
  {
    // BOOP-549: ticket detail with adoption history. Read-only so POST
    // falls through to the 501 refusal in server.mjs.
    match: ({ pathname, req }) =>
      req.method === "GET" && TENANT_TICKET_DETAIL.test(pathname),
    handle: ({ res, pathname }) => {
      const match = TENANT_TICKET_DETAIL.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const ticketId = decodeURIComponent(match[2]);
      const ticket = ticketsForTenant(tenantId).find((t) => t.id === ticketId);
      if (!ticket) {
        sendJSON(res, 404, { error: "ticket not found" });
        return;
      }
      sendJSON(res, 200, {
        ticket,
        adoptions: Object.hasOwn(TENANT_TICKET_ADOPTIONS, ticket.id)
          ? TENANT_TICKET_ADOPTIONS[ticket.id]
          : [],
      });
    },
  },
  {
    // BOOP-549: adopt a ticket onto a goal (and optional theme). Echoes
    // the adopted ticket without mutating the fixture across scenarios.
    match: ({ pathname, req }) =>
      req.method === "POST" && TENANT_TICKET_ADOPT.test(pathname),
    handle: ({ req, res, pathname }) => {
      const match = TENANT_TICKET_ADOPT.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const ticketId = decodeURIComponent(match[2]);
      const ticket = ticketsForTenant(tenantId).find((t) => t.id === ticketId);
      if (!ticket) {
        sendJSON(res, 404, { error: "ticket not found" });
        return;
      }
      readJSON(req).then((body) => {
        const goalId = String(body?.goal_id ?? "").trim();
        if (!goalId) {
          sendJSON(res, 400, { field: "goal_id", message: "is required" });
          return;
        }
        const rawTheme = body?.theme_id;
        const themeId = typeof rawTheme === "string" && rawTheme.trim() ? rawTheme.trim() : undefined;
        const adoptedAt = "2026-12-23T15:00:00Z";
        const updated = {
          ...ticket,
          goal_id: goalId,
          ...(themeId ? { theme_id: themeId } : {}),
          updated_at: adoptedAt,
        };
        const adoption = {
          id: `adp-${ticket.id}`,
          ticket_id: ticket.id,
          goal_id: goalId,
          ...(themeId ? { theme_id: themeId } : {}),
          adopted_by: "user:4242",
          adopted_at: adoptedAt,
        };
        sendJSON(res, 200, { ticket: updated, adoption });
      });
    },
  },
  {
    // BOOP-551: create an initiative (1-level nesting enforced).
    match: ({ pathname, req }) =>
      req.method === "POST" && TENANT_INITIATIVES.test(pathname),
    handle: ({ req, res, pathname }) => {
      const tenantId = decodeURIComponent(TENANT_INITIATIVES.exec(pathname)[1]);
      readJSON(req).then((body) => {
        const title = String(body?.title ?? "").trim();
        if (!title) {
          sendJSON(res, 400, { field: "title", message: "is required" });
          return;
        }
        const parentId = typeof body?.parent_id === "string" && body.parent_id.trim()
          ? body.parent_id.trim()
          : undefined;
        if (parentId) {
          const parent = initiativesForTenant(tenantId).find((i) => i.id === parentId);
          if (!parent) {
            sendJSON(res, 400, { field: "parent_id", message: "parent initiative not found" });
            return;
          }
          if (parent.parent_id) {
            sendJSON(res, 400, {
              field: "parent_id",
              message: "one level of nesting is allowed; choose a top-level initiative",
            });
            return;
          }
        }
        const now = "2026-12-23T15:00:00Z";
        sendJSON(res, 201, {
          id: "init-created",
          ...(parentId ? { parent_id: parentId } : {}),
          title,
          description: String(body?.description ?? "").trim(),
          created_at: now,
          updated_at: now,
        });
      });
    },
  },
  {
    // BOOP-551: get one initiative.
    match: ({ pathname, req }) =>
      req.method === "GET" && TENANT_INITIATIVE_DETAIL.test(pathname),
    handle: ({ res, pathname }) => {
      const match = TENANT_INITIATIVE_DETAIL.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const initId = decodeURIComponent(match[2]);
      const init = initiativesForTenant(tenantId).find((i) => i.id === initId);
      if (!init) {
        sendJSON(res, 404, { error: "initiative not found" });
        return;
      }
      sendJSON(res, 200, init);
    },
  },
  {
    // BOOP-551: update an initiative.
    match: ({ pathname, req }) =>
      req.method === "PATCH" && TENANT_INITIATIVE_DETAIL.test(pathname),
    handle: ({ req, res, pathname }) => {
      const match = TENANT_INITIATIVE_DETAIL.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const initId = decodeURIComponent(match[2]);
      const init = initiativesForTenant(tenantId).find((i) => i.id === initId);
      if (!init) {
        sendJSON(res, 404, { error: "initiative not found" });
        return;
      }
      readJSON(req).then((body) => {
        const title = body?.title !== undefined ? String(body.title).trim() : init.title;
        if (!title) {
          sendJSON(res, 400, { field: "title", message: "is required" });
          return;
        }
        let parentId = init.parent_id;
        if (body?.parent_id !== undefined) {
          const trimmed = String(body.parent_id).trim();
          if (!trimmed) {
            parentId = undefined;
          } else {
            const parent = initiativesForTenant(tenantId).find((i) => i.id === trimmed);
            if (!parent) {
              sendJSON(res, 400, { field: "parent_id", message: "parent initiative not found" });
              return;
            }
            if (parent.parent_id) {
              sendJSON(res, 400, {
                field: "parent_id",
                message: "one level of nesting is allowed; choose a top-level initiative",
              });
              return;
            }
            parentId = trimmed;
          }
        }
        sendJSON(res, 200, {
          ...init,
          title,
          description: body?.description !== undefined ? String(body.description).trim() : init.description,
          ...(parentId ? { parent_id: parentId } : { parent_id: undefined }),
          updated_at: "2026-12-23T15:00:00Z",
        });
      });
    },
  },
  {
    // BOOP-551: create a goal with zero or more criteria.
    match: ({ pathname, req }) =>
      req.method === "POST" && TENANT_GOALS.test(pathname),
    handle: ({ req, res, pathname }) => {
      const tenantId = decodeURIComponent(TENANT_GOALS.exec(pathname)[1]);
      readJSON(req).then((body) => {
        const title = String(body?.title ?? "").trim();
        if (!title) {
          sendJSON(res, 400, { field: "title", message: "is required" });
          return;
        }
        const state = body?.state ? String(body.state).trim() : "draft";
        if (!VALID_GOAL_STATES.has(state)) {
          sendJSON(res, 400, { field: "state", message: "must be one of draft, active, blocked, met, abandoned" });
          return;
        }
        const initiativeId = typeof body?.initiative_id === "string" && body.initiative_id.trim()
          ? body.initiative_id.trim()
          : undefined;
        if (initiativeId && !initiativesForTenant(tenantId).some((i) => i.id === initiativeId)) {
          sendJSON(res, 400, { field: "initiative_id", message: "initiative not found" });
          return;
        }
        const checked = validateMockCriteria(body?.criteria);
        if (!checked.ok) {
          sendJSON(res, 400, { field: checked.field, message: checked.message });
          return;
        }
        const now = "2026-12-23T15:00:00Z";
        sendJSON(res, 201, {
          id: "goal-created",
          ...(initiativeId ? { initiative_id: initiativeId } : {}),
          title,
          why: String(body?.why ?? "").trim(),
          ...(body?.deadline ? { deadline: String(body.deadline) } : {}),
          state,
          criteria: checked.items,
          created_at: now,
          updated_at: now,
        });
      });
    },
  },
  {
    // BOOP-572: get latest durable plan for a goal (plan: null when unplanned).
    match: ({ pathname, req }) =>
      req.method === "GET" && TENANT_GOAL_PLAN.test(pathname),
    handle: ({ res, pathname }) => {
      const match = TENANT_GOAL_PLAN.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const goalId = decodeURIComponent(match[2]);
      const goal = goalsForTenant(tenantId).find((g) => g.id === goalId);
      if (!goal) {
        sendJSON(res, 404, { error: "goal not found" });
        return;
      }
      sendJSON(res, 200, { plan: planForGoal(tenantId, goalId) });
    },
  },
  {
    // BOOP-551: get one goal.
    match: ({ pathname, req }) =>
      req.method === "GET" && TENANT_GOAL_DETAIL.test(pathname),
    handle: ({ res, pathname }) => {
      const match = TENANT_GOAL_DETAIL.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const goalId = decodeURIComponent(match[2]);
      const goal = goalsForTenant(tenantId).find((g) => g.id === goalId);
      if (!goal) {
        sendJSON(res, 404, { error: "goal not found" });
        return;
      }
      sendJSON(res, 200, goal);
    },
  },
  {
    // BOOP-551: update one goal.
    match: ({ pathname, req }) =>
      req.method === "PATCH" && TENANT_GOAL_DETAIL.test(pathname),
    handle: ({ req, res, pathname }) => {
      const match = TENANT_GOAL_DETAIL.exec(pathname);
      const tenantId = decodeURIComponent(match[1]);
      const goalId = decodeURIComponent(match[2]);
      const goal = goalsForTenant(tenantId).find((g) => g.id === goalId);
      if (!goal) {
        sendJSON(res, 404, { error: "goal not found" });
        return;
      }
      readJSON(req).then((body) => {
        const title = body?.title !== undefined ? String(body.title).trim() : goal.title;
        if (!title) {
          sendJSON(res, 400, { field: "title", message: "is required" });
          return;
        }
        const state = body?.state !== undefined ? String(body.state).trim() : goal.state;
        if (!VALID_GOAL_STATES.has(state)) {
          sendJSON(res, 400, { field: "state", message: "must be one of draft, active, blocked, met, abandoned" });
          return;
        }
        let criteria = goal.criteria;
        if (body?.criteria !== undefined) {
          const checked = validateMockCriteria(body.criteria);
          if (!checked.ok) {
            sendJSON(res, 400, { field: checked.field, message: checked.message });
            return;
          }
          criteria = checked.items;
        }
        sendJSON(res, 200, {
          ...goal,
          title,
          why: body?.why !== undefined ? String(body.why).trim() : goal.why,
          state,
          criteria,
          updated_at: "2026-12-23T15:00:00Z",
        });
      });
    },
  },
  {
    // BOOP-41: the members screen's remove (the last-admin guard lives
    // on the receiver; the UI disables the control).
    match: ({ pathname, req }) =>
      req.method === "DELETE" &&
      /^\/api\/tenants\/acme\/members\/\d+$/.test(pathname),
    handle: ({ req, res }) => {
      const failure = injectedDeleteStatus(req);
      if (failure !== null) {
        sendJSON(res, failure, {
          error: `mock receiver: injected removal failure ${failure}`,
        });
        return;
      }
      res.writeHead(204, { "access-control-allow-origin": "*" });
      res.end();
    },
  },
];
