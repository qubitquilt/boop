"use client";

import { useEffect, useMemo, useState } from "react";
import type { components } from "@boop/api-client";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData, errorText, mutedText } from "../../../lib/use-api-data";

// BOOP-286b: the config tab. The receiver keeps ONE config
// row per tenant (the admin override is the same merge-patch
// with a distinct `admin.config.<field>.override` audit
// action), so the "platform override" badge is derived from
// the audit trail: a field whose newest relevant audit event
// is an admin override renders the badge. The PATCH goes
// through the admin path with the required override_reason.
// When BOOP-282/283 land their per-field forms, they lift
// into packages/ui and this tab adopts them (D4).

type TenantConfig = components["schemas"]["TenantConfig"];
type TenantAuditResponse = components["schemas"]["TenantAuditResponse"];
type LegacyAuditEvent = components["schemas"]["LegacyAuditEvent"];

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

export function ConfigTab({ tenantId }: { tenantId: string }) {
  const config = useApiData<TenantConfig>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/config`);
  const audit = useApiData<TenantAuditResponse>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/audit?limit=200`);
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
      const m = /^(admin\.)?config\.([a-z_]+)\.(override|update)$/.exec(ev.Action ?? "");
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
    return <p style={errorText}>Failed to load config: {config.error}</p>;
  }
  if (!config.data) {
    return <p style={mutedText}>Loading config…</p>;
  }
  const raw = (config.data as Record<string, unknown>)[field];
  const updatedBy = (config.data as Record<string, unknown>)["updated_by"];
  const updatedAt = (config.data as Record<string, unknown>)["updated_at"];
  return (
    <div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: "1rem" }}>
        {FIELDS.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setField(f)}
            style={{
              padding: "4px 10px",
              cursor: "pointer",
              background: field === f ? "var(--boop-color-fg)" : "transparent",
              color: field === f ? "var(--boop-color-bg)" : "inherit",
              border: "1px solid var(--boop-color-border)",
              borderRadius: 4,
            }}
          >
            {f}
            {overrides.has(f) ? " ◆" : ""}
          </button>
        ))}
      </div>
      <p style={mutedText}>
        Last write by <code>{String(updatedBy ?? "—")}</code> at {String(updatedAt ?? "—")}. ◆ = a platform
        override is the field&#39;s newest write.
      </p>
      <FieldEditor
        key={field}
        tenantId={tenantId}
        field={field}
        value={raw}
        onSaved={config.reload}
      />
    </div>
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
  const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setSaved(false);
  }, [text, reason]);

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
      await api.patch(`/api/admin/tenants/${encodeURIComponent(tenantId)}/config/${field}`, {
        doc,
        override_reason: reason.trim(),
      });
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
      <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 640 }}>
        <span>
          <code>{field}</code> document (JSON)
        </span>
        <textarea value={text} rows={12} onChange={(e) => setText(e.target.value)} spellCheck={false}
          style={{ fontFamily: "ui-monospace, monospace", fontSize: "0.85rem" }} />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 640, marginTop: 8 }}>
        <span>Override reason (required — audited with the change)</span>
        <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {err ? <p style={errorText}>⚠ {err}</p> : null}
      {saved ? <p style={{ color: "var(--boop-accent-good)" }}>Saved — the override is audited as admin.config.{field}.override.</p> : null}
      <button type="submit" disabled={saving} style={{ marginTop: 8 }}>
        {saving ? "Saving…" : `Override ${field}`}
      </button>
    </form>
  );
}
