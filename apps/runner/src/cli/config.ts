// Unified `boop` CLI configuration.
//
// Precedence (lowest -> highest):
//   1. Built-in defaults (api_url = https://app.booppr.com, oauth_client_id = boop-cli)
//   2. $XDG_CONFIG_HOME/boop/config.json (fallback ~/.config/boop/config.json)
//   3. Non-empty environment variables: BOOP_API_URL, BOOP_TENANT_ID,
//      BOOP_SESSION_FILE, BOOP_OFFLINE

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_API_URL = "https://app.booppr.com";
export const WELL_KNOWN_CLIENT_ID = "boop-cli";

export interface FileConfig {
  api_url: string;
  session_file?: string;
  tenant_id?: string;
  tenant_role?: string;
  oauth_client_id?: string;
}

export interface ResolvedConfig extends FileConfig {
  offline: boolean;
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME) {
    return path.join(env.XDG_CONFIG_HOME, "boop", "config.json");
  }
  return path.join(os.homedir(), ".config", "boop", "config.json");
}

function stripTrailingSlashes(raw: string): string {
  let s = raw;
  while (s.length > 0 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

export function loadCliConfig(env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const filePath = configPath(env);
  let parsed: Partial<FileConfig> = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8");
    const json: unknown = JSON.parse(raw);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      parsed = json as Partial<FileConfig>;
    } else {
      throw new Error(`config: ${filePath} must be a JSON object`);
    }
  }

  const cfg: ResolvedConfig = {
    api_url: parsed.api_url ?? "",
    ...(parsed.session_file ? { session_file: parsed.session_file } : {}),
    ...(parsed.tenant_id ? { tenant_id: parsed.tenant_id } : {}),
    ...(parsed.tenant_role ? { tenant_role: parsed.tenant_role } : {}),
    ...(parsed.oauth_client_id ? { oauth_client_id: parsed.oauth_client_id } : {}),
    offline: env.BOOP_OFFLINE === "1" || env.BOOP_OFFLINE === "true",
  };

  if (env.BOOP_API_URL) cfg.api_url = env.BOOP_API_URL;
  if (env.BOOP_SESSION_FILE) cfg.session_file = env.BOOP_SESSION_FILE;
  if (env.BOOP_TENANT_ID) cfg.tenant_id = env.BOOP_TENANT_ID;

  if (!cfg.api_url) cfg.api_url = DEFAULT_API_URL;
  if (!cfg.oauth_client_id) cfg.oauth_client_id = WELL_KNOWN_CLIENT_ID;
  cfg.api_url = stripTrailingSlashes(cfg.api_url);
  return cfg;
}

export function writeCliConfig(
  cfg: FileConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = configPath(env);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const toWrite: FileConfig = {
    api_url: stripTrailingSlashes(cfg.api_url || DEFAULT_API_URL),
    ...(cfg.session_file ? { session_file: cfg.session_file } : {}),
    ...(cfg.tenant_id ? { tenant_id: cfg.tenant_id } : {}),
    ...(cfg.tenant_role ? { tenant_role: cfg.tenant_role } : {}),
    ...(cfg.oauth_client_id ? { oauth_client_id: cfg.oauth_client_id } : {}),
  };
  fs.writeFileSync(filePath, `${JSON.stringify(toWrite, null, 2)}\n`, {
    mode: 0o600,
  });
  return filePath;
}
