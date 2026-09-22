"use client";

import { useCallback, useEffect, useState, use } from "react";
import type { TenantMember } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-284b / D3/D5: the members screen. Table (avatar,
 * login, role, added-at, last-seen), invite-by-login,
 * role select, remove with confirmation. The last-admin
 * block mirrors the store guard: when exactly one admin
 * row remains, the role select + remove button disable
 * with a tooltip — the server answers the same attempt
 * with 409 either way.
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 760 };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const avatar: React.CSSProperties = { width: 24, height: 24, borderRadius: "50%", verticalAlign: "middle" };
const button: React.CSSProperties = {
  padding: "0.25rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const buttonPrimary: React.CSSProperties = { ...button, background: "var(--boop-color-fg)", color: "var(--boop-color-bg, #fff)" };
const select: React.CSSProperties = {
  padding: "0.25rem 0.4rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.85rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.85rem" };

export default function MembersSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [members, setMembers] = useState<TenantMember[]>([]);
  const [login, setLogin] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      const body = await tenantApi().listTenantMembers(slug);
      setMembers(body.members);
    } catch (e) {
      setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const admins = members.filter((m) => m.role === "admin");
  const isLastAdminGuard = admins.length <= 1;
  async function invite() {
    const name = login.trim();
    if (!name) {
      setStatus({ kind: "err", text: "login is required" });
      return;
    }
    setStatus(null);
    setBusy(-1);
    try {
      const m = await tenantApi().inviteTenantMember(slug, name);
      setStatus({ kind: "ok", text: `@${m.login} invited as a member — their next GitHub sign-in lands on home.` });
      setLogin("");
      await reload();
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `invite failed (${e.status})`) : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function changeRole(m: TenantMember, role: "admin" | "member") {
    setStatus(null);
    setBusy(m.user_id);
    try {
      await tenantApi().setTenantMemberRole(slug, m.user_id, role);
      await reload();
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `role change failed (${e.status})` : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function remove(m: TenantMember) {
    if (!window.confirm(`Remove @${m.login} from this tenant?`)) return;
    setStatus(null);
    setBusy(m.user_id);
    try {
      await tenantApi().removeTenantMember(slug, m.user_id);
      await reload();
    } catch (e) {
      if (e instanceof BoopApiError && e.status === 409) {
        setStatus({ kind: "err", text: "Blocked — the tenant would be left without an admin." });
      } else {
        setStatus({ kind: "err", text: e instanceof BoopApiError ? `remove failed (${e.status})` : String(e) });
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div style={page}>
      <h3 style={{ margin: 0 }}>Members</h3>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <table style={table}>
        <thead>
          <tr>
            <th style={th}>Member</th>
            <th style={th}>Role</th>
            <th style={th}>Added</th>
            <th style={th}>Last seen</th>
            <th style={th}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {members.map((m) => {
            const guard = isLastAdminGuard && m.role === "admin";
            return (
              <tr key={m.user_id}>
                <td style={td}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {m.avatar_url ? <img src={m.avatar_url} alt="" style={avatar} /> : <span style={{ ...avatar, display: "inline-block", background: "var(--boop-status-neutral-bg, #ddd)" }} />}
                  <span style={{ marginLeft: "0.5rem" }}>@{m.login}</span>
                </td>
                <td style={td}>
                  <select
                    style={select}
                    value={m.role}
                    disabled={guard || busy === m.user_id}
                    title={guard ? "The last admin's role cannot change (the tenant would have no admin)" : undefined}
                    onChange={(e) => void changeRole(m, e.target.value as "admin" | "member")}
                  >
                    <option value="admin">admin</option>
                    <option value="member">member</option>
                  </select>
                </td>
                <td style={td}>{fmtDateTime(m.created_at)}</td>
                <td style={td}>{m.last_seen_at ? fmtDateTime(m.last_seen_at) : <span style={muted}>never</span>}</td>
                <td style={td}>
                  <button
                    style={button}
                    disabled={guard || busy === m.user_id}
                    title={guard ? "The last admin cannot be removed (the tenant would have no admin)" : undefined}
                    onClick={() => void remove(m)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
        <input
          style={{ ...select, minWidth: 200 }}
          placeholder="GitHub login to invite"
          value={login}
          onChange={(e) => setLogin(e.target.value)}
        />
        <button style={buttonPrimary} disabled={busy === -1} onClick={() => void invite()}>
          {busy === -1 ? "Inviting…" : "Invite as member"}
        </button>
        {status ? <span style={status.kind === "ok" ? ok : err}>{status.text}</span> : null}
      </div>
      <p style={{ ...muted, margin: 0 }}>
        Invites resolve through GitHub and upsert the membership as a member. A user who has never signed in still gets
        the row — their first sign-in through the tenant&apos;s GitHub App lands on home.
      </p>
    </div>
  );
}
