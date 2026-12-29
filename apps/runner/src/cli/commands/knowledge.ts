// `boop knowledge ...` and `boop rules check <file> [--rules-dir DIR]`

import fs from "node:fs";

import { getFlag, parseFlags, requireAdminRoleLocal, requireTenant, UsageError, type CliContext } from "../ctx.ts";
import { formatKeyValues, renderOutput } from "../render.ts";
import { checkFileRule, DEFAULT_RULES_DIR_RELATIVE, resolveRulesDir } from "../rules-check.ts";

export async function cmdKnowledge(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop knowledge — repo learnings, mined rules, and risk areas",
        "",
        "Usage:",
        "  boop knowledge learnings list",
        "  boop knowledge learnings set <owner>/<repo> --file <path> --revision <n>",
        "  boop knowledge rules list",
        "  boop knowledge rules approve <rule-id>",
        "  boop knowledge rules delete <rule-id>",
        "  boop knowledge risk-areas",
        "",
      ].join("\n"),
    );
    return;
  }

  const { cfg, session, tenant, client } = requireTenant(ctx);
  switch (sub) {
    case "learnings": {
      const op = args[1];
      if (!op || op === "list") {
        const resp = await client.requestJson(
          "GET",
          `/api/tenants/${encodeURIComponent(tenant)}/knowledge/learnings`,
        );
        renderOutput(ctx.stdout, resp, ctx.asJSON);
        return;
      }
      if (op === "set") {
        const parsed = parseFlags(args.slice(2), { valueFlags: ["--file", "--revision"] });
        const repoRef = parsed.positionals[0];
        const filePath = getFlag(parsed, "--file");
        const revRaw = getFlag(parsed, "--revision");
        if (!repoRef || !filePath || revRaw === undefined) {
          throw new UsageError(
            "boop knowledge learnings set: expected <owner>/<repo> --file <path> --revision <n>",
          );
        }
        const [owner, repo] = repoRef.split("/");
        if (!owner || !repo) {
          throw new UsageError(`boop knowledge learnings set: expected <owner>/<repo>, got ${JSON.stringify(repoRef)}`);
        }
        const expectedRevision = Number(revRaw);
        if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
          throw new UsageError("boop knowledge learnings set: --revision must be a non-negative integer");
        }
        requireAdminRoleLocal(session, cfg);
        const body = fs.readFileSync(filePath, "utf8");
        const resp = await client.requestJson(
          "PUT",
          `/api/tenants/${encodeURIComponent(tenant)}/knowledge/learnings/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
          { body: { body, expected_revision: expectedRevision } },
        );
        renderOutput(ctx.stdout, resp, ctx.asJSON);
        return;
      }
      throw new UsageError(`boop knowledge learnings: unknown subcommand ${JSON.stringify(op)}`);
    }
    case "rules": {
      const op = args[1];
      if (!op || op === "list") {
        const resp = await client.requestJson(
          "GET",
          `/api/tenants/${encodeURIComponent(tenant)}/knowledge/rules`,
        );
        renderOutput(ctx.stdout, resp, ctx.asJSON);
        return;
      }
      if (op === "approve") {
        const ruleId = args[2];
        if (!ruleId) throw new UsageError("boop knowledge rules approve: expected <rule-id>");
        requireAdminRoleLocal(session, cfg);
        const resp = await client.requestJson(
          "POST",
          `/api/tenants/${encodeURIComponent(tenant)}/knowledge/rules/${encodeURIComponent(ruleId)}/approve`,
        );
        renderOutput(ctx.stdout, resp, ctx.asJSON);
        return;
      }
      if (op === "delete") {
        const ruleId = args[2];
        if (!ruleId) throw new UsageError("boop knowledge rules delete: expected <rule-id>");
        requireAdminRoleLocal(session, cfg);
        const resp = await client.requestJson(
          "DELETE",
          `/api/tenants/${encodeURIComponent(tenant)}/knowledge/rules/${encodeURIComponent(ruleId)}`,
        );
        renderOutput(ctx.stdout, resp ?? { deleted: ruleId }, ctx.asJSON);
        return;
      }
      throw new UsageError(`boop knowledge rules: unknown subcommand ${JSON.stringify(op)}`);
    }
    case "risk-areas": {
      const resp = await client.requestJson(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/knowledge/risk-areas`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    default:
      throw new UsageError(`boop knowledge: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdRules(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "usage: boop rules check <file> [--rules-dir DIR]",
        "",
        "Prints the per-language rule that wins <file>, and the rule file it",
        "came from. Works locally and inside the compiled standalone binary.",
        "",
        "The rules directory is searched from --rules-dir, BOOP_RULES_DIR,",
        "the enclosing repository checkout, or the bundled skill catalog.",
        "",
      ].join("\n"),
    );
    return;
  }
  if (sub !== "check") {
    throw new UsageError(`boop rules: unknown subcommand ${JSON.stringify(sub)} (expected check)`);
  }
  const parsed = parseFlags(args.slice(1), { valueFlags: ["--rules-dir"] });
  const target = parsed.positionals[0];
  if (!target || parsed.positionals.length !== 1) {
    throw new UsageError("boop rules check: expected <file> (see --help)");
  }
  const dir = await resolveRulesDir(getFlag(parsed, "--rules-dir"), ctx.env);
  if (!dir) {
    throw new Error(
      `boop rules check: no rules directory found (expected ${DEFAULT_RULES_DIR_RELATIVE}; pass --rules-dir or set BOOP_RULES_DIR)`,
    );
  }
  const result = await checkFileRule(dir, target);
  renderOutput(ctx.stdout, result, ctx.asJSON, () =>
    formatKeyValues([
      ["file", result.file],
      ["language", result.language],
      ["rule", result.rule],
      ["globs", result.globs.join(", ") || "(none)"],
      ["catalog", result.catalog],
    ]),
  );
}
