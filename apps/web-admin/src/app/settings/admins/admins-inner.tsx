"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData, errorText } from "../../../lib/use-api-data";

type AdminAdminsResponse = components["schemas"]["AdminAdminsResponse"];

// BOOP-287e: the admins management page — the
// platform_admins table's managed surface (D2). The env
// list (BOOP_PLATFORM_ADMIN_IDS) stays the tenant-claim
// bootstrap; precedence is documented in docs/secrets.md.

type PlatformAdmin = {
  oidc_sub: string;
  email: string;
  display_name: string;
  added_at: string;
  added_by: string;
};

function AdminsInner() {
  const api = useAdminApi();
  const admins = useApiData<AdminAdminsResponse>("/api/admin/settings/admins");
  const [sub, setSub] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const grant = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await api.post("/api/admin/settings/admins", {
        ...(sub.trim() ? { oidc_sub: sub.trim() } : {}),
        email: email.trim(),
        display_name: name.trim(),
      });
      setSub("");
      setEmail("");
      setName("");
      admins.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (target: string) => {
    setErr(null);
    try {
      await api.del(`/api/admin/settings/admins/${encodeURIComponent(target)}`);
      admins.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  return (
    <div>
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "var(--boop-font-size)", marginBottom: "1.5rem" }}>
        <thead>
          <tr>
            {["Subject", "Email", "Display name", "Added at", "Added by", ""].map((h) => (
              <th key={h} style={{ textAlign: "left", padding: "4px 10px", borderBottom: "2px solid var(--boop-color-border)" }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(admins.data?.admins ?? []).map((a) => (
            <tr key={a.oidc_sub}>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}><code>{a.oidc_sub || "(email seed — adopts on first login)"}</code></td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{a.email || "—"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{a.display_name || "—"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{a.added_at?.slice(0, 10)}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{a.added_by}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>
                <button type="button" onClick={() => revoke(a.oidc_sub)}>Revoke</button>
              </td>
            </tr>
          ))}
          {(admins.data?.admins ?? []).length === 0 ? (
            <tr><td colSpan={6} style={{ padding: 10, color: "var(--boop-color-muted)" }}>No platform admins — seed the first row or grant one here.</td></tr>
          ) : null}
        </tbody>
      </table>
      <form onSubmit={grant} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span>Subject (optional — seeds by email when empty)</span>
          <input value={sub} onChange={(e) => setSub(e.target.value)} placeholder="oidc subject claim" />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span>Email</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span>Display name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="submit" disabled={busy}>{busy ? "Granting…" : "Grant admin"}</button>
      </form>
      {err ? <p style={errorText}>⚠ {err}</p> : null}
    </div>
  );
}

export function AdminsPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Admins</h1>
      <AdminApiProvider>
        <AdminsInner />
      </AdminApiProvider>
    </div>
  );
}
