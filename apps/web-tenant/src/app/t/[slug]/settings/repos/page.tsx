"use client";

import { useCallback, useEffect, useState, use } from "react";
import type { TenantRepo } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-284a / D4: the repos screen. Status badges
 * (provisioning pulses — the token's boop-pulse keyframe —,
 * ready, stale muted), the add form (owner/name → POST),
 * and per-row resync/remove with confirm. The list polls
 * once a few seconds after an add so the provisioning →
 * ready transition is visible.
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 760 };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const button: React.CSSProperties = {
  padding: "0.25rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const buttonPrimary: React.CSSProperties = { ...button, background: "var(--boop-color-fg)", color: "var(--boop-color-bg, #fff)" };
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.85rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.85rem" };

function StateBadge({ state }: { state: string }) {
  if (state === "provisioning") {
    return (
      <span style={{ color: "var(--boop-status-running-fg, #1a4fa0)", animation: "boop-pulse 1.5s ease-in-out infinite" }}>
        ● provisioning
      </span>
    );
  }
  if (state === "ready") {
    return <span style={{ color: "var(--boop-status-succeeded-fg, #1a6b3c)" }}>● ready</span>;
  }
  if (state === "failed") {
    return <span style={{ color: "var(--boop-status-failed-fg, #a02020)" }}>● failed</span>;
  }
  // stale (or pending) renders muted
  return <span style={muted}>● {state}</span>;
}

export default function ReposSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [repos, setRepos] = useState<TenantRepo[]>([]);
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const body = await tenantApi().listTenantRepos(slug);
      setRepos(body.repos);
    } catch (e) {
      setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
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
      setStatus({ kind: "ok", text: `Provisioning ${owner}/${name} started — watching for the ready transition.` });
      setOwner("");
      setName("");
      // D4: poll the list once after an add so the
      // provisioning transition shows up without a manual
      // refresh.
      setTimeout(() => void reload(), 4000);
      setTimeout(() => void reload(), 12000);
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `onboard failed (${e.status})` : String(e) });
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
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `resync failed (${e.status})` : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function remove(repo: TenantRepo) {
    if (!window.confirm(`Remove ${repo.owner}/${repo.name} from this tenant? Reviews stop immediately; cleanup runs separately.`)) {
      return;
    }
    setBusy(`${repo.owner}/${repo.name}`);
    try {
      await tenantApi().removeTenantRepo(slug, repo.owner, repo.name);
      await reload();
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? `remove failed (${e.status})` : String(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div style={page}>
      <h3 style={{ margin: 0 }}>Repos</h3>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <table style={table}>
        <thead>
          <tr>
            <th style={th}>Repo</th>
            <th style={th}>State</th>
            <th style={th}>Last synced</th>
            <th style={th}>SHA</th>
            <th style={th}>LFS</th>
            <th style={th}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {repos.map((r) => (
            <tr key={`${r.owner}/${r.name}`}>
              <td style={td}>
                {r.owner}/{r.name}
              </td>
              <td style={td}>
                <StateBadge state={r.onboarding_state} />
              </td>
              <td style={td}>{r.last_synced_at ? fmtDateTime(r.last_synced_at) : <span style={muted}>never</span>}</td>
              <td style={td}>{r.last_synced_sha ? <code>{r.last_synced_sha.slice(0, 7)}</code> : <span style={muted}>—</span>}</td>
              <td style={td}>{r.lfs_enabled ? "yes" : "no"}</td>
              <td style={td}>
                <div style={{ display: "flex", gap: "0.4rem" }}>
                  <button style={button} disabled={busy !== null} onClick={() => void resync(r)}>
                    Resync
                  </button>
                  <button style={button} disabled={busy !== null} onClick={() => void remove(r)}>
                    Remove
                  </button>
                </div>
              </td>
            </tr>
          ))}
          {repos.length === 0 ? (
            <tr>
              <td style={td} colSpan={6}>
                No repos onboarded yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
        <input style={input} placeholder="owner" value={owner} onChange={(e) => setOwner(e.target.value)} />
        <span>/</span>
        <input style={input} placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
        <button style={buttonPrimary} disabled={busy !== null} onClick={() => void addRepo()}>
          {busy === "add" ? "Onboarding…" : "Add repo"}
        </button>
        {status ? <span style={status.kind === "ok" ? ok : err}>{status.text}</span> : null}
      </div>
      <p style={{ ...muted, margin: 0 }}>
        Removal takes the repo out of the allowlist immediately; the PVC/Lease cleanup is scheduled separately (no
        destructive deletes from this screen).
      </p>
    </div>
  );
}
