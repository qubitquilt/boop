"use client";

import { useCallback, useEffect, useState, use } from "react";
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
  PageContainer,
  RunStatusBadge,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantRepo } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-41 / D4: the repos screen. Status badges
 * (provisioning pulses, using the token's boop-pulse keyframe,
 * ready, stale muted), the add form (owner/name → POST),
 * and per-row resync/remove with confirm.
 */

function stateToStatus(
  state: string,
): "pending" | "running" | "succeeded" | "failed" | "canceled" {
  if (state === "ready") return "succeeded";
  if (state === "provisioning") return "running";
  if (state === "failed") return "failed";
  return "pending";
}

export default function ReposSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [repos, setRepos] = useState<TenantRepo[]>([]);
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [selectedRepo, setSelectedRepo] = useState<TenantRepo | null>(null);
  // The removal error has to live in the dialog: it is the only thing
  // on screen while the confirmation is open, so the page-level status
  // would render behind the overlay and never be read.
  const [removeError, setRemoveError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const body = await tenantApi().listTenantRepos(slug);
      setRepos(body.repos);
      setLoadState("ready");
    } catch {
      setLoadError(
        "We could not load connected repositories. Reload before making changes.",
      );
      setLoadState("failed");
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // True only while the removal behind the open dialog is in flight.
  // Dismissal is blocked for that window alone, so an unrelated add or
  // resync cannot trap the dialog.
  const removing =
    selectedRepo !== null &&
    busy === `${selectedRepo.owner}/${selectedRepo.name}`;

  async function addRepo() {
    if (loadState !== "ready" || busy !== null) return;
    if (!owner.trim() || !name.trim()) {
      setStatus({
        kind: "err",
        text: "Enter both a GitHub owner and repository name.",
      });
      return;
    }
    setStatus(null);
    setBusy("add");
    try {
      await tenantApi().addTenantRepo(slug, owner.trim(), name.trim());
      setStatus({
        kind: "ok",
        text: `Provisioning ${owner}/${name} started. Watching for the ready transition.`,
      });
      setOwner("");
      setName("");
      setTimeout(() => void reload(), 4000);
      setTimeout(() => void reload(), 12000);
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not add this repository. Check the owner and repository name, then try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function resync(repo: TenantRepo) {
    setBusy(`${repo.owner}/${repo.name}`);
    try {
      await tenantApi().resyncTenantRepo(slug, repo.owner, repo.name);
      await reload();
    } catch {
      setStatus({
        kind: "err",
        text: "We could not resync this repository. Try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function remove(repo: TenantRepo) {
    setRemoveError(null);
    setBusy(`${repo.owner}/${repo.name}`);
    try {
      await tenantApi().removeTenantRepo(slug, repo.owner, repo.name);
      setSelectedRepo(null);
      await reload();
    } catch {
      setRemoveError("We could not remove this repository. Try again.");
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
            title="Repos"
            subtitle={
              loadState === "loading" ? "Loading…" : `${repos.length} onboarded`
            }
          />
        }
      >
        {loadState === "loading" ? (
          <div
            className="flex flex-col gap-2"
            aria-busy="true"
            aria-label="Loading repositories"
          >
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : loadState === "ready" ? (
          <DataTable<TenantRepo>
            columns={[
              {
                key: "name",
                header: "Repo",
                render: (r) => (
                  <code
                    style={{
                      fontFamily:
                        "var(--boop-font-mono, ui-monospace, monospace)",
                      color: "var(--boop-fg-soft)",
                      fontSize: "var(--boop-font-size-2xs)",
                    }}
                  >
                    {r.owner}/{r.name}
                  </code>
                ),
              },
              {
                key: "state",
                header: "State",
                render: (r) => (
                  <RunStatusBadge status={stateToStatus(r.onboarding_state)} />
                ),
              },
              {
                key: "last_synced_at",
                header: "Last synced",
                value: (r) =>
                  r.last_synced_at ? fmtDateTime(r.last_synced_at) : "never",
              },
              {
                key: "last_synced_sha",
                header: "SHA",
                render: (r) =>
                  r.last_synced_sha ? (
                    <code
                      style={{
                        fontFamily:
                          "var(--boop-font-mono, ui-monospace, monospace)",
                        color: "var(--boop-fg-soft)",
                        fontSize: "var(--boop-font-size-2xs)",
                      }}
                    >
                      {r.last_synced_sha.slice(0, 7)}
                    </code>
                  ) : (
                    <span style={{ color: "var(--boop-fg-faint)" }}>-</span>
                  ),
              },
              {
                key: "lfs",
                header: "LFS",
                value: (r) => (r.lfs_enabled ? "yes" : "no"),
              },
              {
                key: "actions",
                header: "",
                render: (r) => (
                  <div style={{ display: "flex", gap: 4 }}>
                    <Button
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void resync(r)}
                    >
                      Resync
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy !== null}
                      onClick={() => {
                        setRemoveError(null);
                        setSelectedRepo(r);
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                ),
              },
            ]}
            rows={repos}
            rowKey={(r) => `${r.owner}/${r.name}`}
            emptyLabel="No repos onboarded yet."
            csvFilename={`repos-${slug}.csv`}
          />
        ) : null}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Add a repo"
            subtitle="Onboard a GitHub repo to start reviewing"
          />
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="GitHub owner"
            placeholder="owner"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            className="w-full sm:w-52"
            disabled={loadState !== "ready" || busy !== null}
          />
          <span className="hidden text-muted-foreground sm:inline" aria-hidden>
            /
          </span>
          <Input
            aria-label="Repository name"
            placeholder="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full sm:w-52"
            disabled={loadState !== "ready" || busy !== null}
          />
          <Button
            variant="primary"
            disabled={loadState !== "ready" || busy !== null}
            onClick={() => void addRepo()}
          >
            {busy === "add" ? "Onboarding…" : "Add repo"}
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
          Removal takes the repo out of the allowlist immediately; the PVC/Lease
          cleanup is scheduled separately (no destructive deletes from this
          screen).
        </p>
      </Surface>
      <Dialog
        open={selectedRepo !== null}
        onOpenChange={(open) => {
          // A dismissal while the removal is in flight would close the
          // only surface that reports a failure, and the user would
          // never learn the removal did not happen.
          if (!open && removing) return;
          if (!open) setSelectedRepo(null);
        }}
      >
        <DialogContent aria-label="Remove repository">
          <DialogHeader>
            <DialogTitle>
              Remove{" "}
              {selectedRepo
                ? `${selectedRepo.owner}/${selectedRepo.name}`
                : "repository"}
              ?
            </DialogTitle>
            <DialogDescription>
              New reviews will stop for this repository immediately. Storage
              cleanup happens separately and is not triggered from this screen.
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
              onClick={() => setSelectedRepo(null)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!selectedRepo || busy !== null}
              onClick={() => selectedRepo && void remove(selectedRepo)}
            >
              {busy !== null ? "Removing…" : "Remove repository"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}
