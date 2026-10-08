import type { ReactNode } from "react";

/**
 * BOOP-279 D3: server-side role gate. Renders `null` if claims
 * are insufficient, `children` otherwise. No visual output; the
 * gate is invisible to the page chrome.
 *
 * The accessor is module-level so the app's session layer can
 * register its own claim reader (it carries the tenant cookie,
 * the request scope, etc.) without coupling the package to
 * next/headers.
 */
export type Role = "viewer" | "member" | "admin" | "platform_admin";

export type Claims = {
  userId: string;
  roles: Role[];
  tenantId?: string;
};

export type ClaimsAccessor = () => Claims | null;

let accessor: ClaimsAccessor = () => null;

/** Register the request-scoped claims reader. Called from the
 * app's session middleware (e.g. on every request). */
export function registerRoleAccessor(fn: ClaimsAccessor): void {
  accessor = fn;
}

/** Reset to the default (fails closed). Test-only. */
export function resetRoleAccessor(): void {
  accessor = () => null;
}

export type RoleGateProps = {
  /** Required role to render children. */
  require: Role | Role[];
  children: ReactNode;
};

const ROLE_RANK: Record<Role, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  platform_admin: 3,
};

function meets(claim: Role, required: Role): boolean {
  return ROLE_RANK[claim] >= ROLE_RANK[required];
}

export function RoleGate({ require, children }: RoleGateProps): ReactNode {
  const claims = accessor();
  if (!claims) return null;
  const required = Array.isArray(require) ? require : [require];
  const ok = claims.roles.some((r) => required.some((req) => meets(r, req)));
  return ok ? <>{children}</> : null;
}
