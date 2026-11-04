"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Alert,
  AlertDescription,
  Avatar,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  PageContainer,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantMember } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-41 / D3/D5: the members screen. Table (avatar,
 * login, role, added-at, last-seen), invite-by-login,
 * role select, remove with confirmation.
 */

export default function MembersSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [members, setMembers] = useState<TenantMember[]>([]);
  const [login, setLogin] = useState("");
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [selectedMember, setSelectedMember] = useState<TenantMember | null>(
    null,
  );
  // The removal error has to live in the dialog: it is the only thing
  // on screen while the confirmation is open, so the page-level status
  // would render behind the overlay and never be read.
  const [removeError, setRemoveError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const body = await tenantApi().listTenantMembers(slug);
      setMembers(body.members);
      setLoadState("ready");
    } catch {
      setLoadError(
        "We could not load workspace members. Reload before making changes.",
      );
      setLoadState("failed");
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const admins = members.filter((m) => m.role === "admin");
  const isLastAdminGuard = admins.length <= 1;
  // True only while the removal behind the open dialog is in flight.
  // Dismissal is blocked for that window alone, so an unrelated invite
  // cannot trap the dialog.
  const removing =
    selectedMember !== null && busy === selectedMember.user_id;

  async function invite() {
    const name = login.trim();
    if (!name) {
      setStatus({ kind: "err", text: "Enter a GitHub login to invite." });
      return;
    }
    if (loadState !== "ready") return;
    setStatus(null);
    setBusy(-1);
    try {
      const m = await tenantApi().inviteTenantMember(slug, name);
      setStatus({
        kind: "ok",
        text: `@${m.login} invited as a member. Their next GitHub sign-in lands on home.`,
      });
      setLogin("");
      await reload();
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not send the invite. Check the GitHub login and try again.",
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
    } catch {
      setStatus({
        kind: "err",
        text: "We could not update this member's role. Try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function remove(m: TenantMember) {
    setRemoveError(null);
    setBusy(m.user_id);
    try {
      await tenantApi().removeTenantMember(slug, m.user_id);
      setSelectedMember(null);
      await reload();
    } catch (e) {
      setRemoveError(
        e instanceof BoopApiError && e.status === 409
          ? "This member cannot be removed because the workspace needs at least one admin."
          : "We could not remove this member. Try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageContainer gap="gap-6" maxWidth={1100}>
      {loadError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {loadError}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              Reload settings
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Members"
            subtitle={
              loadState === "loading"
                ? "Loading…"
                : `${members.length} on this workspace`
            }
          />
        }
      >
        {loadState === "loading" ? (
          <div
            className="flex flex-col gap-2"
            aria-busy="true"
            aria-label="Loading members"
          >
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : loadState === "ready" ? (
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
                    <div className="flex flex-col items-start gap-1">
                      <Select
                        value={m.role}
                        disabled={guard || busy === m.user_id}
                        onValueChange={(v) => {
                          // Only a real change triggers the PATCH — the
                          // native select never fired on re-selecting the
                          // same option.
                          if (v !== m.role && (v === "admin" || v === "member"))
                            void changeRole(m, v);
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="min-h-8"
                          aria-label={`Role for @${m.login}`}
                          aria-describedby={
                            guard ? `role-guard-${m.user_id}` : undefined
                          }
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="admin">Admin</SelectItem>
                            <SelectItem value="member">Member</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      {guard ? (
                        <span
                          id={`role-guard-${m.user_id}`}
                          className="text-xs text-muted-foreground"
                        >
                          The last admin&apos;s role cannot change (the tenant
                          would have no admin)
                        </span>
                      ) : null}
                    </div>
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
                    <div className="flex flex-col items-end gap-1">
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={guard || busy === m.user_id}
                        aria-describedby={
                          guard ? `remove-guard-${m.user_id}` : undefined
                        }
                        onClick={() => {
                          setRemoveError(null);
                          setSelectedMember(m);
                        }}
                      >
                        Remove
                      </Button>
                      {guard ? (
                        <span
                          id={`remove-guard-${m.user_id}`}
                          className="text-right text-xs text-muted-foreground"
                        >
                          The last admin cannot be removed (the tenant would
                          have no admin)
                        </span>
                      ) : null}
                    </div>
                  );
                },
              },
            ]}
            rows={members}
            rowKey={(m) => String(m.user_id)}
            emptyLabel="No members yet."
            csvFilename={`members-${slug}.csv`}
          />
        ) : null}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Invite a member"
            subtitle="Add a GitHub login to the workspace"
          />
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <Input
            aria-label="GitHub login to invite"
            placeholder="GitHub login to invite"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            className="w-full sm:max-w-sm"
            disabled={loadState !== "ready" || busy !== null}
          />
          <Button
            variant="primary"
            disabled={loadState !== "ready" || busy !== null}
            onClick={() => void invite()}
          >
            {busy === -1 ? "Inviting…" : "Invite as member"}
          </Button>
        </div>
        {status ? (
          <p
            role={status.kind === "err" ? "alert" : "status"}
            className={
              status.kind === "ok"
                ? "mt-3 text-sm text-status-succeeded-fg"
                : "mt-3 text-sm text-destructive"
            }
          >
            {status.text}
          </p>
        ) : null}
        <p className="mt-3 text-sm text-muted-foreground">
          Invites resolve through GitHub and upsert the membership as a member.
          A user who has never signed in still gets the row: their first
          sign-in through the tenant&apos;s GitHub App lands on home.
        </p>
      </Surface>
      <Dialog
        open={selectedMember !== null}
        onOpenChange={(open) => {
          // A dismissal while the removal is in flight would close the
          // only surface that reports a failure, and the admin would
          // never learn the removal did not happen.
          if (!open && removing) return;
          if (!open) setSelectedMember(null);
        }}
      >
        <DialogContent aria-label="Remove workspace member">
          <DialogHeader>
            <DialogTitle>
              Remove {selectedMember ? `@${selectedMember.login}` : "member"}?
            </DialogTitle>
            <DialogDescription>
              They will lose access to this workspace. Their GitHub account and
              pull requests will not change. The last admin cannot be removed.
            </DialogDescription>
          </DialogHeader>
          {removeError ? (
            <Alert variant="destructive">
              <AlertDescription>{removeError}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button
              variant="secondary"
              disabled={removing}
              onClick={() => setSelectedMember(null)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!selectedMember || busy !== null}
              onClick={() => selectedMember && void remove(selectedMember)}
            >
              {busy !== null ? "Removing…" : "Remove member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}
