import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";

// BOOP-280e / D2: the tenant session gate. Every /t/*
// request must carry a verifiable boop_session (HS256, the
// shared BOOP_SESSION_JWT_SECRET the receiver mints with),
// and the caller must be a member of the requested tenant
// slug. The /api + /auth prefixes pass through untouched —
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

// claimHasTenant reads the mint-time tenants[] snapshot —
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

// liveHasTenant is the BOOP-328 fallback: a 60s-cached live
// membership lookup through the app's own /api proxy, so a
// freshly granted membership works without re-login.
async function liveHasTenant(request: NextRequest, slug: string): Promise<boolean> {
  try {
    const origin = request.nextUrl.origin;
    const res = await fetch(`${origin}/api/me/tenants`, {
      headers: {
        cookie: request.headers.get("cookie") ?? "",
        accept: "application/json",
      },
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { tenants?: { id?: string }[] };
    return (body.tenants ?? []).some((t) => t.id === slug);
  } catch {
    return false;
  }
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Only /t/* is gated; everything else passes through.
  const match = /^\/t\/([^/]+)/.exec(pathname);
  if (!match) return NextResponse.next();
  const slug = decodeURIComponent(match[1]);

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
  // Claim snapshot missed the slug — verify against the
  // live membership list before bouncing (D2's fallback).
  if (await liveHasTenant(request, slug)) {
    return NextResponse.next();
  }
  return NextResponse.redirect(loginURL);
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
