import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { serverGet } from "@/lib/server-api";
import type { Me } from "@boop/api-client/src/client";

/**
 * BOOP-282: the settings segment shell. The middleware
 * gates the session; this layout enforces the admin role
 * for the whole segment (every settings endpoint is
 * RequireTenantRole(RoleAdmin) server-side too — the page
 * check is UX, the 403 is the gate).
 */

const nav: React.CSSProperties = {
  display: "flex",
  gap: "0.9rem",
  flexWrap: "wrap",
  fontSize: "0.85rem",
  padding: "0 1rem 0.75rem",
  borderBottom: "1px solid var(--boop-color-border)",
};
const link: React.CSSProperties = { color: "var(--boop-color-fg)", textDecoration: "none" };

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

export default async function SettingsLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { slug: string };
}) {
  const slug = decodeURIComponent(params.slug);
  let me: Me;
  try {
    me = await serverGet<Me>("/api/me");
  } catch {
    notFound();
  }
  const role = (me?.tenants ?? []).find((t) => t.id === slug)?.role;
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
        <Link href={`/t/${encodeURIComponent(slug)}/audit`} style={{ ...link, color: "var(--boop-color-fg-muted, #666)" }}>
          Audit log →
        </Link>
      </nav>
      {children}
    </div>
  );
}
