// `boop config show|path|set`, `boop health`, `boop version`

import { configPath, loadCliConfig, writeCliConfig } from "../config.ts";
import { getFlag, loadConfigAndClient, parseFlags, UsageError, type CliContext } from "../ctx.ts";
import { formatKeyValues, renderOutput } from "../render.ts";
import { isSessionExpired, loadSession, sessionFilePath } from "../session.ts";

export async function cmdConfig(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop config — inspect or update CLI configuration",
        "",
        "Usage:",
        "  boop config show",
        "  boop config path",
        "  boop config set [--api-url URL] [--session-file PATH] [--oauth-client-id ID]",
        "",
      ].join("\n"),
    );
    return;
  }

  switch (sub) {
    case "show": {
      if (args.length > 1) throw new UsageError("boop config show: takes no arguments");
      const cfg = loadCliConfig(ctx.env);
      const s = loadSession(ctx.env);
      const sessionState = !s
        ? "(none)"
        : isSessionExpired(s.expires_at)
          ? "expired"
          : `present (${s.expires_at})`;
      const data = {
        config_file: configPath(ctx.env),
        api_url: cfg.api_url,
        session_file: sessionFilePath(ctx.env),
        session: sessionState,
        tenant_id: cfg.tenant_id || "(unset)",
        tenant_role: cfg.tenant_role || "(unset)",
        oauth_client_id: cfg.oauth_client_id,
        offline: cfg.offline || ctx.offline,
      };
      renderOutput(ctx.stdout, data, ctx.asJSON, () =>
        formatKeyValues([
          ["config file", data.config_file],
          ["api_url", data.api_url],
          ["session file", data.session_file],
          ["session", data.session],
          ["tenant_id", data.tenant_id],
          ["tenant_role", data.tenant_role],
          ["oauth_client_id", data.oauth_client_id],
          ["offline", data.offline],
        ]),
      );
      return;
    }
    case "path": {
      if (args.length > 1) throw new UsageError("boop config path: takes no arguments");
      const p = configPath(ctx.env);
      renderOutput(ctx.stdout, { path: p }, ctx.asJSON, () => `${p}\n`);
      return;
    }
    case "set": {
      const parsed = parseFlags(args.slice(1), {
        valueFlags: ["--api-url", "--session-file", "--oauth-client-id"],
      });
      if (parsed.positionals.length > 0) {
        throw new UsageError("boop config set: unexpected arguments (flags only)");
      }
      const apiUrl = getFlag(parsed, "--api-url");
      const sessionFile = getFlag(parsed, "--session-file");
      const clientId = getFlag(parsed, "--oauth-client-id");
      if (!apiUrl && !sessionFile && !clientId) {
        throw new UsageError(
          "boop config set: nothing to set (try --api-url, --session-file, --oauth-client-id)",
        );
      }
      if (apiUrl) {
        let u: URL;
        try {
          u = new URL(apiUrl);
        } catch {
          throw new UsageError(`boop config set: --api-url: invalid URL ${JSON.stringify(apiUrl)}`);
        }
        if (!u.protocol || !u.host) {
          throw new UsageError(`boop config set: --api-url: invalid URL ${JSON.stringify(apiUrl)}`);
        }
      }
      const cfg = loadCliConfig(ctx.env);
      if (apiUrl) cfg.api_url = apiUrl;
      if (sessionFile) cfg.session_file = sessionFile;
      if (clientId) cfg.oauth_client_id = clientId;
      const written = writeCliConfig(cfg, ctx.env);
      renderOutput(ctx.stdout, { path: written }, ctx.asJSON, () => `wrote ${written}\n`);
      return;
    }
    default:
      throw new UsageError(`boop config: unknown subcommand ${JSON.stringify(sub)} (expected show, path, set)`);
  }
}

export async function cmdHealth(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new UsageError("boop health: takes no arguments");
  const { client } = loadConfigAndClient(ctx);
  await client.requestText("GET", "/health", { authMode: "none" });
  renderOutput(ctx.stdout, { status: "ok" }, ctx.asJSON, () => "boop receiver: ok\n");
}

export async function cmdVersionRemote(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new UsageError("boop version: takes no arguments");
  const { client } = loadConfigAndClient(ctx);
  const remote = await client.requestJson("GET", "/api/version", { authMode: "none" });
  renderOutput(ctx.stdout, { cli: ctx.version, receiver: remote }, ctx.asJSON);
}
