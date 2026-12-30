// `boop runs list|get|findings|telemetry|events|event-detail|lifecycle|summary|prompt|rerun`

import { buildQuery } from "../client.ts";
import { getFlag, parseFlags, requireSession, requireTenant, UsageError, type CliContext } from "../ctx.ts";
import { formatTable, renderOutput } from "../render.ts";

export async function cmdRuns(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop runs — inspect and manage review runs",
        "",
        "Usage:",
        "  boop runs list [--owner O] [--repo R] [--status S] [--mine] [--from T] [--to T] [--limit N] [--cursor C]",
        "  boop runs get <run-id>",
        "  boop runs findings <run-id>",
        "  boop runs telemetry <run-id>",
        "  boop runs events <run-id>",
        "  boop runs event-detail <run-id> <span-id>",
        "  boop runs lifecycle <run-id>",
        "  boop runs summary <run-id>",
        "  boop runs prompt <run-id> [--include actionable|posted|all]",
        "  boop runs rerun <run-id> --reason <text> [--yes]",
        "",
      ].join("\n"),
    );
    return;
  }

  switch (sub) {
    case "list": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--owner", "--repo", "--status", "--from", "--to", "--limit", "--cursor"],
        boolFlags: ["--mine", "--triggered-by"],
      });
      const { tenant, client } = requireTenant(ctx);
      const mine = parsed.booleans.has("--mine") || parsed.booleans.has("--triggered-by");
      const qs = buildQuery({
        owner: getFlag(parsed, "--owner"),
        repo: getFlag(parsed, "--repo"),
        status: getFlag(parsed, "--status"),
        triggered_by: mine ? "me" : undefined,
        from: getFlag(parsed, "--from"),
        to: getFlag(parsed, "--to"),
        limit: getFlag(parsed, "--limit"),
        cursor: getFlag(parsed, "--cursor"),
      });
      const resp = await client.requestJson<{ runs?: Array<Record<string, unknown>> }>(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/runs${qs}`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON, () =>
        formatTable(resp.runs ?? [], [
          { header: "ID", key: "id" },
          { header: "OWNER", key: "owner" },
          { header: "REPO", key: "repo" },
          { header: "PR", key: "pr_number" },
          { header: "STATUS", key: "status" },
          { header: "STARTED", key: "started_at" },
        ]),
      );
      return;
    }
    case "get":
    case "findings":
    case "telemetry":
    case "events":
    case "lifecycle":
    case "summary": {
      const runId = args[1];
      if (!runId || args.length !== 2) {
        throw new UsageError(`boop runs ${sub}: expected exactly one <run-id> argument`);
      }
      const { tenant, client } = requireTenant(ctx);
      const suffix = sub === "get" ? "" : `/${sub}`;
      const resp = await client.requestJson(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/runs/${encodeURIComponent(runId)}${suffix}`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "event-detail": {
      const runId = args[1];
      const spanId = args[2];
      if (!runId || !spanId || args.length !== 3) {
        throw new UsageError("boop runs event-detail: expected <run-id> <span-id>");
      }
      const { tenant, client } = requireTenant(ctx);
      const resp = await client.requestJson(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(spanId)}/detail`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "prompt": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--include"] });
      const runId = parsed.positionals[0];
      if (!runId || parsed.positionals.length !== 1) {
        throw new UsageError("boop runs prompt: expected exactly one <run-id> argument");
      }
      const include = getFlag(parsed, "--include");
      if (include && include !== "actionable" && include !== "posted" && include !== "all") {
        throw new UsageError("boop runs prompt: --include must be one of: actionable, posted, all");
      }
      const { tenant, client } = requireTenant(ctx);
      const qs = buildQuery({ include });
      const resp = await client.requestJson<{ prompt: string }>(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/runs/${encodeURIComponent(runId)}/fix-prompt${qs}`,
      );
      if (ctx.asJSON) {
        renderOutput(ctx.stdout, resp, true);
      } else {
        ctx.stdout(resp.prompt);
      }
      return;
    }
    case "rerun": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--reason"], boolFlags: ["--yes"] });
      const runId = parsed.positionals[0];
      if (!runId) {
        throw new UsageError("boop runs rerun: expected <run-id> --reason <text> [--yes]");
      }
      const reason = getFlag(parsed, "--reason");
      if (!reason) {
        throw new UsageError("boop runs rerun: --reason is required");
      }
      const yes = parsed.booleans.has("--yes");
      const { client } = requireSession(ctx);
      if (!yes) {
        const preview = await client.requestJson(
          "GET",
          `/api/admin/runs/${encodeURIComponent(runId)}/rerun-preview`,
          { authMode: "admin" },
        );
        renderOutput(ctx.stdout, preview, ctx.asJSON);
        if (!ctx.asJSON) {
          ctx.stdout(
            `\nto confirm, re-run with --yes and a --reason:\n  boop runs rerun ${runId} --reason ${JSON.stringify(reason)} --yes\n`,
          );
        }
        return;
      }
      const resp = await client.requestJson(
        "POST",
        `/api/admin/runs/${encodeURIComponent(runId)}/rerun`,
        { body: { confirm: true, reason }, authMode: "admin" },
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop runs: unknown subcommand ${JSON.stringify(sub)}`);
  }
}
