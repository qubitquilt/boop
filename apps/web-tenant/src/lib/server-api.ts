import { cookies, headers } from "next/headers";
import { BoopApiError } from "@boop/api-client";
import {
  tenantActionError,
  tenantServiceFailure,
} from "@/lib/action-error";

/**
 * BOOP-37 server-side data access. Next.js server
 * components cannot fetch relative URLs, so the helper
 * rebuilds the absolute origin from the request headers
 * and forwards the incoming cookie jar: the request rides
 * the same-origin /api proxy like any browser fetch, so
 * the receiver sees the boop_session cookie and its RBAC
 * middlewares gate the read exactly as they would for the
 * client side.
 */

export class ServerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly param?: { field: string; message: string },
  ) {
    super(message);
    this.name = "ServerApiError";
  }
}

function parseParamError(raw: string): { field: string; message: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec["field"] === "string" && typeof rec["message"] === "string") {
        return { field: rec["field"], message: rec["message"] };
      }
    }
  } catch {
    // plain-text error body
  }
  return undefined;
}

async function serverFetch(path: string, init?: RequestInit): Promise<Response> {
  const h = await headers();
  const host = h.get("host") ?? "localhost:3002";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  const cookie = await cookies();
  // BOOP-78 (same fix the middleware needed): rebuild the
  // origin from the request headers and the page fetch
  // re-enters the public edge (app.booppr.com → Cloudflare →
  // tunnel) from inside a pod whose egress path to the edge
  // is flaky: the render fetches died ECONNREFUSED/ETIMEDOUT
  // and the /t/[slug] layout folded every throw into
  // notFound(), so all tenant pages 404'd for logged-in,
  // legitimate members (2026-10-06). Prefer the direct
  // in-cluster receiver (same cookie jar; the receiver's RBAC
  // middlewares gate the read) exactly like the middleware's
  // liveHasTenant, and fall back to the edge origin in dev
  // (no BOOP_RECEIVER_URL set).
  const origin = process.env.BOOP_RECEIVER_URL || `${proto}://${host}`;
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.headers ?? {}),
      cookie: cookie
        .getAll()
        .map((c) => `${c.name}=${c.value}`)
        .join("; "),
    },
    cache: "no-store",
  });
  return res;
}

/** GET through the same-origin proxy, JSON-decoded. */
export async function serverGet<T>(path: string): Promise<T> {
  const res = await serverFetch(path);
  const raw = await res.text();
  if (!res.ok) {
    throw new ServerApiError(res.status, `boop api ${res.status}: ${raw.slice(0, 200)}`, parseParamError(raw));
  }
  return JSON.parse(raw) as T;
}

/**
 * serverGetTyped is the review-F3 shape: status plus the
 * decoded body, so callers can branch on 401/403 (auth)
 * versus other statuses (receiver/store fault) instead of
 * folding every failure into "not a member".
 */
export async function serverGetTyped<T>(path: string): Promise<{ status: number; body: T | null }> {
  const res = await serverFetch(path);
  const raw = await res.text();
  if (!res.ok) {
    return { status: res.status, body: null };
  }
  return { status: res.status, body: JSON.parse(raw) as T };
}

/** Batched GETs the home page runs in parallel. */
export function serverGetAll<T>(paths: string[]): Promise<T[]> {
  return Promise.all(paths.map((p) => serverGet<T>(p)));
}

/**
 * tenantServerError maps a failed server-side read to the copy table
 * the client fetch path uses (BOOP-479). A ServerApiError keeps its
 * status branch; anything else that escaped serverFetch (a transport
 * failure, a malformed body) never reached the reader's browser, so it
 * takes the service sentence instead of telling them to check a
 * connection that is fine.
 */
export function tenantServerError(error: unknown, action: string): string {
  if (error instanceof ServerApiError) {
    return tenantActionError(
      new BoopApiError(error.status, error.message, error.param),
      action,
    );
  }
  return tenantServiceFailure(action);
}
