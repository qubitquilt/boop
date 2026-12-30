// Typed HTTP client for the boop receiver API (tenant + admin surfaces).
//
// Features:
//   - Accept: application/json on every request
//   - Configurable timeout (--timeout, default 30s)
//   - Retry on transient 5xx / network errors for GET & idempotent POSTs
//   - Auto-refresh once on 401 for tenant session requests
//   - Admin cookie selection (boop_admin_session, falling back to boop_session)
//   - SSE streaming helper for admin live log tailing

import type { SessionData } from "./session.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 3;

export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(
    status: number,
    body: string,
    message?: string,
  ) {
    super(message ?? (body ? `boop: HTTP ${status}: ${body.trim()}` : `boop: HTTP ${status}`));
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export interface ClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  session?: SessionData | null;
  onSessionRefresh?: (updated: SessionData) => void;
  fetchImpl?: typeof fetch;
  idempotentPostPrefixes?: string[];
  stderr?: (line: string) => void;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("connection reset") ||
    msg.includes("connection refused") ||
    msg.includes("fetch failed") ||
    msg.includes("enotfound")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    sp.set(k, String(v));
  }
  const enc = sp.toString();
  return enc ? `?${enc}` : "";
}

export class BoopCliClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  private session: SessionData | null;
  private readonly onSessionRefresh?: (updated: SessionData) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly idempotentPostPrefixes: string[];
  private readonly stderr: (line: string) => void;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(1, opts.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.session = opts.session ?? null;
    this.onSessionRefresh = opts.onSessionRefresh;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.idempotentPostPrefixes = opts.idempotentPostPrefixes ?? ["/api/runs/"];
    this.stderr = opts.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  }

  private isRetryable(method: string, path: string): boolean {
    if (method === "GET") return true;
    if (method === "POST") {
      return this.idempotentPostPrefixes.some((prefix) => path.startsWith(prefix));
    }
    return false;
  }

  private authCookie(path: string, authMode: "auto" | "tenant" | "admin" | "none"): string | null {
    if (authMode === "none" || !this.session) return null;
    const useAdmin = authMode === "admin" || (authMode === "auto" && path.startsWith("/api/admin/"));
    if (useAdmin && this.session.admin_cookie_value) {
      return `boop_admin_session=${this.session.admin_cookie_value}`;
    }
    if (this.session.cookie_value) {
      return useAdmin && path.startsWith("/api/admin/")
        ? `boop_session=${this.session.cookie_value}`
        : `boop_session=${this.session.cookie_value}`;
    }
    return null;
  }

  private async tryRefreshSession(): Promise<boolean> {
    if (!this.session?.tenant_id || !this.session.cookie_value) return false;
    const path = `/auth/tenant/${encodeURIComponent(this.session.tenant_id)}/refresh`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Cookie: `boop_session=${this.session.cookie_value}`,
        },
        signal: controller.signal,
      });
      if (!resp.ok) return false;
      const body = (await resp.json()) as { session_jwt?: string; expires_at?: string };
      if (!body.session_jwt || !body.expires_at) return false;
      const updated: SessionData = {
        ...this.session,
        cookie_value: body.session_jwt,
        expires_at: body.expires_at,
      };
      this.session = updated;
      this.onSessionRefresh?.(updated);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async rawRequest(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      accept?: string;
      authMode?: "auto" | "tenant" | "admin" | "none";
      noRefresh?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const authMode = opts.authMode ?? "auto";
    const retryable = this.isRetryable(method, path);
    const hasBody = opts.body !== undefined;
    const payload = hasBody ? JSON.stringify(opts.body) : undefined;
    let refreshed = false;

    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const headers: Record<string, string> = {
        Accept: opts.accept ?? "application/json",
        ...opts.extraHeaders,
      };
      if (hasBody) {
        headers["Content-Type"] = "application/json";
      }
      const cookie = this.authCookie(path, authMode);
      if (cookie && !headers.Cookie) {
        headers.Cookie = cookie;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let resp: Response;
      try {
        resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: payload,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (retryable && isTransientNetworkError(err) && attempt + 1 < this.maxRetries) {
          this.stderr(`boop: retry ${method} ${path} (attempt ${attempt + 1}/${this.maxRetries})`);
          await sleep((attempt + 1) * 200);
          continue;
        }
        throw err;
      }
      clearTimeout(timer);

      const isAdminRequest = authMode === "admin" || (authMode === "auto" && path.startsWith("/api/admin/"));
      if (
        resp.status === 401 &&
        !opts.noRefresh &&
        !refreshed &&
        !path.startsWith("/auth/") &&
        authMode !== "none" &&
        !isAdminRequest
      ) {
        refreshed = true;
        if (await this.tryRefreshSession()) {
          attempt -= 1;
          continue;
        }
      }

      if (resp.status >= 500 && retryable && attempt + 1 < this.maxRetries) {
        this.stderr(
          `boop: retry ${method} ${path} (attempt ${attempt + 1}/${this.maxRetries}, status=${resp.status})`,
        );
        await resp.body?.cancel();
        await sleep((attempt + 1) * 200);
        continue;
      }

      return resp;
    }

    throw new Error(`boop: exhausted ${this.maxRetries} retries for ${method} ${path}`);
  }

  async requestJson<T = unknown>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      authMode?: "auto" | "tenant" | "admin" | "none";
      noRefresh?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<T> {
    const resp = await this.rawRequest(method, path, opts);
    const text = await resp.text();
    if (!resp.ok) {
      throw new ApiError(resp.status, text);
    }
    if (!text.trim()) return undefined as T;
    return JSON.parse(text) as T;
  }

  async requestText(
    method: string,
    path: string,
    opts: { accept?: string; authMode?: "auto" | "tenant" | "admin" | "none" } = {},
  ): Promise<string> {
    const resp = await this.rawRequest(method, path, {
      accept: opts.accept ?? "text/plain, application/json",
      authMode: opts.authMode,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new ApiError(resp.status, text);
    }
    return text;
  }

  async streamSse(
    path: string,
    onChunk: (text: string) => void,
    opts: { authMode?: "auto" | "tenant" | "admin" } = {},
  ): Promise<void> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
    };
    const cookie = this.authCookie(path, opts.authMode ?? "admin");
    if (cookie) headers.Cookie = cookie;
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      headers,
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new ApiError(resp.status, body);
    }
    if (!resp.body) return;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onChunk(decoder.decode(value, { stream: true }));
    }
  }
}
