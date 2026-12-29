"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import type { components } from "@boop/api-client";
import type { AdminTenantListResponse } from "@boop/api-client/admin";
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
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
  downloadCsvFile,
  toCsvMatrix,
} from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

type FlagsResponse = components["schemas"]["AdminFlagsResponse"];
type FeatureFlag = components["schemas"]["FeatureFlag"];

const MONO = "font-mono text-muted-foreground";

const scopeLabel = (f: FeatureFlag) =>
  f.repo_full_name === "" ? "tenant-wide" : f.repo_full_name;

function FlagsInner() {
  const api = useAdminApi();
  const flags = useApiData<FlagsResponse>("/api/admin/settings/flags");
  const tenants = useApiData<AdminTenantListResponse>("/api/admin/tenants");
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create form state.
  const [tenant, setTenant] = useState("");
  const [repo, setRepo] = useState("");
  const [key, setKey] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [rollout, setRollout] = useState("100");
  const [busy, setBusy] = useState(false);

  // Delete confirmation dialog state.
  const [pendingDelete, setPendingDelete] = useState<FeatureFlag | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Per-row rollout string drafts so an empty input reverts cleanly instead of writing 0.
  const [rolloutDrafts, setRolloutDrafts] = useState<Record<string, string>>({});

  const knownKeys = useMemo(
    () => flags.data?.known_keys ?? [],
    [flags.data?.known_keys],
  );
  const known = useMemo(() => new Set(knownKeys), [knownKeys]);
  const showUnknown = known.size > 0;

  const tenantOptions = tenants.data?.tenants ?? [];
  const flagRows = flags.data?.flags;
  const rows = flagRows ?? [];

  const flagPath = (f: FeatureFlag) =>
    `/api/admin/settings/flags/${encodeURIComponent(f.tenant_id)}/${encodeURIComponent(f.flag_key)}`;

  const rowId = (f: FeatureFlag) => `${f.tenant_id}/${f.repo_full_name}/${f.flag_key}`;
  const rolloutString = (f: FeatureFlag) =>
    rolloutDrafts[rowId(f)] ?? String(f.rollout_pct);
  const parsedRollout = (f: FeatureFlag): number => {
    const raw = rolloutDrafts[rowId(f)];
    if (raw === undefined || raw.trim() === "") return f.rollout_pct;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : f.rollout_pct;
  };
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
    const rolloutNum = rollout.trim() === "" ? Number.NaN : Number(rollout);
    if (!Number.isFinite(rolloutNum) || rolloutNum < 0 || rolloutNum > 100) {
      setErr("rollout % must be a number between 0 and 100");
      return;
    }
    setBusy(true);
    try {
      const body: { enabled: boolean; rollout_pct: number; repo_full_name?: string } = {
        enabled,
        rollout_pct: rolloutNum,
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
        rollout_pct: parsedRollout(f),
        ...(f.repo_full_name ? { repo_full_name: f.repo_full_name } : {}),
      });
    } catch (ex) {
      setErr(errorText(ex));
    } finally {
      clearDraft(f);
    }
  };

  const setRolloutPct = async (f: FeatureFlag, raw: string) => {
    if (raw.trim() === "") {
      clearDraft(f);
      return;
    }
    const pct = Number(raw);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100 || pct === f.rollout_pct) {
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

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const f = pendingDelete;
    setDeleting(true);
    setErr(null);
    setNotice(null);
    try {
      const q = f.repo_full_name ? `?repo_full_name=${encodeURIComponent(f.repo_full_name)}` : "";
      await api.del(`${flagPath(f)}${q}`);
      setNotice(`Deleted ${f.flag_key} for ${scopeLabel(f)}`);
      setPendingDelete(null);
      flags.reload();
    } catch (ex) {
      setErr(errorText(ex));
    } finally {
      setDeleting(false);
    }
  };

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
    <div className="flex flex-col gap-6">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Feature flags"
            subtitle="A flag reaches a run when enabled AND the run's bucketed user hash is below the rollout percentage. A repo-scoped row overrides the tenant-wide row for that repo. The resolved set rides the Job's BOOP_FEATURE_FLAGS_JSON env var."
          />
        }
      >
        <div className="mb-6 flex flex-wrap items-end gap-3">
          <div className="flex w-full flex-col gap-1 sm:w-40">
            <Label htmlFor="flag-tenant" className="text-xs text-muted-foreground">Tenant</Label>
            <Input
              id="flag-tenant"
              list="admin-tenants-list"
              placeholder="acme"
              value={tenant}
              onChange={(e) => setTenant(e.target.value)}
            />
            <datalist id="admin-tenants-list">
              {tenantOptions.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.display_name || t.id}
                </option>
              ))}
            </datalist>
          </div>
          <div className="flex w-full flex-col gap-1 sm:w-48">
            <Label htmlFor="flag-repo" className="text-xs text-muted-foreground">Repo (optional)</Label>
            <Input id="flag-repo" placeholder="owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} />
          </div>
          <div className="flex w-full flex-col gap-1 sm:w-48">
            <Label htmlFor="flag-key" className="text-xs text-muted-foreground">Flag key</Label>
            <Input
              id="flag-key"
              list="known-flag-keys-list"
              placeholder="code_graph"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <datalist id="known-flag-keys-list">
              {knownKeys.map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
          </div>
          <div className="flex w-full flex-col gap-1 sm:w-24">
            <Label htmlFor="flag-rollout" className="text-xs text-muted-foreground">Rollout %</Label>
            <Input
              id="flag-rollout"
              type="number"
              min={0}
              max={100}
              value={rollout}
              onChange={(e) => setRollout(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2 pb-2">
            <Checkbox id="flag-enabled" checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
            <Label htmlFor="flag-enabled">Enabled</Label>
          </div>
          <Button variant="primary" onClick={() => void createFlag()} disabled={busy}>
            {busy ? "Saving…" : "Create / update"}
          </Button>
        </div>

        {notice ? (
          <Alert role="status" className="mb-3">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
        {err ? (
          <Alert variant="destructive" role="alert" className="mb-3">
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        ) : null}

        <DataTable<FeatureFlag>
          columns={[
            {
              key: "tenant_id",
              header: "Tenant",
              value: (f) => f.tenant_id,
              render: (f) => (
                <Link
                  href={`/tenants/${encodeURIComponent(f.tenant_id)}`}
                  className="font-mono text-link underline-offset-4 hover:underline"
                >
                  {f.tenant_id}
                </Link>
              ),
            },
            {
              key: "repo_full_name",
              header: "Scope",
              value: (f) => scopeLabel(f),
              render: (f) => <code className={MONO}>{scopeLabel(f)}</code>,
            },
            {
              key: "flag_key",
              header: "Flag",
              render: (f) => (
                <span className="inline-flex items-center gap-1.5">
                  <code className={MONO}>{f.flag_key}</code>
                  {showUnknown && !known.has(f.flag_key) ? (
                    <span
                      title="The runner does not recognise this key; it gates nothing."
                      className="text-xs text-destructive"
                    >
                      unknown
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
                  value={rolloutString(f)}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setRolloutDrafts((d) => ({ ...d, [rowId(f)]: nextVal }));
                  }}
                  onBlur={(e) => void setRolloutPct(f, e.target.value)}
                  className="w-[70px]"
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
                <span className="inline-flex gap-1.5">
                  <Button size="sm" onClick={() => void toggle(f)}>
                    {f.enabled ? "Disable" : "Enable"}
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => setPendingDelete(f)}>
                    Delete
                  </Button>
                </span>
              ),
            },
            { key: "tenant_filter", header: "Tenant", asFilter: true, value: (f) => f.tenant_id },
            { key: "scope_filter", header: "Scope", asFilter: true, value: (f) => scopeLabel(f) },
            { key: "flag_filter", header: "Flag", asFilter: true, value: (f) => f.flag_key },
          ]}
          rows={rows}
          rowKey={(f) => `${f.tenant_id}/${f.repo_full_name}/${f.flag_key}`}
          emptyLabel="No flags yet."
          csvFilename="feature-flags.csv"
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
          <Alert variant="destructive" role="alert" className="mt-4">
            <AlertDescription>{flags.error}</AlertDescription>
          </Alert>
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
          <p className="m-0 text-sm text-muted-foreground">No flags yet.</p>
        ) : (
          <div className="flex flex-col gap-4">
            {rollup.map(([flagKey, carriers]) => (
              <div key={flagKey} className="flex flex-col gap-1">
                <span className="inline-flex items-center gap-2">
                  <code className={`${MONO} text-sm`}>{flagKey}</code>
                  {showUnknown && !known.has(flagKey) ? (
                    <span className="text-xs text-destructive">unknown</span>
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    {carriers.length} {carriers.length === 1 ? "assignment" : "assignments"}
                  </span>
                </span>
                <span className="flex flex-wrap gap-1.5">
                  {carriers.map((f) => (
                    <Link
                      key={`${f.tenant_id}/${f.repo_full_name}`}
                      href={`/tenants/${encodeURIComponent(f.tenant_id)}`}
                      className={`rounded-sm border px-2 py-0.5 text-xs no-underline hover:bg-muted ${f.enabled ? "text-foreground" : "text-muted-foreground"}`}
                    >
                      {f.tenant_id} · {scopeLabel(f)} · {f.enabled ? `on @ ${f.rollout_pct}%` : "off"}
                    </Link>
                  ))}
                </span>
              </div>
            ))}
          </div>
        )}
      </Surface>

      <Dialog open={pendingDelete !== null} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete feature flag override</DialogTitle>
            <DialogDescription>
              {pendingDelete?.repo_full_name
                ? `Delete the ${pendingDelete.flag_key} override for ${pendingDelete.repo_full_name}? The tenant-wide row for this key applies again to that repo.`
                : pendingDelete
                  ? `Delete the tenant-wide ${pendingDelete.flag_key} row for ${pendingDelete.tenant_id}? Repo overrides for this key remain and keep it on for their repos.`
                  : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" disabled={deleting} onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "Deleting…" : "Delete flag"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function FeatureFlagsPage() {
  return (
    <div className="mx-auto w-full max-w-[1200px] p-[var(--boop-gutter)]">
      <AdminApiProvider>
        <FlagsInner />
      </AdminApiProvider>
    </div>
  );
}
