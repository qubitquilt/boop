/**
 * The admin session gate's route list. Pure and edge-safe so the
 * middleware can import it and `admin-gate.test.ts` can walk the app's
 * route tree against the same predicate — a new admin route outside
 * this list fails a test instead of silently rendering the shell to an
 * anonymous visitor.
 *
 * `/login` stays reachable (it is the redirect target) and `/api/*` and
 * `/auth/*` pass through: they are the proxy, and the receiver answers
 * unqualified calls with 401/403 on its own.
 */
export const ADMIN_GATED_PREFIXES = [
  "/tenants",
  "/runs",
  "/queue",
  "/system",
  "/metrics",
  "/audit",
  "/billing",
  "/retrospectives",
  "/settings",
] as const;

/**
 * A path is gated when it equals a gated prefix or sits beneath it.
 * The boundary is a path segment, not a string prefix: `/tenantsx` is
 * not under `/tenants`.
 */
export function isGatedAdminPath(pathname: string): boolean {
  return ADMIN_GATED_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}
