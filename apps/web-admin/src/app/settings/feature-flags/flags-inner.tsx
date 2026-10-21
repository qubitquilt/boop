"use client";

import { useMemo, useState } from "react";
import type { components } from "@boop/api-client";
import { Button, DataTable, Input, Surface, SurfaceHeaderTitle, downloadCsvFile, toCsvMatrix } from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

type FlagsResponse = components["schemas"]["AdminFlagsResponse"];
type FeatureFlag = components["schemas"]["FeatureFlag"];

// BOOP-44 / BOOP-354: the feature-flags management page.
// Full CRUD from the admin perspective — create a tenant-wide
// or repo-scoped assignment, toggle, edit rollout, delete — plus
// a per-key roll-up and a warning on any key the runner does not
// recognise. The write stays free-form (the runner owns the key
// contract); `known_keys` is a warning source only.

const mono: React.CSSProperties = {
  fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
  color: "var(--boop-fg-soft)",
};

const scopeLabel = (f: FeatureFlag) =>
  f.repo_full_name === "" ? "tenant-wide" : f.repo_full_name;

function FlagsInner() {
  const api = useAdminApi();
  const flags = useApiData<FlagsResponse>("/api/admin/settings/flags");
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create form state.
  const [tenant, setTenant] = useState("");
  const [repo, setRepo] = useState("");
  const [key, setKey] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [rollout, setRollout] = useState(100);
  const [busy, setBusy] = useState(false);

  // Per-row rollout drafts. The input is controlled by the draft so
  // the blur-save and the Enable/Disable button read the same value —
  // otherwise a toggle right after an edit PUTs the stale server
  // rollout_pct and undoes the edit (BOOP-354 review).
  const [rolloutDrafts, setRolloutDrafts] = useState<Record<string, number>>({});

  const known = useMemo(
    () => new Set(flags.data?.known_keys ?? []),
    [flags.data?.known_keys],
  );
  // Only warn once the receiver has told us its key list — an
  // older receiver ships no known_keys and would otherwise mark
  // every row unknown.
  const showUnknown = known.size > 0;

  const flagRows = flags.data?.flags;
  const rows = flagRows ?? [];

  const flagPath = (f: FeatureFlag) =>
    `/api/admin/settings/flags/${encodeURIComponent(f.tenant_id)}/${encodeURIComponent(f.flag_key)}`;

  const rowId = (f: FeatureFlag) => `${f.tenant_id}/${f.repo_full_name}/${f.flag_key}`;
  const rolloutValue = (f: FeatureFlag) => rolloutDrafts[rowId(f)] ?? f.rollout_pct;
  const clearDraft = (f: FeatureFlag) =>
    setRolloutDrafts((d) => {
      if (!(rowId(f) in d)) return d;
      const next = { ...d };
      delete next[rowId(f)];
      return next;
    });

  const errorText = (ex: unknown) => (ex instanceof Error ? ex.message : String(ex));

  const write = async (
    path: string,
    body: { enabled: boolean; rollout_pct: number; repo_full_name?: string },
  ) => {
    setErr(null);
    setNotice(null);
    await api.put(path, body);
    flags.reload();
  };

  const createFlag = async () => {
    if (tenant.trim() === "" || key.trim() === "") {
      setErr("tenant and flag key are required");
      return;
    }
    setBusy(true);
    try {
      const body: { enabled: boolean; rollout_pct: number; repo_full_name?: string } = {
        enabled,
        rollout_pct: rollout,
      };
      if (repo.trim() !== "") body.repo_full_name = repo.trim();
      await api.put(
        `/api/admin/settings/flags/${encodeURIComponent(tenant.trim())}/${encodeURIComponent(key.trim())}`,
        body,
      );
      setNotice(
        `Saved ${key.trim()} for ${tenant.trim()}${repo.trim() ? ` (${repo.trim()})` : ""}`,
      );
      setKey("");
      flags.reload();
    } catch (ex) {
      setErr(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (f: FeatureFlag) => {
    try {
      await write(flagPath(f), {
        enabled: !f.enabled,
        rollout_pct: rolloutValue(f),
        ...(f.repo_full_name ? { repo_full_name: f.repo_full_name } : {}),
      });
    } catch (ex) {
      setErr(errorText(ex));
    } finally {
      clearDraft(f);
    }
  };

  const setRolloutPct = async (f: FeatureFlag, pct: number) => {
    if (pct < 0 || pct > 100 || pct === f.rollout_pct) {
      clearDraft(f);
      return;
    }
    try {
      await write(flagPath(f), {
        enabled: f.enabled,
        rollout_pct: pct,
        ...(f.repo_full_name ? { repo_full_name: f.repo_full_name } : {}),
      });
    } catch (ex) {
      setErr(errorText(ex));
    } finally {
      clearDraft(f);
    }
  };

  const remove = async (f: FeatureFlag) => {
    const message = f.repo_full_name
      ? `Delete the ${f.flag_key} override for ${f.repo_full_name}? The tenant-wide row for this key applies again to that repo.`
      : `Delete the tenant-wide ${f.flag_key} row? Repo overrides for this key remain and keep it on for their repos.`;
    if (typeof window !== "undefined" && !window.confirm(message)) {
      return;
    }
    setErr(null);
    setNotice(null);
    try {
      const q = f.repo_full_name ? `?repo_full_name=${encodeURIComponent(f.repo_full_name)}` : "";
      await api.del(`${flagPath(f)}${q}`);
      setNotice(`Deleted ${f.flag_key} for ${scopeLabel(f)}`);
      flags.reload();
    } catch (ex) {
      setErr(errorText(ex));
    }
  };

  // The per-key roll-up: every key, every scope that carries it.
  const rollup = useMemo(() => {
    const m = new Map<string, FeatureFlag[]>();
    for (const f of flagRows ?? []) {
      const arr = m.get(f.flag_key) ?? [];
      arr.push(f);
      m.set(f.flag_key, arr);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [flagRows]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Feature flags"
            subtitle="A flag reaches a run when enabled AND the run's bucketed user hash is below the rollout percentage. A repo-scoped row overrides the tenant-wide row for that repo. The resolved set rides the Job's BOOP_FEATURE_FLAGS_JSON env var."
          />
        }
        padding={0}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "var(--boop-spacing-sm)",
            alignItems: "flex-end",
            padding: "var(--boop-spacing-lg) var(--boop-spacing-lg) 0",
            marginBottom: "var(--boop-spacing-lg)",
          }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={labelStyle}>Tenant</span>
            <Input
              placeholder="acme"
              value={tenant}
              onChange={(e) => setTenant(e.target.value)}
              style={{ width: 150 }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={labelStyle}>Repo (optional)</span>
            <Input
              placeholder="owner/name"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              style={{ width: 190 }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={labelStyle}>Flag key</span>
            <Input
              placeholder="code_graph"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              style={{ width: 170 }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={labelStyle}>Rollout %</span>
            <Input
              type="number"
              min={0}
              max={100}
              value={rollout}
              onChange={(e) => setRollout(Number(e.target.value))}
              style={{ width: 90 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, paddingBottom: 8 }}>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span style={labelStyle}>Enabled</span>
          </label>
          <Button variant="primary" onClick={createFlag} disabled={busy}>
            {busy ? "Saving…" : "Create / update"}
          </Button>
        </div>

        {notice ? (
          <p style={{ color: "var(--boop-fg-soft)", fontSize: "var(--boop-font-size-sm)", margin: "0 0 var(--boop-spacing-sm)", padding: "0 var(--boop-spacing-lg)" }}>
            {notice}
          </p>
        ) : null}
        {err ? (
          <p style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-sm)", margin: "0 0 var(--boop-spacing-sm)", padding: "0 var(--boop-spacing-lg)" }}>
            ⚠ {err}
          </p>
        ) : null}

        <DataTable<FeatureFlag>
          columns={[
            // Rendered identity columns — the row must be
            // self-describing (tenant + scope + key), so these
            // are NOT filter dimensions.
            { key: "tenant_id", header: "Tenant", render: (f) => <code style={mono}>{f.tenant_id}</code> },
            {
              key: "repo_full_name",
              header: "Scope",
              value: (f) => scopeLabel(f),
              render: (f) => <code style={mono}>{scopeLabel(f)}</code>,
            },
            {
              key: "flag_key",
              header: "Flag",
              render: (f) => (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <code style={mono}>{f.flag_key}</code>
                  {showUnknown && !known.has(f.flag_key) ? (
                    <span
                      title="The runner does not recognise this key; it gates nothing."
                      style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-2xs)" }}
                    >
                      ⚠ unknown
                    </span>
                  ) : null}
                </span>
              ),
            },
            { key: "enabled", header: "Enabled", value: (f) => (f.enabled ? "on" : "off") },
            {
              key: "rollout_pct",
              header: "Rollout %",
              align: "right",
              render: (f) => (
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={rolloutValue(f)}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    setRolloutDrafts((d) => ({ ...d, [rowId(f)]: n }));
                  }}
                  onBlur={(e) => setRolloutPct(f, Number(e.target.value))}
                  style={{ width: 70 }}
                />
              ),
            },
            {
              key: "updated_at",
              header: "Updated",
              value: (f) => f.updated_at?.replace("T", " ").slice(0, 19),
            },
            {
              key: "actions",
              header: "",
              render: (f) => (
                <span style={{ display: "inline-flex", gap: 6 }}>
                  <Button size="sm" onClick={() => toggle(f)}>
                    {f.enabled ? "Disable" : "Enable"}
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => remove(f)}>
                    Delete
                  </Button>
                </span>
              ),
            },
            // Filter-only dimensions (TagFilter above the table).
            // Separate keys so they do not shadow the rendered
            // columns — a col.key that is asFilter renders no cell.
            { key: "tenant_filter", header: "Tenant", asFilter: true, value: (f) => f.tenant_id },
            { key: "scope_filter", header: "Scope", asFilter: true, value: (f) => scopeLabel(f) },
            { key: "flag_filter", header: "Flag", asFilter: true, value: (f) => f.flag_key },
          ]}
          rows={rows}
          rowKey={(f) => `${f.tenant_id}/${f.repo_full_name}/${f.flag_key}`}
          emptyLabel="No flags yet."
          csvFilename="feature-flags.csv"
          // Export only the rendered columns. DataTable's default
          // export walks every column, which would emit the filter
          // dimensions (Tenant / Scope / Flag) a second time — the
          // asFilter columns deliberately hold the same values.
          onExportCsv={(exportRows) =>
            downloadCsvFile(
              toCsvMatrix([
                ["Tenant", "Scope", "Flag", "Enabled", "Rollout %", "Updated"],
                ...exportRows.map((f) => [
                  f.tenant_id,
                  scopeLabel(f),
                  f.flag_key,
                  f.enabled ? "on" : "off",
                  f.rollout_pct,
                  f.updated_at?.replace("T", " ").slice(0, 19) ?? "",
                ]),
              ]),
              "feature-flags.csv",
            )
          }
        />
        {flags.error ? (
          <p style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-sm)", margin: "var(--boop-spacing-md) 0 0" }}>
            {flags.error}
          </p>
        ) : null}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="By flag"
            subtitle="Every key in use and the tenants or repos carrying it. A key the runner does not recognise is marked."
          />
        }
      >
        {rollup.length === 0 ? (
          <p style={{ color: "var(--boop-fg-soft)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
            No flags yet.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-md)" }}>
            {rollup.map(([flagKey, carriers]) => (
              <div key={flagKey} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <code style={{ ...mono, fontSize: "var(--boop-font-size-sm)" }}>{flagKey}</code>
                  {showUnknown && !known.has(flagKey) ? (
                    <span style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-2xs)" }}>⚠ unknown</span>
                  ) : null}
                  <span style={{ color: "var(--boop-fg-soft)", fontSize: "var(--boop-font-size-2xs)" }}>
                    {carriers.length} {carriers.length === 1 ? "assignment" : "assignments"}
                  </span>
                </span>
                <span style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {carriers.map((f) => (
                    <span
                      key={`${f.tenant_id}/${f.repo_full_name}`}
                      style={{
                        border: "1px solid var(--boop-border)",
                        borderRadius: "var(--boop-radius-sm)",
                        padding: "2px 8px",
                        fontSize: "var(--boop-font-size-2xs)",
                        color: f.enabled ? "var(--boop-fg)" : "var(--boop-fg-soft)",
                      }}
                    >
                      {f.tenant_id} · {scopeLabel(f)} · {f.enabled ? `on @ ${f.rollout_pct}%` : "off"}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        )}
      </Surface>
    </div>
  );
}

const labelStyle: React.CSSProperties = {
  fontSize: "var(--boop-font-size-2xs)",
  color: "var(--boop-fg-soft)",
};

export function FeatureFlagsPage() {
  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1200,
      }}
    >
      <AdminApiProvider>
        <FlagsInner />
      </AdminApiProvider>
    </div>
  );
}
