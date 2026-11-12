"use client";

import { useMemo, useState } from "react";
import type { components } from "@boop/api-client";
import { Button, Input, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the config tab. The receiver keeps ONE config
// row per tenant (the admin override is the same merge-patch
// with a distinct `admin.config.<field>.override` audit
// action), so the "platform override" badge is derived from
// the audit trail: a field whose newest relevant audit event
// is an admin override renders the badge. The PATCH goes
// through the admin path with the required override_reason.

type TenantConfig = components["schemas"]["TenantConfig"];
type TenantAuditResponse = components["schemas"]["TenantAuditResponse"];

const FIELDS = [
  "persona",
  "models",
  "default_skill_set",
  "budget",
  "runner_image",
  "runner_resources",
  "setup_manifest",
  "retention",
  "allowed_repos",
  "custom_skills",
] as const;

type FieldName = (typeof FIELDS)[number];

const PILL = "inline-flex cursor-pointer items-center gap-1 rounded-sm border bg-transparent px-2.5 py-1 text-xs text-muted-foreground";
const PILL_ACTIVE = "border-primary bg-accent text-accent-foreground";

export function ConfigTab({ tenantId }: { tenantId: string }) {
  const config = useApiData<TenantConfig>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/config`,
  );
  const audit = useApiData<TenantAuditResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/audit?limit=200`,
  );
  const [field, setField] = useState<FieldName>("persona");

  // Per-field override state: derived from the audit trail —
  // the badge renders when the field's newest write was an
  // admin override (admin.config.<field>.override) rather
  // than the tenant's own config.<field>.update.
  const overrides = useMemo(() => {
    const out = new Set<FieldName>();
    const latestOverride = new Map<string, number>();
    const latestUpdate = new Map<string, number>();
    for (const ev of audit.data?.events ?? []) {
      const at = ev.OccurredAt ? Date.parse(ev.OccurredAt) : 0;
      const m = /^(admin\.)?config\.([a-z_]+)\.(override|update)$/.exec(
        ev.Action ?? "",
      );
      if (!m) continue;
      const [, isAdmin, fieldName, kind] = m;
      if (!(FIELDS as readonly string[]).includes(fieldName)) continue;
      const target = isAdmin ? latestOverride : latestUpdate;
      if ((target.get(fieldName) ?? 0) < at) target.set(fieldName, at);
      if (kind !== "override" && kind !== "update") continue;
    }
    for (const [f, at] of latestOverride) {
      if (at >= (latestUpdate.get(f) ?? 0)) out.add(f as FieldName);
    }
    return out;
  }, [audit.data]);

  if (config.error) {
    return (
      <p className="text-sm text-destructive">Failed to load config: {config.error}</p>
    );
  }
  if (!config.data) {
    return (
      <p className="text-sm text-muted-foreground">Loading config…</p>
    );
  }
  const raw = (config.data as Record<string, unknown>)[field];
  const updatedBy = (config.data as Record<string, unknown>)["updated_by"];
  const updatedAt = (config.data as Record<string, unknown>)["updated_at"];
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Config"
          subtitle="Pick a field to view + override. ◆ marks a platform override as the field's newest write."
        />
      }
    >
      <div className="mb-4 flex flex-wrap gap-1">
        {FIELDS.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setField(f)}
            className={field === f ? `${PILL} ${PILL_ACTIVE}` : PILL}
          >
            <span>{f}</span>
            {overrides.has(f) ? (
              <span className="text-xs text-primary" title="Platform override is the newest write">
                ◆
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <p className="mb-4 mt-0 text-xs text-muted-foreground">
        Last write by <code>{String(updatedBy ?? "—")}</code> at{" "}
        {String(updatedAt ?? "—")}.
      </p>
      <FieldEditor
        key={field}
        tenantId={tenantId}
        field={field}
        value={raw}
        onSaved={config.reload}
      />
    </Surface>
  );
}

function FieldEditor({
  tenantId,
  field,
  value,
  onSaved,
}: {
  tenantId: string;
  field: FieldName;
  value: unknown;
  onSaved: () => void;
}) {
  const api = useAdminApi();
  const [text, setText] = useState(() =>
    JSON.stringify(value ?? null, null, 2),
  );
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  // Clear the confirmation from the edit handlers, not an effect keyed on
  // [text, reason]: the save itself clears the reason, and an effect would
  // immediately erase the "Saved" line it had just set.

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      setErr("The document is not valid JSON.");
      return;
    }
    if (!reason.trim()) {
      setErr("A reason is required to submit an override.");
      return;
    }
    setSaving(true);
    try {
      await api.patch(
        `/api/admin/tenants/${encodeURIComponent(tenantId)}/config/${field}`,
        {
          doc,
          override_reason: reason.trim(),
        },
      );
      setSaved(true);
      setReason("");
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save}>
      <label className="flex max-w-2xl flex-col gap-1">
        <span className="text-xs tracking-wider text-muted-foreground uppercase">
          <code className="font-mono normal-case tracking-normal">
            {field}
          </code>{" "}
          document (JSON)
        </span>
        <textarea
          value={text}
          rows={12}
          onChange={(e) => {
            setText(e.target.value);
            setSaved(false);
          }}
          spellCheck={false}
          className="min-h-[220px] resize-y rounded-sm border bg-muted px-3 py-2.5 font-mono text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
      </label>
      <label className="mt-4 flex max-w-2xl flex-col gap-1">
        <span className="text-xs tracking-wider text-muted-foreground uppercase">
          Override reason (required — audited with the change)
        </span>
        <Input
          type="text"
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setSaved(false);
          }}
        />
      </label>
      {err ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {err}
        </p>
      ) : null}
      {saved ? (
        <p className="mt-4 text-sm text-status-succeeded-fg">
          Saved — the override is audited as admin.config.{field}.override.
        </p>
      ) : null}
      <div className="mt-4 flex justify-end">
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? "Saving…" : `Override ${field}`}
        </Button>
      </div>
    </form>
  );
}
