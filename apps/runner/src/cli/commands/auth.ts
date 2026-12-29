// `boop auth login|logout|whoami`

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";

import { loadCliConfig, writeCliConfig } from "../config.ts";
import { loadConfigAndClient, requireSession, parseFlags, UsageError, type CliContext } from "../ctx.ts";
import { renderOutput } from "../render.ts";
import { clearSession, loadSession, saveSession, sessionFilePath, type SessionData } from "../session.ts";

const LOGIN_TIMEOUT_MS = 5 * 60_000;

function openBrowser(targetUrl: string): void {
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "rundll32"
          : "xdg-open";
    const args =
      process.platform === "win32"
        ? ["url.dll,FileProtocolHandler", targetUrl]
        : [targetUrl];
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    // Printed URL is the fallback.
  }
}

export async function cmdAuth(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.stdout(
      [
        "boop auth — login, logout, and inspect the current session",
        "",
        "Usage:",
        "  boop auth login <tenant-slug> [--no-switch]",
        "  boop auth logout",
        "  boop auth whoami",
        "",
      ].join("\n"),
    );
    return;
  }

  switch (sub) {
    case "login":
      await cmdAuthLogin(ctx, args.slice(1));
      return;
    case "logout":
      await cmdAuthLogout(ctx, args.slice(1));
      return;
    case "whoami":
      await cmdAuthWhoami(ctx);
      return;
    default:
      throw new UsageError(`boop auth: unknown subcommand ${JSON.stringify(sub)} (expected login, logout, whoami)`);
  }
}

async function cmdAuthLogin(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseFlags(args, { boolFlags: ["--no-switch"] });
  if (parsed.positionals.length !== 1) {
    throw new UsageError("boop auth login: expected exactly one <tenant-slug> argument");
  }
  const slug = parsed.positionals[0]!;
  const noSwitch = parsed.booleans.has("--no-switch");
  const cfg = loadCliConfig(ctx.env);
  const state = crypto.randomBytes(16).toString("hex");

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (reqUrl.searchParams.get("state") !== state) {
      res.writeHead(400);
      res.end("state mismatch");
      return;
    }
    const code = reqUrl.searchParams.get("code");
    if (!code) {
      res.writeHead(400);
      res.end("missing code");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><body><h2>authorized</h2><p>Return to the terminal to continue.</p></body></html>\n");
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("boop: failed to bind loopback OAuth listener");
  }

  const loginParams = new URLSearchParams({
    cli: "1",
    client_id: cfg.oauth_client_id || "boop-cli",
    state,
    port: String(addr.port),
  });
  const loginUrl = `${cfg.api_url}/auth/tenant/${encodeURIComponent(slug)}/login?${loginParams.toString()}`;
  if (ctx.asJSON) {
    ctx.stdout(`${JSON.stringify({ login_url: loginUrl })}\n`);
  } else {
    ctx.stdout(`opening ${loginUrl}\n`);
    ctx.stdout("if the browser does not open, paste the URL above.\n");
  }
  openBrowser(loginUrl);

  const timer = setTimeout(() => {
    rejectCode(new Error(`boop: login timed out after ${LOGIN_TIMEOUT_MS / 60_000}m (no browser redirect)`));
  }, LOGIN_TIMEOUT_MS);

  let code: string;
  try {
    code = await codePromise;
  } finally {
    clearTimeout(timer);
    server.close();
  }

  const { client } = loadConfigAndClient(ctx);
  const qs = new URLSearchParams({ code, state }).toString();
  const payload = await client.requestJson<{
    session_jwt: string;
    tenant_id: string;
    role: string;
    expires_at: string;
  }>("POST", `/auth/tenant/${encodeURIComponent(slug)}/cli-callback?${qs}`, {
    authMode: "none",
    noRefresh: true,
  });

  const session: SessionData = {
    cookie_value: payload.session_jwt,
    tenant_id: payload.tenant_id,
    role: payload.role,
    issued_at: new Date().toISOString(),
    expires_at: payload.expires_at,
  };
  saveSession(session, ctx.env);
  if (!noSwitch) {
    cfg.tenant_id = payload.tenant_id;
    cfg.tenant_role = payload.role;
    writeCliConfig(cfg, ctx.env);
  }
  renderOutput(
    ctx.stdout,
    {
      tenant: payload.tenant_id,
      role: payload.role,
      expires: payload.expires_at,
      switched: !noSwitch,
      session: sessionFilePath(ctx.env),
    },
    ctx.asJSON,
  );
}

async function cmdAuthLogout(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args.length > 0) {
    throw new UsageError("boop auth logout: takes no arguments");
  }
  const existing = loadSession(ctx.env);
  if (existing?.cookie_value) {
    try {
      const { client } = loadConfigAndClient(ctx);
      await client.rawRequest("POST", "/auth/logout", { authMode: "tenant", noRefresh: true });
    } catch {
      // Best-effort server revocation; local clear is guaranteed.
    }
  }
  clearSession(ctx.env);
  renderOutput(ctx.stdout, { status: "logged out" }, ctx.asJSON, () => "logged out (session cleared)\n");
}

async function cmdAuthWhoami(ctx: CliContext): Promise<void> {
  const { client } = requireSession(ctx);
  const me = await client.requestJson("GET", "/api/me");
  renderOutput(ctx.stdout, me, ctx.asJSON);
}
