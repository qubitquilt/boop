"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import { Button, DataTable, Input, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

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
  const [toast, setToast] = useState<string | null>(null);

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
      setToast("Admin granted.");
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
      setToast("Admin revoked.");
      admins.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Current admins"
            subtitle="The platform_admins table"
          />
        }
      >
        <DataTable<PlatformAdmin>
          columns={[
            {
              key: "oidc_sub",
              header: "Subject",
              render: (a) => (
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {a.oidc_sub || "(email seed — adopts on first login)"}
                </code>
              ),
            },
            { key: "email", header: "Email" },
            { key: "display_name", header: "Display name" },
            {
              key: "added_at",
              header: "Added at",
              value: (a) => a.added_at?.slice(0, 10),
            },
            { key: "added_by", header: "Added by" },
            {
              key: "revoke",
              header: "",
              render: (a) => (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => revoke(a.oidc_sub)}
                >
                  Revoke
                </Button>
              ),
            },
          ]}
          rows={admins.data?.admins ?? []}
          rowKey={(a) => a.oidc_sub}
          emptyLabel="No platform admins — seed the first row or grant one below."
          csvFilename="platform-admins.csv"
        />
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Grant admin"
            subtitle="Add a row to the platform_admins table"
          />
        }
      >
        <form
          onSubmit={grant}
          style={{
            display: "grid",
            // Four fixed tracks (three fields + the button) overflow
            // a phone pane. auto-fit drops the button onto its own
            // row once the fields can no longer hold their share.
            gridTemplateColumns:
              "repeat(auto-fit, minmax(min(100%, 160px), 1fr))",
            gap: "var(--boop-spacing-md)",
            alignItems: "flex-end",
          }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span
              style={{
                fontSize: "var(--boop-font-size-2xs)",
                color: "var(--boop-fg-muted)",
                textTransform: "uppercase",
                letterSpacing: "0.06em",
              }}
            >
              Subject (optional — seeds by email when empty)
            </span>
            <Input
              value={sub}
              onChange={(e) => setSub(e.target.value)}
              placeholder="oidc subject claim"
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span
              style={{
                fontSize: "var(--boop-font-size-2xs)",
                color: "var(--boop-fg-muted)",
                textTransform: "uppercase",
                letterSpacing: "0.06em",
              }}
            >
              Email
            </span>
            <Input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span
              style={{
                fontSize: "var(--boop-font-size-2xs)",
                color: "var(--boop-fg-muted)",
                textTransform: "uppercase",
                letterSpacing: "0.06em",
              }}
            >
              Display name
            </span>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Granting…" : "Grant admin"}
          </Button>
        </form>
        {err ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-md) 0 0",
            }}
          >
            ⚠ {err}
          </p>
        ) : null}
      </Surface>
      {toast ? <ToastHack text={toast} onDismiss={() => setToast(null)} /> : null}
    </div>
  );
}

// Local toast placeholder — the package Toast needs an icon prop.
function ToastHack({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <div
      style={{
        position: "fixed",
        bottom: 20,
        right: 22,
        zIndex: 30,
        background: "var(--boop-surface-3)",
        border: "1px solid var(--boop-border)",
        borderRadius: "var(--boop-radius-md)",
        padding: 11,
        display: "flex",
        gap: 10,
        alignItems: "center",
        color: "var(--boop-fg)",
      }}
    >
      <span>{text}</span>
      <button
        type="button"
        onClick={onDismiss}
        style={{
          background: "transparent",
          border: 0,
          color: "var(--boop-accent)",
          fontSize: "var(--boop-font-size-2xs)",
          cursor: "pointer",
          fontFamily: "inherit",
        }}
      >
        Dismiss
      </button>
    </div>
  );
}

export function AdminsPage() {
  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1200,
        margin: "0 auto",
      }}
    >
      <AdminApiProvider>
        <AdminsInner />
      </AdminApiProvider>
    </div>
  );
}
