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

/**
 * Signs a token shaped like the receiver's mint. `subject: null` omits
 * the sub claim, `expiration: null` omits exp, and `key` swaps the
 * signing secret.
 */
async function sign(
  claims: Record<string, unknown>,
  options: {
    subject?: string | null;
    expiration?: string | null;
    key?: Uint8Array;
  } = {},
): Promise<string> {
  const { subject = "user-1", expiration = "1h", key = TEST_KEY } = options;
  let token = new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt();
  if (subject !== null) token = token.setSubject(subject);
  if (expiration !== null) token = token.setExpirationTime(expiration);
  return token.sign(key);
}

function mintSession(claims: Record<string, unknown> = {}): Promise<string> {
  return sign({ platform_admin: true, ...claims });
}

function sessionCookie(token: string): string {
  return `boop_admin_session=${token}`;
}

function expectLoginBounce(res: Response, pathname: string): void {
  expect(res.status).toBe(307);
  expect(res.headers.get("location")).toBe(
    `${ADMIN_URL}/login?return=${encodeURIComponent(pathname)}`,
  );
}

describe("admin gate middleware", () => {
  test("no session bounces a gated path to /login?return=<path>", async () => {
    for (const pathname of ["/retrospectives", "/system", "/tenants/acme", "/settings/admins"]) {
      expectLoginBounce(await middleware(request(pathname)), pathname);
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

  test("a token signed with a different secret bounces", async () => {
    // Same claims, wrong key: proves the gate verifies the signature
    // rather than decoding the payload.
    const token = await sign(
      { platform_admin: true },
      { key: new TextEncoder().encode("some-other-secret-entirely") },
    );
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("a session without the platform_admin claim bounces", async () => {
    // Claim omitted, not false — an absent claim must not pass.
    const token = await sign({});
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("a session with platform_admin false still bounces", async () => {
    const token = await mintSession({ platform_admin: false });
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("an expired session bounces", async () => {
    const token = await new SignJWT({ platform_admin: true })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(TEST_KEY);
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("a correctly signed token with no exp bounces", async () => {
    // jose only validates exp when present; the gate requires one, so
    // an otherwise-valid token cannot live forever.
    const token = await sign({ platform_admin: true }, { expiration: null });
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("a token with no sub bounces", async () => {
    const token = await sign({ platform_admin: true }, { subject: null });
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("a token with an empty sub bounces", async () => {
    const token = await sign({ platform_admin: true }, { subject: "" });
    expectLoginBounce(
      await middleware(request("/retrospectives", sessionCookie(token))),
      "/retrospectives",
    );
  });

  test("/login stays reachable without a session", async () => {
    const res = await middleware(request("/login"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
