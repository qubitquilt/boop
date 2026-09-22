// Server component — no "use client": RoleGate must never ship inside a client
// bundle (BOOP-278 D5).
import type { ReactNode } from "react";

export type Role = "admin" | "member";

export type Claims = { role: Role };
export type ClaimsAccessor = () => Claims | null;

// The app's session layer (BOOP-279 admin / BOOP-280 tenant middleware)
// registers its accessor; default fails closed.
let accessor: ClaimsAccessor = () => null;

export function registerRoleAccessor(fn: ClaimsAccessor): void {
  accessor = fn;
}

export function resetRoleAccessor(): void {
  accessor = () => null;
}

/**
 * Gate: admin ⊇ member. Claims below the required role render null — no
 * forbidden UI in the app by design; the forbidden rendering exists only as
 * a Storybook story (mock accessor) to satisfy 278g's exit criterion.
 */
export function RoleGate({
  role,
  children,
}: {
  role: Role;
  children: ReactNode;
}): ReactNode {
  const claims = accessor();
  if (!claims) return null;
  const hasAccess = claims.role === "admin" || role === "member";
  if (!hasAccess) return null;
  return <>{children}</>;
}
