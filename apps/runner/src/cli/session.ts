// Per-user session persistence for the unified `boop` CLI.
//
// Backward-compatible with the Go CLI's ~/.config/boop/session.json
// (mode 0600) and optional BOOP_USE_KEYCHAIN=1 storage (macOS security /
// Linux secret-tool, falling back to file).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEYCHAIN_SERVICE = "boop-cli-session";

export interface SessionData {
  cookie_value: string;
  csrf?: string;
  tenant_id: string;
  user_id?: number;
  role: string;
  issued_at: string;
  expires_at: string;
  admin_cookie_value?: string;
  admin_expires_at?: string;
}

export function isSessionExpired(
  expiresAt: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!expiresAt) return true;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs >= parsed;
}

export function sessionFilePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BOOP_SESSION_FILE) return env.BOOP_SESSION_FILE;
  if (env.XDG_CONFIG_HOME) {
    return path.join(env.XDG_CONFIG_HOME, "boop", "session.json");
  }
  return path.join(os.homedir(), ".config", "boop", "session.json");
}

function keychainEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.BOOP_USE_KEYCHAIN === "1" || env.BOOP_USE_KEYCHAIN === "true";
}

function keychainGet(): string | null {
  try {
    if (process.platform === "darwin") {
      return execFileSync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
    }
    if (process.platform === "linux") {
      return execFileSync(
        "secret-tool",
        ["lookup", "service", KEYCHAIN_SERVICE],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
    }
  } catch {
    return null;
  }
  return null;
}

function keychainSet(raw: string): boolean {
  try {
    if (process.platform === "darwin") {
      execFileSync(
        "security",
        ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", "boop", "-w", raw],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
      return true;
    }
    if (process.platform === "linux") {
      execFileSync(
        "secret-tool",
        ["store", "--label=boop-cli", "service", KEYCHAIN_SERVICE],
        { input: raw, stdio: ["pipe", "ignore", "ignore"] },
      );
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function keychainDelete(): void {
  try {
    if (process.platform === "darwin") {
      execFileSync(
        "security",
        ["delete-generic-password", "-s", KEYCHAIN_SERVICE],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
    } else if (process.platform === "linux") {
      execFileSync(
        "secret-tool",
        ["clear", "service", KEYCHAIN_SERVICE],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
    }
  } catch {
    // Best-effort cleanup.
  }
}

export function loadSession(env: NodeJS.ProcessEnv = process.env): SessionData | null {
  if (keychainEnabled(env)) {
    const raw = keychainGet();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as SessionData;
        if (parsed && typeof parsed === "object" && typeof parsed.cookie_value === "string") {
          return parsed;
        }
      } catch {
        // Fall through to file.
      }
    }
  }
  const filePath = sessionFilePath(env);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as SessionData;
  if (!parsed || typeof parsed !== "object" || typeof parsed.cookie_value !== "string") {
    return null;
  }
  return parsed;
}

export function saveSession(
  session: SessionData,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = `${JSON.stringify(session, null, 2)}\n`;
  if (keychainEnabled(env)) {
    keychainSet(raw);
  }
  const filePath = sessionFilePath(env);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, raw, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems without POSIX perms.
  }
  return filePath;
}

export function clearSession(env: NodeJS.ProcessEnv = process.env): void {
  if (keychainEnabled(env)) {
    keychainDelete();
  }
  const filePath = sessionFilePath(env);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}
