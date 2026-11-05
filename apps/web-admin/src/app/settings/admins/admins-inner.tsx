"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import { Button, DataTable, Input, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

type AdminAdminsResponse = components["schemas"]["AdminAdminsResponse"];

// BOOP-44: the admins management page — the
// platform_admins table's managed surface (D2). The env
// list (BOOP_PLATFORM_ADMIN_IDS) stays the tenant-claim
// bootstrap; precedence is documented in docs/secrets.md.
//
// BOOP-87 moved sign-in to GitHub, where ownership of the
// qubitquilt org is the admission rule. This table is no
// longer read at login: a row here is a managed list entry,
// and granting admin means making someone an org owner on
// GitHub. Whether the table is kept or dropped is tracked
// separately — see docs/secrets.md.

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
      // "Granted" would overstate it: a row here is a list
      // entry, not an access grant (BOOP-87). Sign-in access
      // comes from GitHub org ownership.
      setToast("List entry added. Sign-in access still needs org ownership on GitHub.");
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
      setToast("List entry removed. Revoke real access by removing org ownership on GitHub.");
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
            title="Admin list"
            subtitle="Not used for sign-in — GitHub org ownership decides access"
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
                  {a.oidc_sub || "(keyed on email)"}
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
          emptyLabel="No rows. Sign-in access comes from GitHub org ownership, so this list can stay empty."
          csvFilename="platform-admins.csv"
        />
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Add a list entry"
            subtitle="Does not grant sign-in access — make them an org owner on GitHub for that"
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
              Subject (optional — keyed on email when empty)
            </span>
            <Input
              value={sub}
              onChange={(e) => setSub(e.target.value)}
              placeholder="GitHub user id"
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

// Local toast placeholder. The admin surface has no shared toast
// primitive; a single-save confirmation is all this page needs.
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
      }}
    >
      <AdminApiProvider>
        <AdminsInner />
      </AdminApiProvider>
    </div>
  );
}
