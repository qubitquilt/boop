// Shared CLI context, errors, flag parsing, and PR ref parsing.

import { BoopCliClient } from "./client.ts";
import { loadCliConfig, type ResolvedConfig } from "./config.ts";
import { loadSession, saveSession, isSessionExpired, type SessionData } from "./session.ts";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface CliContext {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  asJSON: boolean;
  offline: boolean;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  version: string;
  fetchImpl?: typeof fetch;
}

export function loadConfigAndClient(ctx: CliContext): {
  cfg: ResolvedConfig;
  session: SessionData | null;
  client: BoopCliClient;
} {
  const cfg = loadCliConfig(ctx.env);
  const session = loadSession(ctx.env);
  const client = new BoopCliClient({
    baseUrl: cfg.api_url,
    timeoutMs: ctx.timeoutMs,
    session,
    onSessionRefresh: (updated) => {
      saveSession(updated, ctx.env);
    },
    fetchImpl: ctx.fetchImpl,
    stderr: (line) => ctx.stderr(`${line}\n`),
  });
  return { cfg, session, client };
}

export function requireSession(ctx: CliContext): {
  cfg: ResolvedConfig;
  session: SessionData;
  tenant: string;
  client: BoopCliClient;
} {
  const { cfg, session, client } = loadConfigAndClient(ctx);
  if (!session) {
    throw new Error("boop: not logged in — run `boop auth login <tenant-slug>`");
  }
  if (isSessionExpired(session.expires_at) && !session.admin_cookie_value) {
    throw new Error(
      `boop: session expired (${session.expires_at}) — run \`boop auth login ${cfg.tenant_id || "<tenant-slug>"}\``,
    );
  }
  const tenant = cfg.tenant_id || session.tenant_id || "";
  return { cfg, session, tenant, client };
}

export function requireTenant(ctx: CliContext): {
  cfg: ResolvedConfig;
  session: SessionData;
  tenant: string;
  client: BoopCliClient;
} {
  const res = requireSession(ctx);
  if (!res.tenant) {
    throw new UsageError("boop: no active tenant (run `boop tenant use <slug>`)");
  }
  return res;
}

export function requireAdminRoleLocal(session: SessionData, cfg: ResolvedConfig): void {
  const role = session.role || cfg.tenant_role || "";
  if (role && role !== "admin") {
    throw new UsageError(
      `boop: requires admin role (you hold ${role} on ${cfg.tenant_id || session.tenant_id || "(no tenant)"})`,
    );
  }
}

export interface ParsedFlags {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

export function parseFlags(
  args: readonly string[],
  spec: {
    valueFlags?: readonly string[];
    boolFlags?: readonly string[];
  } = {},
): ParsedFlags {
  const valueSet = new Set(spec.valueFlags ?? []);
  const boolSet = new Set(spec.boolFlags ?? []);
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--") || (token.startsWith("-") && token.length === 2)) {
      const eqIdx = token.indexOf("=");
      const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
      if (boolSet.has(name) || name === "--help" || name === "-h") {
        booleans.add(name);
        continue;
      }
      if (valueSet.has(name)) {
        const val = inlineVal ?? args[++i];
        if (val === undefined) {
          throw new UsageError(`boop: flag ${name} requires a value`);
        }
        const list = flags.get(name) ?? [];
        list.push(val);
        flags.set(name, list);
        continue;
      }
      // Accept unknown flags cleanly by throwing UsageError
      throw new UsageError(`boop: unknown flag ${name}`);
    }
    positionals.push(token);
  }

  return { positionals, flags, booleans };
}

export function getFlag(parsed: ParsedFlags, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

export function getAllFlags(parsed: ParsedFlags, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

export function parsePRRef(ref: string): { owner: string; repo: string; number: number } {
  const urlMatch = ref.match(
    /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:\/.*)?$/i,
  );
  if (urlMatch && urlMatch[1] && urlMatch[2] && urlMatch[3]) {
    return { owner: urlMatch[1], repo: urlMatch[2], number: Number(urlMatch[3]) };
  }
  const shortMatch = ref.match(/^([^/\s]+)\/([^/\s#]+)#(\d+)$/);
  if (shortMatch && shortMatch[1] && shortMatch[2] && shortMatch[3]) {
    const n = Number(shortMatch[3]);
    if (Number.isInteger(n) && n >= 1) {
      return { owner: shortMatch[1], repo: shortMatch[2], number: n };
    }
  }
  throw new UsageError(
    `boop: expected <owner>/<repo>#<number> or GitHub PR URL, got ${JSON.stringify(ref)}`,
  );
}

export function parseJsonBody(raw: string | undefined, label: string): unknown {
  if (!raw) {
    throw new UsageError(`boop: ${label} requires --json-body <json>`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`boop: invalid JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m || !m[1]) {
    throw new UsageError(`boop: invalid --timeout ${JSON.stringify(raw)} (expected e.g. 30s, 500ms, 2m)`);
  }
  const val = Number(m[1]);
  const unit = m[2] ?? "s";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return Math.max(1, Math.round(val * mult));
}
