import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { serverGet } from "@/lib/server-api";
import type { Me } from "@boop/api-client/src/client";
import type { TenantSummary } from "@boop/api-client/src/tenant";

/**
 * BOOP-280: the /t/[slug] segment shell. The slug IS the
 * tenant id (the receiver derives scope from the path
 * param), so every page takes it as its tenantId. The nav
 * renders the member surface; the Settings link is the
 * admin surface's entry (the settings layout re-checks the
 * role server-side — the nav link alone is not the gate).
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

export default async function TenantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { slug: string };
}) {
  const slug = decodeURIComponent(params.slug);
  let summary: TenantSummary | null = null;
  let me: Me | null = null;
  try {
    [summary, me] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<Me>("/api/me"),
    ]);
  } catch {
    // The middleware verified the session + membership; a
    // failure here is a data-layer problem. The 404 page
    // keeps the shell honest without a custom error route.
    notFound();
  }
  const claimRole = (me?.tenants ?? []).find((t) => t.id === slug)?.role;
  const isAdmin = claimRole === "admin";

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
