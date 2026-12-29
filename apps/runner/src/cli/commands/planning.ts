// Tenant Console planning commands: goals, plans, initiatives, themes, tickets.

import {
  getFlag,
  parseFlags,
  parseJsonBody,
  requireAdminRoleLocal,
  requireTenant,
  UsageError,
  type CliContext,
} from "../ctx.ts";
import { renderOutput } from "../render.ts";

export async function cmdGoals(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop goals — manage tenant goals",
        "",
        "Usage:",
        "  boop goals list",
        "  boop goals get <id>",
        "  boop goals create --json-body <json>",
        "  boop goals update <id> --json-body <json>",
        "  boop goals delete <id>",
        "  boop goals plan <id>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  const base = `/api/tenants/${encodeURIComponent(tenant)}/goals`;
  switch (sub) {
    case "list":
      renderOutput(ctx.stdout, await client.requestJson("GET", base), ctx.asJSON);
      return;
    case "get":
      if (!args[1]) throw new UsageError("boop goals get: expected <id>");
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${encodeURIComponent(args[1])}`), ctx.asJSON);
      return;
    case "create": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "goals create");
      renderOutput(ctx.stdout, await client.requestJson("POST", base, { body }), ctx.asJSON);
      return;
    }
    case "update": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      const id = parsed.positionals[0];
      if (!id) throw new UsageError("boop goals update: expected <id> --json-body <json>");
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "goals update");
      renderOutput(
        ctx.stdout,
        await client.requestJson("PATCH", `${base}/${encodeURIComponent(id)}`, { body }),
        ctx.asJSON,
      );
      return;
    }
    case "delete":
      if (!args[1]) throw new UsageError("boop goals delete: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        (await client.requestJson("DELETE", `${base}/${encodeURIComponent(args[1])}`)) ?? { deleted: args[1] },
        ctx.asJSON,
      );
      return;
    case "plan":
      if (!args[1]) throw new UsageError("boop goals plan: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        await client.requestJson("POST", `${base}/${encodeURIComponent(args[1])}/plan`),
        ctx.asJSON,
      );
      return;
    default:
      throw new UsageError(`boop goals: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdPlans(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args[0] !== "approve" || !args[1]) {
    throw new UsageError("boop plans: expected `approve <plan-id>`");
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  requireAdminRoleLocal(session, cfg);
  const resp = await client.requestJson(
    "POST",
    `/api/tenants/${encodeURIComponent(tenant)}/plans/${encodeURIComponent(args[1])}/approve`,
  );
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}

export async function cmdInitiatives(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop initiatives — manage tenant initiatives",
        "",
        "Usage:",
        "  boop initiatives list",
        "  boop initiatives get <id>",
        "  boop initiatives create --json-body <json>",
        "  boop initiatives update <id> --json-body <json>",
        "  boop initiatives delete <id>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  const base = `/api/tenants/${encodeURIComponent(tenant)}/initiatives`;
  switch (sub) {
    case "list":
      renderOutput(ctx.stdout, await client.requestJson("GET", base), ctx.asJSON);
      return;
    case "get":
      if (!args[1]) throw new UsageError("boop initiatives get: expected <id>");
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${encodeURIComponent(args[1])}`), ctx.asJSON);
      return;
    case "create": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "initiatives create");
      renderOutput(ctx.stdout, await client.requestJson("POST", base, { body }), ctx.asJSON);
      return;
    }
    case "update": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      const id = parsed.positionals[0];
      if (!id) throw new UsageError("boop initiatives update: expected <id> --json-body <json>");
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "initiatives update");
      renderOutput(
        ctx.stdout,
        await client.requestJson("PATCH", `${base}/${encodeURIComponent(id)}`, { body }),
        ctx.asJSON,
      );
      return;
    }
    case "delete":
      if (!args[1]) throw new UsageError("boop initiatives delete: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        (await client.requestJson("DELETE", `${base}/${encodeURIComponent(args[1])}`)) ?? { deleted: args[1] },
        ctx.asJSON,
      );
      return;
    default:
      throw new UsageError(`boop initiatives: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdThemes(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop themes — inspect and curate tenant themes",
        "",
        "Usage:",
        "  boop themes list",
        "  boop themes get <id>",
        "  boop themes confirm <id>",
        "  boop themes archive <id>",
        "  boop themes knowledge <id>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  const base = `/api/tenants/${encodeURIComponent(tenant)}/themes`;
  switch (sub) {
    case "list":
      renderOutput(ctx.stdout, await client.requestJson("GET", base), ctx.asJSON);
      return;
    case "get":
      if (!args[1]) throw new UsageError("boop themes get: expected <id>");
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${encodeURIComponent(args[1])}`), ctx.asJSON);
      return;
    case "confirm":
      if (!args[1]) throw new UsageError("boop themes confirm: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        await client.requestJson("POST", `${base}/${encodeURIComponent(args[1])}/confirm`),
        ctx.asJSON,
      );
      return;
    case "archive":
      if (!args[1]) throw new UsageError("boop themes archive: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        await client.requestJson("POST", `${base}/${encodeURIComponent(args[1])}/archive`),
        ctx.asJSON,
      );
      return;
    case "knowledge":
      if (!args[1]) throw new UsageError("boop themes knowledge: expected <id>");
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `${base}/${encodeURIComponent(args[1])}/knowledge`),
        ctx.asJSON,
      );
      return;
    default:
      throw new UsageError(`boop themes: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdTickets(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop tickets — inspect and adopt tenant tickets",
        "",
        "Usage:",
        "  boop tickets list",
        "  boop tickets get <id>",
        "  boop tickets adopt <id>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  const base = `/api/tenants/${encodeURIComponent(tenant)}/tickets`;
  switch (sub) {
    case "list":
      renderOutput(ctx.stdout, await client.requestJson("GET", base), ctx.asJSON);
      return;
    case "get":
      if (!args[1]) throw new UsageError("boop tickets get: expected <id>");
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${encodeURIComponent(args[1])}`), ctx.asJSON);
      return;
    case "adopt":
      if (!args[1]) throw new UsageError("boop tickets adopt: expected <id>");
      requireAdminRoleLocal(session, cfg);
      renderOutput(
        ctx.stdout,
        await client.requestJson("POST", `${base}/${encodeURIComponent(args[1])}/adopt`),
        ctx.asJSON,
      );
      return;
    default:
      throw new UsageError(`boop tickets: unknown subcommand ${JSON.stringify(sub)}`);
  }
}
