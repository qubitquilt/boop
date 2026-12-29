// Platform Admin Console (`admin.booppr.com`) parity commands + legacy top-level aliases.

import { buildQuery } from "../client.ts";
import { getFlag, parseFlags, parseJsonBody, requireSession, UsageError, type CliContext } from "../ctx.ts";
import { renderOutput } from "../render.ts";

export async function cmdAdmin(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop admin — platform admin operations (admin.booppr.com)",
        "",
        "Usage:",
        "  boop admin system health",
        "  boop admin metrics [summary|series|by-tenant|models] [--from T] [--to T] [--bucket B]",
        "  boop admin billing",
        "  boop admin audit [--action A] [--tenant T] [--from T] [--to T] [--limit N] [--cursor C]",
        "  boop admin tenants list|get|config get <id>|config set <id> <field> <json>|pause|resume|repos|members|runs|prs|reports|audit|kpis ...",
        "  boop admin runs list|get|events|lifecycle|logs|artifact|rerun <id> --reason <text> [--yes]|cancel <id> --reason <text> ...",
        "  boop admin retros list|get|themes ...",
        "  boop admin flags list | set <tenant> <flag> --json-body <json> | delete <tenant> <flag>",
        "  boop admin admins list | add --json-body <json> | remove <sub>",
        "  boop admin personas list | get <id> | update <id> --json-body <json> | preview <id>",
        "  boop admin profiles list",
        "  boop admin skills list | get <name> | update <name> --json-body <json>",
        "  boop admin tiers update <tier> --json-body <json>",
        "  boop admin pr-type-experts list | update <pr-type> --json-body <json>",
        "  boop admin secret-rotation",
        "",
      ].join("\n"),
    );
    return;
  }

  const { client } = requireSession(ctx);
  switch (sub) {
    case "system": {
      if (args[1] !== "health") throw new UsageError("boop admin system: expected `health`");
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", "/api/admin/system/health", { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    }
    case "metrics": {
      const kind = args[1] && !args[1].startsWith("-") ? args[1] : "summary";
      const rest = args[1] && !args[1].startsWith("-") ? args.slice(2) : args.slice(1);
      const parsed = parseFlags(rest, { valueFlags: ["--from", "--to", "--bucket"] });
      const qs = buildQuery({
        from: getFlag(parsed, "--from"),
        to: getFlag(parsed, "--to"),
        bucket: getFlag(parsed, "--bucket"),
      });
      const routeMap: Record<string, string> = {
        summary: "/api/admin/metrics",
        series: "/api/admin/metrics/series",
        "by-tenant": "/api/admin/metrics/by-tenant",
        models: "/api/admin/metrics/models",
      };
      const path = routeMap[kind];
      if (!path) throw new UsageError(`boop admin metrics: unknown view ${JSON.stringify(kind)}`);
      renderOutput(ctx.stdout, await client.requestJson("GET", `${path}${qs}`, { authMode: "admin" }), ctx.asJSON);
      return;
    }
    case "billing":
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", "/api/admin/billing", { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    case "audit": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--action", "--tenant", "--from", "--to", "--limit", "--cursor"],
      });
      const qs = buildQuery({
        action: getFlag(parsed, "--action"),
        tenant_id: getFlag(parsed, "--tenant"),
        from: getFlag(parsed, "--from"),
        to: getFlag(parsed, "--to"),
        limit: getFlag(parsed, "--limit"),
        cursor: getFlag(parsed, "--cursor"),
      });
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `/api/admin/audit${qs}`, { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    }
    case "secret-rotation":
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", "/api/admin/settings/secret-rotation", { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    case "tenants":
      await cmdAdminTenants(ctx, args.slice(1));
      return;
    case "runs":
      await cmdAdminRuns(ctx, args.slice(1));
      return;
    case "retros":
      await cmdRetros(ctx, args.slice(1));
      return;
    case "flags":
      await cmdAdminFlags(ctx, args.slice(1));
      return;
    case "admins":
      await cmdAdminAdmins(ctx, args.slice(1));
      return;
    case "personas":
      await cmdAdminPersonas(ctx, args.slice(1));
      return;
    case "profiles":
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", "/api/admin/profiles", { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    case "skills":
      await cmdAdminSkills(ctx, args.slice(1));
      return;
    case "tiers": {
      if (args[1] !== "update" || !args[2]) {
        throw new UsageError("boop admin tiers: expected `update <tier> --json-body <json>`");
      }
      const parsed = parseFlags(args.slice(3), { valueFlags: ["--json-body"] });
      const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin tiers update");
      renderOutput(
        ctx.stdout,
        await client.requestJson("PATCH", `/api/admin/tiers/${encodeURIComponent(args[2])}`, {
          body,
          authMode: "admin",
        }),
        ctx.asJSON,
      );
      return;
    }
    case "pr-type-experts": {
      const op = args[1] ?? "list";
      if (op === "list") {
        renderOutput(
          ctx.stdout,
          await client.requestJson("GET", "/api/admin/pr_type_experts", { authMode: "admin" }),
          ctx.asJSON,
        );
        return;
      }
      if (op === "update" && args[2]) {
        const parsed = parseFlags(args.slice(3), { valueFlags: ["--json-body"] });
        const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin pr-type-experts update");
        renderOutput(
          ctx.stdout,
          await client.requestJson("PUT", `/api/admin/pr_type_experts/${encodeURIComponent(args[2])}`, {
            body,
            authMode: "admin",
          }),
          ctx.asJSON,
        );
        return;
      }
      throw new UsageError("boop admin pr-type-experts: expected `list` or `update <pr-type> --json-body <json>`");
    }
    default:
      throw new UsageError(`boop admin: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

async function cmdAdminTenants(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  const id = args[1];
  if (op === "list") {
    renderOutput(
      ctx.stdout,
      await client.requestJson("GET", "/api/admin/tenants", { authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  if (!id) throw new UsageError(`boop admin tenants ${op}: expected <tenant-id>`);
  const base = `/api/admin/tenants/${encodeURIComponent(id)}`;
  switch (op) {
    case "get":
      renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
      return;
    case "pause":
    case "resume":
      renderOutput(ctx.stdout, await client.requestJson("POST", `${base}/${op}`, { authMode: "admin" }), ctx.asJSON);
      return;
    case "repos":
    case "members":
    case "runs":
    case "prs":
    case "audit":
    case "kpis":
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${op}`, { authMode: "admin" }), ctx.asJSON);
      return;
    case "reports": {
      const dim = args[2];
      if (!dim) throw new UsageError("boop admin tenants reports: expected <tenant-id> <dimension>");
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `${base}/reports/${encodeURIComponent(dim)}`, { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    }
    case "config": {
      const cfgOp = args[1];
      const tid = args[2];
      if (!cfgOp || !tid) {
        throw new UsageError("boop admin tenants config: expected `get <id>` or `set <id> <field> <json>`");
      }
      const cfgBase = `/api/admin/tenants/${encodeURIComponent(tid)}/config`;
      if (cfgOp === "get") {
        renderOutput(ctx.stdout, await client.requestJson("GET", cfgBase, { authMode: "admin" }), ctx.asJSON);
        return;
      }
      if (cfgOp === "set" && args[3] && args[4] !== undefined) {
        const raw = args[4];
        const body = raw.startsWith("{") || raw.startsWith("[") ? JSON.parse(raw) : raw;
        renderOutput(
          ctx.stdout,
          await client.requestJson("PATCH", `${cfgBase}/${encodeURIComponent(args[3])}`, {
            body,
            authMode: "admin",
          }),
          ctx.asJSON,
        );
        return;
      }
      throw new UsageError("boop admin tenants config: expected `get <id>` or `set <id> <field> <json>`");
    }
    default:
      throw new UsageError(`boop admin tenants: unknown subcommand ${JSON.stringify(op)}`);
  }
}

