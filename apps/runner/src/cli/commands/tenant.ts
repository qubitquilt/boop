// `boop tenant list|use|show|info|billing|logout|config|models`

import { loadCliConfig, writeCliConfig } from "../config.ts";
import {
  getFlag,
  parseFlags,
  parseJsonBody,
  requireAdminRoleLocal,
  requireSession,
  requireTenant,
  UsageError,
  type CliContext,
} from "../ctx.ts";
import { formatKeyValues, formatTable, renderOutput } from "../render.ts";
import { loadSession } from "../session.ts";
import { cmdAuth } from "./auth.ts";

export async function cmdTenant(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop tenant — memberships, active tenant, config, billing, and model test",
        "",
        "Usage:",
        "  boop tenant list",
        "  boop tenant use <slug>",
        "  boop tenant show",
        "  boop tenant info",
        "  boop tenant billing",
        "  boop tenant config get",
        "  boop tenant config set <field> <json-value>",
        "  boop tenant models test [--json-body <json>]",
        "  boop tenant logout",
        "",
      ].join("\n"),
    );
    return;
  }

  switch (sub) {
    case "list": {
      const { client } = requireSession(ctx);
      const resp = await client.requestJson<{ tenants?: Array<Record<string, unknown>> }>("GET", "/api/me/tenants");
      renderOutput(ctx.stdout, resp, ctx.asJSON, () =>
        formatTable(resp.tenants ?? [], [
          { header: "TENANT", key: "id" },
          { header: "ROLE", key: "role" },
          { header: "DISPLAY NAME", key: "display_name" },
        ]),
      );
      return;
    }
    case "use": {
      const slug = args[1];
      if (!slug || args.length !== 2) {
        throw new UsageError("boop tenant use: expected exactly one <slug> argument");
      }
      const { cfg, client } = requireSession(ctx);
      const memberships = await client.requestJson<{
        tenants?: Array<{ id?: string; role?: string }>;
      }>("GET", "/api/me/tenants");
      const found = (memberships.tenants ?? []).find((m) => m.id === slug);
      if (!found?.role) {
        throw new Error(`boop: no membership on ${JSON.stringify(slug)} for this session (try \`boop tenant list\`)`);
      }
      cfg.tenant_id = slug;
      cfg.tenant_role = found.role;
      writeCliConfig(cfg, ctx.env);
      renderOutput(
        ctx.stdout,
        { tenant: slug, role: found.role },
        ctx.asJSON,
        () => `active tenant: ${slug} (role: ${found.role})\n`,
      );
      return;
    }
    case "show": {
      const cfg = loadCliConfig(ctx.env);
      const s = loadSession(ctx.env);
      const out = {
        tenant: cfg.tenant_id || s?.tenant_id || "(unset)",
        role: s?.role || cfg.tenant_role || "(none)",
        expires_at: s?.expires_at || "(none)",
      };
      renderOutput(ctx.stdout, out, ctx.asJSON, () =>
        formatKeyValues([
          ["tenant", out.tenant],
          ["role", out.role],
          ["expires_at", out.expires_at],
        ]),
      );
      return;
    }
    case "info":
    case "billing": {
      const { tenant, client } = requireTenant(ctx);
      const summary = await client.requestJson<Record<string, unknown>>(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}`,
      );
      renderOutput(ctx.stdout, sub === "billing" ? (summary.plan_limits ?? summary) : summary, ctx.asJSON);
      return;
    }
    case "logout":
      await cmdAuth(ctx, ["logout"]);
      return;
    case "config":
      await cmdTenantConfig(ctx, args.slice(1));
      return;
    case "models": {
      if (args[1] !== "test") {
        throw new UsageError("boop tenant models: expected `test [--json-body <json>]`");
      }
      const parsed = parseFlags(args.slice(2), { valueFlags: ["--json-body"] });
      const { tenant, client } = requireTenant(ctx);
      const bodyRaw = getFlag(parsed, "--json-body");
      const body = bodyRaw ? parseJsonBody(bodyRaw, "tenant models test") : {};
      const resp = await client.requestJson(
        "POST",
        `/api/tenants/${encodeURIComponent(tenant)}/models/test`,
        { body },
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop tenant: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

async function cmdTenantConfig(ctx: CliContext, args: readonly string[]): Promise<void> {
  const op = args[0];
  if (op === "get") {
    const { tenant, client } = requireTenant(ctx);
    const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/config`);
    renderOutput(ctx.stdout, resp, ctx.asJSON);
    return;
  }
  if (op === "set") {
    const field = args[1];
    const rawValue = args[2];
    if (!field || rawValue === undefined || args.length !== 3) {
      throw new UsageError("boop tenant config set: expected <field> <json-value>");
    }
    let doc: unknown;
    if (rawValue.startsWith("{") || rawValue.startsWith("[")) {
      try {
        doc = JSON.parse(rawValue);
      } catch {
        throw new UsageError("boop tenant config set: <json-value> is not valid JSON");
      }
    } else {
      doc = rawValue;
    }
    const { cfg, session, tenant, client } = requireTenant(ctx);
    requireAdminRoleLocal(session, cfg);
    const resp = await client.requestJson(
      "PATCH",
      `/api/tenants/${encodeURIComponent(tenant)}/config/${encodeURIComponent(field)}`,
      { body: doc },
    );
    renderOutput(ctx.stdout, resp, ctx.asJSON, () => `updated ${field} on ${tenant}\n`);
    return;
  }
  throw new UsageError("boop tenant config: expected `get` or `set <field> <json-value>`");
}
