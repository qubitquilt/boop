// `boop prs list|get|review|prompt` and `boop feedback post`

import { buildQuery } from "../client.ts";
import {
  getAllFlags,
  getFlag,
  parseFlags,
  parsePRRef,
  requireTenant,
  UsageError,
  type CliContext,
} from "../ctx.ts";
import { formatTable, renderOutput } from "../render.ts";

export async function cmdPRs(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop prs — tracked PRs, hosted review triggers, and fix prompts",
        "",
        "Usage:",
        "  boop prs list [--repo R] [--status S] [--limit N] [--cursor C]",
        "  boop prs get <owner/repo#number>",
        "  boop prs review <owner/repo#number>",
        "  boop prs prompt <owner/repo#number> [--state open|resolved|not-verifiable|all] [--severity ...]",
        "",
      ].join("\n"),
    );
    return;
  }

  switch (sub) {
    case "list": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--repo", "--status", "--limit", "--cursor"],
      });
      const { tenant, client } = requireTenant(ctx);
      const qs = buildQuery({
        repo: getFlag(parsed, "--repo"),
        status: getFlag(parsed, "--status"),
        limit: getFlag(parsed, "--limit"),
        cursor: getFlag(parsed, "--cursor"),
      });
      const resp = await client.requestJson<{ prs?: Array<Record<string, unknown>> }>(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/prs${qs}`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON, () =>
        formatTable(resp.prs ?? [], [
          { header: "OWNER", key: "owner" },
          { header: "REPO", key: "repo" },
          { header: "NUMBER", key: "pr_number" },
          { header: "STATUS", key: "status" },
          { header: "TITLE", key: "title" },
        ]),
      );
      return;
    }
    case "get": {
      if (!args[1] || args.length !== 2) {
        throw new UsageError("boop prs get: expected <owner>/<repo>#<number>");
      }
      const { owner, repo, number } = parsePRRef(args[1]);
      const { tenant, client } = requireTenant(ctx);
      const resp = await client.requestJson(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON);
      return;
    }
    case "review": {
      if (!args[1] || args.length !== 2) {
        throw new UsageError("boop prs review: expected <owner>/<repo>#<number>");
      }
      const { owner, repo, number } = parsePRRef(args[1]);
      const { tenant, client } = requireTenant(ctx);
      const resp = await client.requestJson<{ run_id?: string; status?: string }>(
        "POST",
        `/api/tenants/${encodeURIComponent(tenant)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/review`,
      );
      renderOutput(ctx.stdout, resp, ctx.asJSON, () => {
        const id = resp.run_id ?? "(pending id)";
        const status = resp.status ?? "(pending)";
        return `run accepted: ${id} (status ${status})\nfollow up with: boop runs get ${id}\n`;
      });
      return;
    }
    case "prompt": {
      const parsed = parseFlags(args.slice(1), { valueFlags: ["--state", "--severity"] });
      const ref = parsed.positionals[0];
      if (!ref || parsed.positionals.length !== 1) {
        throw new UsageError("boop prs prompt: expected <owner>/<repo>#<number>");
      }
      const { owner, repo, number } = parsePRRef(ref);
      const state = getFlag(parsed, "--state");
      if (state && !["open", "resolved", "not-verifiable", "all"].includes(state)) {
        throw new UsageError("boop prs prompt: --state must be one of: open, resolved, not-verifiable, all");
      }
      const severity = getFlag(parsed, "--severity");
      if (severity) {
        for (const part of severity.split(",")) {
          if (!["blocking", "follow-up", "optional", "info"].includes(part.trim())) {
            throw new UsageError(
              `boop prs prompt: --severity: unknown severity ${JSON.stringify(part)} (blocking, follow-up, optional, info)`,
            );
          }
        }
      }
      const { tenant, client } = requireTenant(ctx);
      const qs = buildQuery({ state, severity });
      const resp = await client.requestJson<{ prompt: string }>(
        "GET",
        `/api/tenants/${encodeURIComponent(tenant)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/fix-prompt${qs}`,
      );
      if (ctx.asJSON) {
        renderOutput(ctx.stdout, resp, true);
      } else {
        ctx.stdout(resp.prompt);
      }
      return;
    }
    default:
      throw new UsageError(`boop prs: unknown subcommand ${JSON.stringify(sub)}`);
  }
}

export async function cmdFeedback(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args[0] !== "post") {
    throw new UsageError("boop feedback: expected `post <run-id> --rating <1-5> --category <cat>`");
  }
  const parsed = parseFlags(args.slice(1), {
    valueFlags: ["--rating", "--category", "--comment", "--finding"],
  });
  const runId = parsed.positionals[0];
  if (!runId || parsed.positionals.length !== 1) {
    throw new UsageError("boop feedback post: expected <run-id>");
  }
  const rating = Number(getFlag(parsed, "--rating"));
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new UsageError("boop feedback post: --rating is required (1-5)");
  }
  const category = getFlag(parsed, "--category");
  if (!category || !["wrong", "noisy", "missed", "outdated", "other"].includes(category)) {
    throw new UsageError("boop feedback post: --category is required (wrong|noisy|missed|outdated|other)");
  }
  const comment = getFlag(parsed, "--comment") ?? "";
  const findingsRaw = getAllFlags(parsed, "--finding");
  const findingPks = findingsRaw.map((v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) {
      throw new UsageError(`boop feedback post: --finding must be a positive integer, got ${JSON.stringify(v)}`);
    }
    return n;
  });

  const { tenant, client } = requireTenant(ctx);
  const body: Record<string, unknown> = { rating, category, comment };
  if (findingPks.length > 0) body.finding_pks = findingPks;
  const resp = await client.requestJson(
    "POST",
    `/api/tenants/${encodeURIComponent(tenant)}/runs/${encodeURIComponent(runId)}/feedback`,
    { body },
  );
  renderOutput(ctx.stdout, resp, ctx.asJSON);
}
