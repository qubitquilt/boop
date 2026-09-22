import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { serverGet, serverGetTyped } from "@/lib/server-api";
import type { MeTenantsResponse, TenantSummary } from "@boop/api-client/tenant";

/**
 * BOOP-280: the /t/[slug] segment shell. The slug IS the
 * tenant id (the receiver derives scope from the path
 * param), so every page takes it as its tenantId. The nav
 * renders the member surface; the Settings link is the
 * admin surface's entry (the settings layout re-checks the
 * role server-side — the nav link alone is not the gate).
 *
 * Review B2/F3: the role comes from the LIVE
 * /api/me/tenants (60s-cached, BOOP-328), not the
 * mint-time claim snapshot — the snapshot carries the
 * tenant the session was minted for, so an invited admin
 * of a second tenant would be locked out of settings for
 * the session. 401/403 is an auth answer (honest notFound
 * on the shell); other failures rethrow into the error
 * boundary rather than folding into not-a-member.
 */

const nav: React.CSSProperties = {
  display: "inline-flex",
  gap: "1rem",
  marginLeft: "1.5rem",
  fontSize: "0.875rem",
  alignItems: "center",
};

const link: React.CSSProperties = {
  color: "var(--boop-color-fg)",
  textDecoration: "none",
};

// resolveRole reads the live membership for one slug.
async function resolveRole(slug: string): Promise<string | null> {
  const { status, body } = await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  if (status === 200 && body) {
    return (body.tenants ?? []).find((t) => t.id === slug)?.role ?? null;
  }
  if (status === 401 || status === 403) {
    return null;
  }
  // Receiver/store fault — throw so the error boundary
  // renders an honest failure instead of a member-role lie.
  throw new Error(`membership check failed with status ${status}`);
}

export default async function TenantLayout(
  props: {
    children: ReactNode;
    params: Promise<{ slug: string }>;
  }
) {
  const params = await props.params;

  const {
    children
  } = props;

  const slug = decodeURIComponent(params.slug);
  let summary: TenantSummary | null = null;
  let role: string | null = null;
  try {
    [summary, role] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      resolveRole(slug),
    ]);
  } catch {
    // The middleware verified the session + membership; a
    // failure here is a data-layer problem. The 404 page
    // keeps the shell honest without a custom error route.
    notFound();
  }
  const isAdmin = role === "admin";

  return (
    <>
      <header
        style={{
          borderBottom: "1px solid var(--boop-color-border)",
          padding: "0.75rem 1rem",
          display: "flex",
          alignItems: "center",
        }}
      >
        <strong style={{ fontWeight: 600 }}>
          <Link href={`/t/${encodeURIComponent(slug)}/home`} style={link}>
            boop
          </Link>
        </strong>
        <nav style={nav}>
          <Link href={`/t/${encodeURIComponent(slug)}/home`} style={link}>
            Home
          </Link>
          <Link href={`/t/${encodeURIComponent(slug)}/runs`} style={link}>
            Runs
          </Link>
          <Link href={`/t/${encodeURIComponent(slug)}/prs`} style={link}>
            PRs
          </Link>
          <Link href={`/t/${encodeURIComponent(slug)}/reports`} style={link}>
            Reports
          </Link>
          <Link href={`/t/${encodeURIComponent(slug)}/billing`} style={link}>
            Billing
          </Link>
          {isAdmin ? (
            <Link href={`/t/${encodeURIComponent(slug)}/settings/persona`} style={link}>
              Settings
            </Link>
          ) : null}
          <span style={{ ...link, color: "var(--boop-color-fg-muted, #666)" }}>{summary?.display_name ?? slug}</span>
        </nav>
      </header>
      <main>{children}</main>
    </>
  );
}
