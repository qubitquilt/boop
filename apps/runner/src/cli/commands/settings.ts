// Tenant Console Settings parity commands:
//   repos, members, secrets, providers, routing, skills, personas, profiles

import { buildQuery } from "../client.ts";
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
import { renderOutput } from "../render.ts";

function parseOwnerRepo(raw: string, label: string): { owner: string; name: string } {
  const parts = raw.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new UsageError(`boop ${label}: expected <owner>/<repo>, got ${JSON.stringify(raw)}`);
  }
  return { owner: parts[0], name: parts[1] };
}

export async function cmdRepos(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop repos — manage tenant repositories",
        "",
        "Usage:",
        "  boop repos list",
        "  boop repos resync <owner>/<repo>",
        "  boop repos delete <owner>/<repo>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "list": {
      const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/repos`);
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "resync": {
      if (!args[1]) throw new UsageError("boop repos resync: expected <owner>/<repo>");
      requireAdminRoleLocal(session, cfg);
      const { owner, name } = parseOwnerRepo(args[1], "repos resync");
      const resp = await client.requestJson(
        "POST",
        `/api/tenants/${encodeURIComponent(tenant)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resync`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "delete": {
      if (!args[1]) throw new UsageError("boop repos delete: expected <owner>/<repo>");
      requireAdminRoleLocal(session, cfg);
      const { owner, name } = parseOwnerRepo(args[1], "repos delete");
      const resp = await client.requestJson(
        "DELETE",
        `/api/tenants/${encodeURIComponent(tenant)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      );
      renderOutput(ctx.stdout, resp ?? { deleted: `${owner}/${name}` }, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop repos: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdMembers(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop members — manage tenant members and roles",
        "",
        "Usage:",
        "  boop members list",
        "  boop members set-role <user-id> <admin|member>",
        "  boop members remove <user-id>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "list": {
      const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/members`);
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "set-role": {
      const userId = args[1];
      const role = args[2];
      if (!userId || (role !== "admin" && role !== "member")) {
        throw new UsageError("boop members set-role: expected <user-id> <admin|member>");
      }
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "PATCH",
        `/api/tenants/${encodeURIComponent(tenant)}/members/${encodeURIComponent(userId)}`,
        { body: { role } },
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "remove": {
      const userId = args[1];
      if (!userId) throw new UsageError("boop members remove: expected <user-id>");
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "DELETE",
        `/api/tenants/${encodeURIComponent(tenant)}/members/${encodeURIComponent(userId)}`,
      );
      renderOutput(ctx.stdout, resp ?? { removed: userId }, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop members: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdSecrets(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop secrets — manage tenant secret slots (values are never printed)",
        "",
        "Usage:",
        "  boop secrets list",
        "  boop secrets set <kind> --value <v>",
        "  boop secrets delete <kind>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "list": {
      const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/secrets`);
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "set": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--value"] });
      const kind = parsed.positionals[0];
      const value = getFlag(parsed, "--value");
      if (!kind || value === undefined) {
        throw new UsageError("boop secrets set: expected <kind> --value <v>");
      }
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "PUT",
        `/api/tenants/${encodeURIComponent(tenant)}/secrets/${encodeURIComponent(kind)}`,
        { body: { value } },
      );
      renderOutput(ctx.stdout, resp ?? { updated: kind }, ctx.asJSON, () => `updated secret ${kind}\n`);
      return;
    }
    case "delete": {
      const kind = args[1];
      if (!kind) throw new UsageError("boop secrets delete: expected <kind>");
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "DELETE",
        `/api/tenants/${encodeURIComponent(tenant)}/secrets/${encodeURIComponent(kind)}`,
      );
      renderOutput(ctx.stdout, resp ?? { deleted: kind }, ctx.asJSON, () => `deleted secret ${kind}\n`);
      return;
    }
    default:
      throw new UsageError(`boop secrets: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdProviders(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop providers — manage tenant LLM provider slots",
        "",
        "Usage:",
        "  boop providers list",
        "  boop providers get <slot>",
        "  boop providers set <slot> --json-body <json>",
        "  boop providers delete <slot>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "list": {
      const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/providers`);
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "get": {
      const slot = args[1];
      if (!slot) throw new UsageError("boop providers get: expected <slot>");
      const resp = await client.requestJson(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/providers/${encodeURIComponent(slot)}`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "set": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      const slot = parsed.positionals[0];
      if (!slot) throw new UsageError("boop providers set: expected <slot> --json-body <json>");
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "providers set");
      const resp = await client.requestJson(
        "PUT",
        `/api/tenants/${encodeURIComponent(tenant)}/providers/${encodeURIComponent(slot)}`,
        { body },
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "delete": {
      const slot = args[1];
      if (!slot) throw new UsageError("boop providers delete: expected <slot>");
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "DELETE",
        `/api/tenants/${encodeURIComponent(tenant)}/providers/${encodeURIComponent(slot)}`,
      );
      renderOutput(ctx.stdout, resp ?? { deleted: slot }, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop providers: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdRouting(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop routing — manage event-to-profile routing rules",
        "",
        "Usage:",
        "  boop routing list",
        "  boop routing set <event-type> --json-body <json>",
        "  boop routing delete <event-type>",
        "",
      ].join("\n"),
    );
    return;
  }
  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "list": {
      const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/routing`);
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "set": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
      const eventType = parsed.positionals[0];
      if (!eventType) throw new UsageError("boop routing set: expected <event-type> --json-body <json>");
      requireAdminRoleLocal(session, cfg);
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "routing set");
      const resp = await client.requestJson(
        "PUT",
        `/api/tenants/${encodeURIComponent(tenant)}/routing/${encodeURIComponent(eventType)}`,
        { body },
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "delete": {
      const eventType = args[1];
      if (!eventType) throw new UsageError("boop routing delete: expected <event-type>");
      requireAdminRoleLocal(session, cfg);
      const resp = await client.requestJson(
        "DELETE",
        `/api/tenants/${encodeURIComponent(tenant)}/routing/${encodeURIComponent(eventType)}`,
      );
      renderOutput(ctx.stdout, resp ?? { deleted: eventType }, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop routing: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdSkills(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args[0] !== "list" && args.length > 0) {
    throw new UsageError("boop skills: expected `list [--global]`");
  }
  const parsed = parseFlags(args[0] === "list" ? args.slice(1) : args, {
    boolFlags: ["--global"],
  });
  if (parsed.booleans.has("--global")) {
    const { client } = requireSession(ctx);
    const resp = await client.requestJson("GET", "/api/skills");
    renderOutput(ctx.stdout, resp, ctx.asJSON);
    return;
  }
  const { tenant, client } = requireTenant(ctx);
  const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/skills${buildQuery({})}`);
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}

export async function cmdPersonas(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args[0] !== "list" && args.length > 0) {
    throw new UsageError("boop personas: expected `list`");
  }
  const { tenant, client } = requireTenant(ctx);
  const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/personas`);
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}

export async function cmdProfiles(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args[0] !== "list" && args.length > 0) {
    throw new UsageError("boop profiles: expected `list`");
  }
  const { tenant, client } = requireTenant(ctx);
  const resp = await client.requestJson("GET", `/api/tenants/${encodeURIComponent(tenant)}/profiles`);
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}