async function cmdAdminRuns(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  if (op === "list") {
    const parsed = parseFlags(args.slice(1), {
      valueFlags: ["--tenant", "--status", "--from", "--to", "--limit", "--cursor"],
    });
    const qs = buildQuery({
      tenant_id: getFlag(parsed, "--tenant"),
      status: getFlag(parsed, "--status"),
      from: getFlag(parsed, "--from"),
      to: getFlag(parsed, "--to"),
      limit: getFlag(parsed, "--limit"),
      cursor: getFlag(parsed, "--cursor"),
    });
    renderOutput(
      ctx.stdout,
      await client.requestJson("GET", `/api/admin/runs${qs}`, { authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  const id = args[1];
  if (!id) throw new UsageError(`boop admin runs ${op}: expected <run-id>`);
  const base = `/api/admin/runs/${encodeURIComponent(id)}`;
  switch (op) {
    case "get":
      renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
      return;
    case "events":
    case "lifecycle":
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${op}`, { authMode: "admin" }), ctx.asJSON);
      return;
    case "logs": {
      const parsed = parseFlags(args.slice(2), { boolFlags: ["--raw", "--stream"] });
      if (parsed.booleans.has("--stream")) {
        await client.streamSse(`${base}/logs/stream`, (chunk) => ctx.stdout(chunk), { authMode: "admin" });
        return;
      }
      if (parsed.booleans.has("--raw")) {
        const text = await client.requestText("GET", `${base}/logs/raw`, { authMode: "admin" });
        ctx.stdout(text);
        return;
      }
      renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/logs`, { authMode: "admin" }), ctx.asJSON);
      return;
    }
    case "artifact": {
      const artifactId = args[2];
      if (!artifactId) throw new UsageError("boop admin runs artifact: expected <run-id> <artifact-id>");
      const text = await client.requestText(
        "GET",
        `${base}/artifacts/${encodeURIComponent(artifactId)}/raw`,
        { authMode: "admin" },
      );
      ctx.stdout(text);
      return;
    }
    case "rerun":
    case "cancel": {
      const parsed = parseFlags(args.slice(2), { valueFlags: ["--reason"], boolFlags: ["--yes"] });
      const reason = getFlag(parsed, "--reason");
      if (!reason) throw new UsageError(`boop admin runs ${op}: --reason is required`);
      if (op === "rerun" && !parsed.booleans.has("--yes")) {
        renderOutput(
          ctx.stdout,
          await client.requestJson("GET", `${base}/rerun-preview`, { authMode: "admin" }),
          ctx.asJSON,
        );
        if (!ctx.asJSON) {
          ctx.stdout(
            `\nto confirm, re-run with --yes and a --reason:\n  boop admin runs rerun ${id} --reason ${JSON.stringify(reason)} --yes\n`,
          );
        }
        return;
      }
      renderOutput(
        ctx.stdout,
        await client.requestJson("POST", `${base}/${op}`, {
          body: { confirm: true, reason },
          authMode: "admin",
        }),
        ctx.asJSON,
      );
      return;
    }
    default:
      throw new UsageError(`boop admin runs: unknown subcommand ${JSON.stringify(op)}`);
  }
}

async function cmdAdminFlags(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  const base = "/api/admin/settings/flags";
  if (op === "list") {
    renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
    return;
  }
  if (op === "set") {
    const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
    const [tenantId, flagKey] = parsed.positionals;
    if (!tenantId || !flagKey) {
      throw new UsageError("boop admin flags set: expected <tenant-id> <flag-key> --json-body <json>");
    }
    const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin flags set");
    renderOutput(
      ctx.stdout,
      await client.requestJson("PUT", `${base}/${encodeURIComponent(tenantId)}/${encodeURIComponent(flagKey)}`, {
        body,
        authMode: "admin",
      }),
      ctx.asJSON,
    );
    return;
  }
  if (op === "delete") {
    const [tenantId, flagKey] = args.slice(1);
    if (!tenantId || !flagKey) {
      throw new UsageError("boop admin flags delete: expected <tenant-id> <flag-key>");
    }
    renderOutput(
      ctx.stdout,
      (await client.requestJson("DELETE", `${base}/${encodeURIComponent(tenantId)}/${encodeURIComponent(flagKey)}`, {
        authMode: "admin",
      })) ?? { deleted: `${tenantId}/${flagKey}` },
      ctx.asJSON,
    );
    return;
  }
  throw new UsageError(`boop admin flags: unknown subcommand ${JSON.stringify(op)}`);
}

async function cmdAdminAdmins(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  const base = "/api/admin/settings/admins";
  if (op === "list") {
    renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
    return;
  }
  if (op === "add") {
    const parsed = parseFlags(args.slice(1), { valueFlags: ["--json-body"] });
    const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin admins add");
    renderOutput(ctx.stdout, await client.requestJson("POST", base, { body, authMode: "admin" }), ctx.asJSON);
    return;
  }
  if (op === "remove" && args[1]) {
    renderOutput(
      ctx.stdout,
      (await client.requestJson("DELETE", `${base}/${encodeURIComponent(args[1])}`, { authMode: "admin" })) ?? {
        removed: args[1],
      },
      ctx.asJSON,
    );
    return;
  }
  throw new UsageError("boop admin admins: expected `list`, `add --json-body <json>`, or `remove <sub>`");
}

async function cmdAdminPersonas(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  const base = "/api/admin/personas";
  if (op === "list") {
    renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
    return;
  }
  const id = args[1];
  if (!id) throw new UsageError(`boop admin personas ${op}: expected <id>`);
  if (op === "get") {
    renderOutput(ctx.stdout, await client.requestJson("GET", `${base}/${encodeURIComponent(id)}`, { authMode: "admin" }), ctx.asJSON);
    return;
  }
  if (op === "update") {
    const parsed = parseFlags(args.slice(2), { valueFlags: ["--json-body"] });
    const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin personas update");
    renderOutput(
      ctx.stdout,
      await client.requestJson("PATCH", `${base}/${encodeURIComponent(id)}`, { body, authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  if (op === "preview") {
    const parsed = parseFlags(args.slice(2), { valueFlags: ["--json-body"] });
    const raw = getFlag(parsed, "--json-body");
    const body = raw ? parseJsonBody(raw, "admin personas preview") : {};
    renderOutput(
      ctx.stdout,
      await client.requestJson("POST", `${base}/${encodeURIComponent(id)}/preview`, { body, authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  throw new UsageError(`boop admin personas: unknown subcommand ${JSON.stringify(op)}`);
}

async function cmdAdminSkills(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const op = args[0] ?? "list";
  const base = "/api/admin/skills";
  if (op === "list") {
    renderOutput(ctx.stdout, await client.requestJson("GET", base, { authMode: "admin" }), ctx.asJSON);
    return;
  }
  const name = args[1];
  if (!name) throw new UsageError(`boop admin skills ${op}: expected <name>`);
  if (op === "get") {
    renderOutput(
      ctx.stdout,
      await client.requestJson("GET", `${base}/${encodeURIComponent(name)}`, { authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  if (op === "update") {
    const parsed = parseFlags(args.slice(2), { valueFlags: ["--json-body"] });
    const body = parseJsonBody(getFlag(parsed, "--json-body"), "admin skills update");
    renderOutput(
      ctx.stdout,
      await client.requestJson("PATCH", `${base}/${encodeURIComponent(name)}`, { body, authMode: "admin" }),
      ctx.asJSON,
    );
    return;
  }
  throw new UsageError(`boop admin skills: unknown subcommand ${JSON.stringify(op)}`);
}

// --- Top-level legacy/convenience aliases ---

export async function cmdRetros(ctx: CliContext, args: readonly string[]): Promise<void> {
  const { client } = requireSession(ctx);
  const sub = args[0] ?? "list";
  switch (sub) {
    case "list": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--stratum", "--status", "--tenant", "--from", "--to", "--cursor", "--limit"],
      });
      const qs = buildQuery({
        stratum: getFlag(parsed, "--stratum"),
        status: getFlag(parsed, "--status"),
        tenant_id: getFlag(parsed, "--tenant"),
        from: getFlag(parsed, "--from"),
        to: getFlag(parsed, "--to"),
        cursor: getFlag(parsed, "--cursor"),
        limit: getFlag(parsed, "--limit"),
      });
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `/api/admin/retrospectives${qs}`, { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    }
    case "get": {
      if (!args[1]) throw new UsageError("boop retros get: expected <id>");
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `/api/admin/retrospectives/${encodeURIComponent(args[1])}`, {
          authMode: "admin",
        }),
        ctx.asJSON,
      );
      return;
    }
    case "themes": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--subsystem", "--since", "--min-occurrences", "--limit"],
      });
      const subsystem = getFlag(parsed, "--subsystem");
      const minOccurrences = getFlag(parsed, "--min-occurrences");
      if (!subsystem && !minOccurrences) {
        throw new UsageError(
          "boop retros themes: requires --subsystem or --min-occurrences",
        );
      }
      const qs = buildQuery({
        subsystem,
        since: getFlag(parsed, "--since"),
        min_occurrences: minOccurrences,
        limit: getFlag(parsed, "--limit"),
      });
      renderOutput(
        ctx.stdout,
        await client.requestJson("GET", `/api/admin/retro-themes${qs}`, { authMode: "admin" }),
        ctx.asJSON,
      );
      return;
    }
    default:
      throw new UsageError(`boop retros: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdReviews(ctx: CliContext): Promise<void> {
  const { client } = requireSession(ctx);
  renderOutput(ctx.stdout, await client.requestJson("GET", "/api/reviews", { authMode: "admin" }), ctx.asJSON);
}

export async function cmdInstallations(ctx: CliContext): Promise<void> {
  const { client } = requireSession(ctx);
  renderOutput(
    ctx.stdout,
    await client.requestJson("GET", "/api/installations", { authMode: "admin" }),
    ctx.asJSON,
  );
}

export async function cmdStats(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseFlags(args, { valueFlags: ["--from", "--to", "--bucket"] });
  const { client } = requireSession(ctx);
  const qs = buildQuery({
    from: getFlag(parsed, "--from"),
    to: getFlag(parsed, "--to"),
    bucket: getFlag(parsed, "--bucket"),
  });
  renderOutput(ctx.stdout, await client.requestJson("GET", `/api/stats${qs}`, { authMode: "admin" }), ctx.asJSON);
}
