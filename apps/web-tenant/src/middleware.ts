import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { decodeUrlSegment } from "@boop/ui/lib/url";

// BOOP-37 / D2: the tenant session gate. Every /t/*
// request must carry a verifiable boop_session (HS256, the
// shared BOOP_SESSION_JWT_SECRET the receiver mints with),
// and the caller must be a member of the requested tenant
// slug. The /api + /auth prefixes pass through untouched:
// they are the same-origin proxy to the receiver, and the
// receiver's own RBAC middlewares gate them again.

const SESSION_COOKIE = "boop_session";

// Edge-safe secret handle. An unset secret means the gate
// cannot verify anything; every /t/* request then bounces
// to /login rather than passing unsigned (fail closed, the
// same discipline the receiver's boot check applies).
function sessionSecret(): Uint8Array | null {
  const raw = process.env.BOOP_SESSION_JWT_SECRET;
  if (!raw) return null;
  return new TextEncoder().encode(raw);
}

type SessionPayload = {
  sub?: string;
  tenants?: { id?: string; role?: string }[];
};

// claimHasTenant reads the mint-time tenants[] snapshot:
// the fast path. A slug absent from the snapshot is not
// proof of non-membership (the claim is mint-time), so the
// caller falls back to the live lookup before bouncing.
async function claimHasTenant(token: string, slug: string): Promise<boolean> {
  const secret = sessionSecret();
  if (!secret) return false;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    const claims = payload as unknown as SessionPayload;
    return (claims.tenants ?? []).some((t) => t.id === slug);
  } catch {
    return false;
  }
}

// liveHasTenant is the BOOP-78 fallback: a 60s-cached live
// membership lookup through the app's own /api proxy, so a
// freshly granted membership works without re-login.
// Review F3: the answer branches on status: 401/403 is a
// definitive not-a-member (redirect to login), while any
// other failure (receiver outage, store down) responds
// 503 rather than silently folding an authenticated member
// into the login redirect.
async function liveHasTenant(request: NextRequest, slug: string): Promise<{ member: boolean; ok: boolean }> {
  try {
    // Free-signup cutover fix: `${origin}` re-enters the PUBLIC
    // edge (app.booppr.com → Cloudflare → tunnel) from inside a
    // pod whose egress policy the edge is not on, so the fetch died
    // ECONNREFUSED and every /t/* page rendered "the receiver is
    // not answering". The receiver itself is the direct path
    // (same cookie jar; the in-cluster allow-web-tenant egress
    // rule covers exactly this hop).
    const origin = process.env.BOOP_RECEIVER_URL || request.nextUrl.origin;
    const res = await fetch(`${origin}/api/me/tenants`, {
      headers: {
        cookie: request.headers.get("cookie") ?? "",
        accept: "application/json",
      },
    });
    if (res.ok) {
      const body = (await res.json()) as { tenants?: { id?: string }[] };
      return { member: (body.tenants ?? []).some((t) => t.id === slug), ok: true };
    }
    if (res.status === 401 || res.status === 403) {
      // Auth-level denial: the answer is "not a member" (the
      // gateway verified the caller before this point).
      return { member: false, ok: true };
    }
    // Receiver/store fault, not an authorization answer.
    return { member: false, ok: false };
  } catch {
    return { member: false, ok: false };
  }
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Only /t/* is gated; everything else passes through.
  const match = /^\/t\/([^/]+)/.exec(pathname);
  if (!match) return NextResponse.next();
  const slug = decodeUrlSegment(match[1]);

  const returnTo = `${pathname}${search}`;
  const loginURL = new URL("/login", request.nextUrl.origin);
  loginURL.searchParams.set("return", returnTo);
  loginURL.searchParams.set("slug", slug);

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) {
    // Exit criterion: unauthenticated /t/acme/runs →
    // /login?return=/t/acme/runs.
    return NextResponse.redirect(loginURL);
  }

  if (await claimHasTenant(token, slug)) {
    return NextResponse.next();
  }
  // Claim snapshot missed the slug: verify against the
  // live membership list before bouncing (D2's fallback).
  // A receiver/store failure is NOT an authorization
  // answer (review F3): fail closed with an honest 503
  // rather than parking an authenticated member on /login.
  const verdict = await liveHasTenant(request, slug);
  if (verdict.member) {
    return NextResponse.next();
  }
  if (!verdict.ok) {
    return new NextResponse("session check unavailable: the receiver is not answering; try again shortly", {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
  }
  return NextResponse.redirect(loginURL);
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon\\.ico|manifest\\.webmanifest|sw\\.js|icons/).*)",
};
