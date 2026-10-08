"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Avatar,
  Button,
  DataTable,
  Input,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantMember } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-284b / D3/D5: the members screen. Table (avatar,
 * login, role, added-at, last-seen), invite-by-login,
 * role select, remove with confirmation.
 */

const selectStyle: React.CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "5px 8px",
  fontSize: "var(--boop-font-size-2xs)",
  fontFamily: "inherit",
};

export default function MembersSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [members, setMembers] = useState<TenantMember[]>([]);
  const [login, setLogin] = useState("");
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      const body = await tenantApi().listTenantMembers(slug);
      setMembers(body.members);
    } catch (e) {
      setLoadError(
        e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
      );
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
      setStatus({
        kind: "ok",
        text: `@${m.login} invited as a member — their next GitHub sign-in lands on home.`,
      });
      setLogin("");
      await reload();
    } catch (e) {
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? e.param
            ? `${e.param.field}: ${e.param.message}`
            : `invite failed (${e.status})`
          : String(e),
      });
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
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? `role change failed (${e.status})`
          : String(e),
      });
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
        setStatus({
          kind: "err",
          text: "Blocked — the tenant would be left without an admin.",
        });
      } else {
        setStatus({
          kind: "err",
          text: e instanceof BoopApiError
            ? `remove failed (${e.status})`
            : String(e),
        });
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 1100,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      {loadError ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {loadError}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Members"
            subtitle={`${members.length} on this workspace`}
          />
        }
      >
        <DataTable<TenantMember>
          columns={[
            {
              key: "login",
              header: "Member",
              render: (m) => (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Avatar
                    initials={m.login.slice(0, 2).toUpperCase()}
                    imageSrc={m.avatar_url}
                    size={24}
                  />
                  <span style={{ color: "var(--boop-fg)" }}>@{m.login}</span>
                </span>
              ),
            },
            {
              key: "role",
              header: "Role",
              render: (m) => {
                const guard = isLastAdminGuard && m.role === "admin";
                return (
                  <select
                    value={m.role}
                    disabled={guard || busy === m.user_id}
                    title={
                      guard
                        ? "The last admin's role cannot change (the tenant would have no admin)"
                        : undefined
                    }
                    onChange={(e) =>
                      void changeRole(
                        m,
                        e.target.value as "admin" | "member",
                      )
                    }
                    style={selectStyle}
                  >
                    <option value="admin">admin</option>
                    <option value="member">member</option>
                  </select>
                );
              },
            },
            {
              key: "created_at",
              header: "Added",
              value: (m) => fmtDateTime(m.created_at),
            },
            {
              key: "last_seen_at",
              header: "Last seen",
              value: (m) =>
                m.last_seen_at ? fmtDateTime(m.last_seen_at) : "never",
            },
            {
              key: "actions",
              header: "",
              render: (m) => {
                const guard = isLastAdminGuard && m.role === "admin";
                return (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={guard || busy === m.user_id}
                    title={
                      guard
                        ? "The last admin cannot be removed (the tenant would have no admin)"
                        : undefined
                    }
                    onClick={() => void remove(m)}
                  >
                    Remove
                  </Button>
                );
              },
            },
          ]}
          rows={members}
          rowKey={(m) => String(m.user_id)}
          emptyLabel="No members yet."
          csvFilename={`members-${slug}.csv`}
        />
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Invite a member"
            subtitle="Add a GitHub login to the workspace"
          />
        }
      >
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-md)",
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <Input
            placeholder="GitHub login to invite"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            style={{ minWidth: 240 }}
          />
          <Button variant="primary" disabled={busy === -1} onClick={() => void invite()}>
            {busy === -1 ? "Inviting…" : "Invite as member"}
          </Button>
        </div>
        {status ? (
          <p
            style={{
              color:
                status.kind === "ok"
                  ? "var(--boop-accent-good)"
                  : "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-md) 0 0",
            }}
          >
            {status.text}
          </p>
        ) : null}
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            margin: "var(--boop-spacing-md) 0 0",
          }}
        >
          Invites resolve through GitHub and upsert the membership as
          a member. A user who has never signed in still gets the
          row — their first sign-in through the tenant&apos;s GitHub
          App lands on home.
        </p>
      </Surface>
    </div>
  );
}
