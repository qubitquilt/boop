// Tenant Console analytics commands: reports, audit, kpis.

import { buildQuery } from "../client.ts";
import { getFlag, parseFlags, requireTenant, UsageError, type CliContext } from "../ctx.ts";
import { renderOutput } from "../render.ts";

export async function cmdReports(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseFlags(args, { valueFlags: ["--from", "--to"] });
  const dimension = parsed.positionals[0];
  if (!dimension) {
    throw new UsageError("boop reports: expected <dimension> [--from T] [--to T]");
  }
  const { tenant, client } = requireTenant(ctx);
  const qs = buildQuery({ from: getFlag(parsed, "--from"), to: getFlag(parsed, "--to") });
  const resp = await client.requestJson(
    "GET",
    `/api/tenants/${encodeURIComponent(tenant)}/reports/${encodeURIComponent(dimension)}${qs}`,
  );
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}

export async function cmdAudit(ctx: CliContext, args: readonly string[]): Promise<void> {
  const rest = args[0] === "list" ? args.slice(1) : args;
  const parsed = parseFlags(rest, { valueFlags: ["--action", "--from", "--to", "--limit", "--cursor"] });
  const { tenant, client } = requireTenant(ctx);
  const qs = buildQuery({
    action: getFlag(parsed, "--action"),
    from: getFlag(parsed, "--from"),
    to: getFlag(parsed, "--to"),
    limit: getFlag(parsed, "--limit"),
    cursor: getFlag(parsed, "--cursor"),
  });
  const resp = await client.requestJson(
    "GET",
    `/api/tenants/${encodeURIComponent(tenant)}/audit${qs}`,
  );
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}

export async function cmdKpis(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseFlags(args, { valueFlags: ["--from", "--to"] });
  const { tenant, client } = requireTenant(ctx);
  const qs = buildQuery({ from: getFlag(parsed, "--from"), to: getFlag(parsed, "--to") });
  const resp = await client.requestJson(
    "GET",
    `/api/tenants/${encodeURIComponent(tenant)}/kpis${qs}`,
  );
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}
