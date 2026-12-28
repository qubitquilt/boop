"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import {
  Alert,
  AlertDescription,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

type AdminAdminsResponse = components["schemas"]["AdminAdminsResponse"];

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
  const [pendingRevoke, setPendingRevoke] = useState<PlatformAdmin | null>(null);
  const [revoking, setRevoking] = useState(false);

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
      setToast("List entry added. Sign-in access still needs org ownership on GitHub.");
      admins.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!pendingRevoke) return;
    setRevoking(true);
    setErr(null);
    try {
      await api.del(`/api/admin/settings/admins/${encodeURIComponent(pendingRevoke.oidc_sub)}`);
      setToast("List entry removed. Revoke real access by removing org ownership on GitHub.");
      setPendingRevoke(null);
      admins.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Admin list"
            subtitle="Legacy directory — GitHub org ownership controls real sign-in access"
          />
        }
      >
        {admins.error ? (
          <Alert variant="destructive" role="alert" className="mb-4">
            <AlertDescription>{admins.error}</AlertDescription>
          </Alert>
        ) : null}
        <DataTable<PlatformAdmin>
          columns={[
            {
              key: "oidc_sub",
              header: "Subject",
              render: (a) => (
                <code className="font-mono text-muted-foreground">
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
                  onClick={() => setPendingRevoke(a)}
                >
                  Revoke
                </Button>
              ),
            },
          ]}
          rows={admins.data?.admins ?? []}
          loading={admins.loading}
          rowKey={(a) => a.oidc_sub || a.email}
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
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,160px),1fr))] items-end gap-4"
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="admin-sub" className="text-xs tracking-wider text-muted-foreground uppercase">
              Subject (optional — keyed on email when empty)
            </Label>
            <Input
              id="admin-sub"
              value={sub}
              onChange={(e) => setSub(e.target.value)}
              placeholder="GitHub user id"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="admin-email" className="text-xs tracking-wider text-muted-foreground uppercase">
              Email
            </Label>
            <Input
              id="admin-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="admin-name" className="text-xs tracking-wider text-muted-foreground uppercase">
              Display name
            </Label>
            <Input
              id="admin-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Adding…" : "Add list entry"}
          </Button>
        </form>
        {err ? (
          <Alert variant="destructive" role="alert" className="mt-4">
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        ) : null}
      </Surface>

      <Dialog open={pendingRevoke !== null} onOpenChange={(open) => { if (!open) setPendingRevoke(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove admin list entry</DialogTitle>
            <DialogDescription>
              Remove {pendingRevoke?.display_name || pendingRevoke?.email || pendingRevoke?.oidc_sub} from the legacy admin list?
              Real console access is still governed by GitHub org ownership.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" disabled={revoking} onClick={() => setPendingRevoke(null)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={revoking} onClick={() => void confirmRevoke()}>
              {revoking ? "Removing…" : "Remove entry"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {toast ? <ToastHack text={toast} onDismiss={() => setToast(null)} /> : null}
    </div>
  );
}

function ToastHack({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <div
      role="status"
      className="fixed right-5 bottom-5 z-30 flex items-center gap-3 rounded-md border bg-card px-3 py-2.5 text-foreground shadow-lg"
    >
      <span>{text}</span>
      <button
        type="button"
        onClick={onDismiss}
        className="cursor-pointer border-0 bg-transparent p-0 text-xs text-primary hover:underline"
      >
        Dismiss
      </button>
    </div>
  );
}

export function AdminsPage() {
  return (
    <div className="mx-auto w-full max-w-[1200px] p-[var(--boop-gutter)]">
      <AdminApiProvider>
        <AdminsInner />
      </AdminApiProvider>
    </div>
  );
}
