import type { ReactNode } from "react";
import Link from "next/link";
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { notFound } from "next/navigation";
import { serverGetTyped } from "@/lib/server-api";
import type { MeTenantsResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-39: the settings segment shell. The middleware
 * gates the session; this layout enforces the admin role
 * for the whole segment (every settings endpoint is
 * RequireTenantRole(RoleAdmin) server-side too — the page
 * check is UX, the 403 is the gate).
 *
 * Review B2/F3: the role reads the LIVE /api/me/tenants
 * (60s-cached, BOOP-78) rather than the mint-time claim
 * snapshot — the snapshot carries exactly one tenant (the
 * one the session was minted for), which locked invited
 * admins of a second tenant out of settings for the
 * session. 401/403 is an auth answer → honest notFound;
 * any other failure rethrows into the error boundary so
 * the screen never masquerades as "member role".
 */

const nav: React.CSSProperties = {
  display: "flex",
  gap: "0.9rem",
  flexWrap: "wrap",
  fontSize: "0.875rem",
  padding: "0 1rem 0.75rem",
  borderBottom: "1px solid var(--boop-border)",
};
const link: React.CSSProperties = { color: "var(--boop-fg)", textDecoration: "none" };

const SECTIONS = [
  ["persona", "Persona"],
  ["models", "Models"],
  ["skills", "Skills"],
  ["budget", "Budget"],
  ["runner", "Runner"],
  ["setup", "Setup"],
  ["secrets", "Secrets"],
  ["repos", "Repos"],
  ["members", "Members"],
] as const;

export default async function SettingsLayout(
  props: {
    children: ReactNode;
    params: Promise<{ slug: string }>;
  }
) {
  const params = await props.params;

  const {
    children
  } = props;

  const slug = decodeUrlSegment(params.slug);
  // serverGetTyped never disagrees silently: 200 answers the
  // live role, 401/403 is an auth-level "not this caller"
  // (the middleware verified membership for /t/*, so that is
  // an honest notFound), and any other status — or a thrown
  // fetch/receiver failure — propagates to the error
  // boundary rather than masquerading as "member role"
  // (review F3).
  const { status, body } = await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  let role: string | null;
  if (status === 200 && body) {
    role = (body.tenants ?? []).find((t) => t.id === slug)?.role ?? null;
  } else if (status === 401 || status === 403) {
    role = null;
  } else {
    throw new Error(`membership check failed with status ${status}`);
  }
  if (role !== "admin") {
    return (
      <div style={{ padding: "2rem" }}>
        <h2 style={{ padding: 0 }}>Settings</h2>
        <p>Admins only — your membership in {slug} is a member role.</p>
      </div>
    );
  }
  return (
    <div>
      <h2 style={{ padding: "1rem 1rem 0.5rem", margin: 0 }}>Settings</h2>
      <nav style={nav} aria-label="Settings sections">
        {SECTIONS.map(([path, label]) => (
          <Link key={path} href={`/t/${encodeURIComponent(slug)}/settings/${path}`} style={link}>
            {label}
          </Link>
        ))}
        <Link href={`/t/${encodeURIComponent(slug)}/audit`} style={{ ...link, color: "var(--boop-fg-muted)" }}>
          Audit log →
        </Link>
      </nav>
      {children}
    </div>
  );
}
