import { cookies, headers } from "next/headers";

/**
 * BOOP-280 server-side data access. Next.js server
 * components cannot fetch relative URLs, so the helper
 * rebuilds the absolute origin from the request headers
 * and forwards the incoming cookie jar — the request rides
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
  const res = await fetch(`${proto}://${host}${path}`, {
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

/** Batched GETs the home page runs in parallel. */
export function serverGetAll<T>(paths: string[]): Promise<T[]> {
  return Promise.all(paths.map((p) => serverGet<T>(p)));
}
