import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { isGatedAdminPath } from "./lib/admin-gate";

// BOOP-36: the admin session gate. Paths under /tenants,
// /runs, /system, /metrics, /audit, /billing, /retrospectives,
// and /settings require a valid
// boop_admin_session cookie — HS256, unexpired, carrying the
// platform_admin claim (the BOOP-87 mint shape, where
// ownership of the qubitquilt org is the admission rule). Anything
// else redirects to /login?return=<path>; after the SSO
// round trip the receiver bounces the admin back to where
// they started (the ?return= round trip, validated
// receiver-side).

const AdminSessionCookieName = "boop_admin_session";

// Edge-runtime compile-time secret. The receiver signs with
// the same BOOP_ADMIN_SESSION_JWT_SECRET; the web app only
// verifies. Unset = the gate fails closed (every gated path
// redirects to /login) — documented in docs/secrets.md.
const adminSecret = process.env.BOOP_ADMIN_SESSION_JWT_SECRET ?? "";
const adminSecretKey = adminSecret ? new TextEncoder().encode(adminSecret) : null;

// The gated surface lives in lib/admin-gate.ts so the middleware and
// its route-coverage test share one list. /login itself stays reachable
// (that is the redirect target) and /api/* + /auth/* pass through —
// they are the proxy, and the receiver answers unqualified
// calls with 401/403 on its own.

async function hasValidAdminSession(token: string | undefined): Promise<boolean> {
  if (!adminSecretKey || !token) return false;
  try {
    const { payload } = await jwtVerify(token, adminSecretKey, { algorithms: ["HS256"] });
    // Contract: HS256 and an exp. jwtVerify's `algorithms` option pins
    // HS256 (an alg:none or HS512 token throws before this line), and
    // jose checks exp only when the claim is present — so the gate
    // requires exp here rather than letting a token verify forever.
    return (
      payload.platform_admin === true &&
      typeof payload.sub === "string" &&
      payload.sub !== "" &&
      typeof payload.exp === "number"
    );
  } catch {
    return false;
  }
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (!isGatedAdminPath(pathname)) return NextResponse.next();

  const token = request.cookies.get(AdminSessionCookieName)?.value;
  if (await hasValidAdminSession(token)) return NextResponse.next();

  const login = request.nextUrl.clone();
  login.pathname = "/login";
  login.search = `?return=${encodeURIComponent(pathname)}`;
  return NextResponse.redirect(login);
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon\\.ico|manifest\\.webmanifest|sw\\.js|icons/).*)",
};
