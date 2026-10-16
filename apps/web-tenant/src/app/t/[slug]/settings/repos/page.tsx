"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Button,
  DataTable,
  Input,
  RunStatusBadge,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantRepo } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-41 / D4: the repos screen. Status badges
 * (provisioning pulses — the token's boop-pulse keyframe —,
 * ready, stale muted), the add form (owner/name → POST),
 * and per-row resync/remove with confirm.
 */

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const selectStyle: React.CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "6px 10px",
  fontSize: "var(--boop-font-size-sm)",
  fontFamily: "inherit",
};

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
  const slug = decodeURIComponent(params.slug);
  const [repos, setRepos] = useState<TenantRepo[]>([]);
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const body = await tenantApi().listTenantRepos(slug);
      setRepos(body.repos);
    } catch (e) {
      setLoadError(
        e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
      );
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function addRepo() {
    if (!owner.trim() || !name.trim()) {
      setStatus({ kind: "err", text: "owner and name are required" });
      return;
    }
    setStatus(null);
    setBusy("add");
    try {
      await tenantApi().addTenantRepo(slug, owner.trim(), name.trim());
      setStatus({
        kind: "ok",
        text: `Provisioning ${owner}/${name} started — watching for the ready transition.`,
      });
      setOwner("");
      setName("");
      setTimeout(() => void reload(), 4000);
      setTimeout(() => void reload(), 12000);
    } catch (e) {
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? `onboard failed (${e.status})`
          : String(e),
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
    } catch (e) {
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? `resync failed (${e.status})`
          : String(e),
      });
    } finally {
      setBusy(null);
    }
  }

  async function remove(repo: TenantRepo) {
    if (
      !window.confirm(
        `Remove ${repo.owner}/${repo.name} from this tenant? Reviews stop immediately; cleanup runs separately.`,
      )
    ) {
      return;
    }
    setBusy(`${repo.owner}/${repo.name}`);
    try {
      await tenantApi().removeTenantRepo(slug, repo.owner, repo.name);
      await reload();
    } catch (e) {
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? `remove failed (${e.status})`
          : String(e),
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1100,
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
            title="Repos"
            subtitle={`${repos.length} onboarded`}
          />
        }
      >
        <DataTable<TenantRepo>
          columns={[
            {
              key: "name",
              header: "Repo",
              render: (r) => (
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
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
              render: (r) => <RunStatusBadge status={stateToStatus(r.onboarding_state)} />,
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
                      fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                      color: "var(--boop-fg-soft)",
                      fontSize: "var(--boop-font-size-2xs)",
                    }}
                  >
                    {r.last_synced_sha.slice(0, 7)}
                  </code>
                ) : (
                  <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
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
                    onClick={() => void remove(r)}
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
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Add a repo"
            subtitle="Onboard a GitHub repo to start reviewing"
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
            placeholder="owner"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            style={{ width: 200 }}
          />
          <span style={{ color: "var(--boop-fg-faint)" }}>/</span>
          <Input
            placeholder="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={{ width: 200 }}
          />
          <Button
            variant="primary"
            disabled={busy !== null}
            onClick={() => void addRepo()}
          >
            {busy === "add" ? "Onboarding…" : "Add repo"}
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
          Removal takes the repo out of the allowlist immediately; the
          PVC/Lease cleanup is scheduled separately (no destructive
          deletes from this screen).
        </p>
      </Surface>
    </div>
  );
}
