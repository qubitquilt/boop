import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";

// The middleware reads BOOP_ADMIN_SESSION_JWT_SECRET once, at module
// load, so the env has to be set before the import resolves. A static
// import is hoisted above this assignment.
const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
process.env.BOOP_ADMIN_SESSION_JWT_SECRET = TEST_SECRET;
const { middleware } = await import("./middleware");

const TEST_KEY = new TextEncoder().encode(TEST_SECRET);
const ADMIN_URL = "http://admin.test";

function request(pathname: string, cookie?: string): NextRequest {
  return new NextRequest(`${ADMIN_URL}${pathname}`, {
    headers: cookie ? { cookie } : undefined,
  });
}

async function mintSession(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ platform_admin: true, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(TEST_KEY);
}

function sessionCookie(token: string): string {
  return `boop_admin_session=${token}`;
}

describe("admin gate middleware", () => {
  test("no session bounces a gated path to /login?return=<path>", async () => {
    for (const pathname of ["/retrospectives", "/system", "/tenants/acme", "/settings/admins"]) {
      const res = await middleware(request(pathname));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(
        `${ADMIN_URL}/login?return=${encodeURIComponent(pathname)}`,
      );
    }
  });

  test("a valid platform-admin session passes a gated path through", async () => {
    const token = await mintSession();
    for (const pathname of ["/retrospectives", "/system", "/tenants"]) {
      const res = await middleware(request(pathname, sessionCookie(token)));
      expect(res.status).toBe(200);
      // What NextResponse.next() sets; the request is handed to the route.
      expect(res.headers.get("x-middleware-next")).toBe("1");
    }
  });

  test("a session without the platform_admin claim still bounces", async () => {
    const token = await mintSession({ platform_admin: false });
    const res = await middleware(request("/retrospectives", sessionCookie(token)));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      `${ADMIN_URL}/login?return=${encodeURIComponent("/retrospectives")}`,
    );
  });

  test("an expired session bounces", async () => {
    const token = await new SignJWT({ platform_admin: true })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(TEST_KEY);
    const res = await middleware(request("/retrospectives", sessionCookie(token)));
    expect(res.status).toBe(307);
  });

  test("/login stays reachable without a session", async () => {
    const res = await middleware(request("/login"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
