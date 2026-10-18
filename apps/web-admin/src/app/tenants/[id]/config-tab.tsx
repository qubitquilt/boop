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

const pillBase: React.CSSProperties = {
  padding: "4px 10px",
  borderRadius: "var(--boop-radius-sm)",
  // Longhand border properties: pillActive overrides borderColor, and
  // mixing the `border` shorthand with `borderColor` on rerender makes
  // React warn (and can leave a stale color).
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--boop-border)",
  background: "transparent",
  color: "var(--boop-fg-soft)",
  fontSize: "var(--boop-font-size-2xs)",
  cursor: "pointer",
  fontFamily: "inherit",
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
};

const pillActive: React.CSSProperties = {
  ...pillBase,
  background: "var(--boop-accent-soft)",
  color: "var(--boop-accent-on-soft)",
  borderColor: "var(--boop-accent)",
};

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
      <p
        style={{
          color: "var(--boop-blocking)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        Failed to load config: {config.error}
      </p>
    );
  }
  if (!config.data) {
    return (
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        Loading config…
      </p>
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
      <div
        style={{
          display: "flex",
          gap: 4,
          flexWrap: "wrap",
          marginBottom: "var(--boop-spacing-md)",
        }}
      >
        {FIELDS.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setField(f)}
            style={field === f ? pillActive : pillBase}
          >
            <span>{f}</span>
            {overrides.has(f) ? (
              <span
                style={{
                  color: "var(--boop-accent)",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
                title="Platform override is the newest write"
              >
                ◆
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <p
        style={{
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-2xs)",
          margin: "0 0 var(--boop-spacing-md)",
        }}
      >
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
      <label
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 4,
          maxWidth: 640,
        }}
      >
        <span
          style={{
            fontSize: "var(--boop-font-size-2xs)",
            color: "var(--boop-fg-muted)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
          }}
        >
          <code
            style={{
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
              textTransform: "none",
              letterSpacing: 0,
            }}
          >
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
          style={{
            background: "var(--boop-surface-3)",
            border: "1px solid var(--boop-border)",
            borderRadius: "var(--boop-radius-sm)",
            color: "var(--boop-fg)",
            padding: "10px 12px",
            fontSize: "var(--boop-font-size-sm)",
            fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
            resize: "vertical",
            minHeight: 220,
          }}
        />
      </label>
      <label
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 4,
          maxWidth: 640,
          marginTop: "var(--boop-spacing-md)",
        }}
      >
        <span
          style={{
            fontSize: "var(--boop-font-size-2xs)",
            color: "var(--boop-fg-muted)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
          }}
        >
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
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: "var(--boop-spacing-md) 0 0",
          }}
        >
          ⚠ {err}
        </p>
      ) : null}
      {saved ? (
        <p
          style={{
            color: "var(--boop-accent-good)",
            fontSize: "var(--boop-font-size-sm)",
            margin: "var(--boop-spacing-md) 0 0",
          }}
        >
          Saved — the override is audited as admin.config.{field}.override.
        </p>
      ) : null}
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginTop: "var(--boop-spacing-md)",
        }}
      >
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? "Saving…" : `Override ${field}`}
        </Button>
      </div>
    </form>
  );
}
