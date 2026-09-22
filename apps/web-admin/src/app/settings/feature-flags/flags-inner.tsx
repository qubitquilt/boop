"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData, errorText, mutedText } from "../../../lib/use-api-data";

type FlagsResponse = components["schemas"]["AdminFlagsResponse"];
type FeatureFlag = components["schemas"]["FeatureFlag"];

// BOOP-287e: the feature-flags page. The toggle PUTs the
// row; the tenant's NEXT Job resolves the new state (the
// exit criterion: toggle → env stamp → runner behavior).

function FlagsInner() {
  const api = useAdminApi();
  const flags = useApiData<FlagsResponse>("/api/admin/settings/flags");
  const [err, setErr] = useState<string | null>(null);

  const toggle = async (flag: FeatureFlag) => {
    setErr(null);
    try {
      await api.put(`/api/admin/settings/flags/${encodeURIComponent(flag.tenant_id)}/${encodeURIComponent(flag.flag_key)}`, {
        enabled: !flag.enabled,
        rollout_pct: flag.rollout_pct,
      });
      flags.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  const setRollout = async (flag: FeatureFlag, pct: number) => {
    setErr(null);
    try {
      await api.put(`/api/admin/settings/flags/${encodeURIComponent(flag.tenant_id)}/${encodeURIComponent(flag.flag_key)}`, {
        enabled: flag.enabled,
        rollout_pct: pct,
      });
      flags.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  return (
    <div>
      <p style={mutedText}>
        A flag reaches a run when it is enabled AND the run&apos;s bucketed user hash is below the rollout
        percentage. The resolved set rides the Job&apos;s BOOP_FEATURE_FLAGS_JSON env var — toggles apply on the
        next submitted review, no restart.
      </p>
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "var(--boop-font-size)" }}>
        <thead>
          <tr>
            {["Tenant", "Flag", "Enabled", "Rollout %", "Updated", ""].map((h) => (
              <th key={h} style={{ textAlign: "left", padding: "4px 10px", borderBottom: "2px solid var(--boop-color-border)" }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(flags.data?.flags ?? []).map((f) => (
            <tr key={`${f.tenant_id}/${f.flag_key}`}>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}><code>{f.tenant_id}</code></td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}><code>{f.flag_key}</code></td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{f.enabled ? "on" : "off"}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>
                <input
                  type="number"
                  min={0}
                  max={100}
                  defaultValue={f.rollout_pct}
                  onBlur={(e) => {
                    const pct = Number(e.target.value);
                    if (pct !== f.rollout_pct && pct >= 0 && pct <= 100) setRollout(f, pct);
                  }}
                  style={{ width: 70 }}
                />
              </td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>{f.updated_at?.replace("T", " ").slice(0, 19)}</td>
              <td style={{ padding: "4px 10px", borderBottom: "1px solid var(--boop-color-border)" }}>
                <button type="button" onClick={() => toggle(f)}>{f.enabled ? "Disable" : "Enable"}</button>
              </td>
            </tr>
          ))}
          {(flags.data?.flags ?? []).length === 0 ? (
            <tr><td colSpan={6} style={{ padding: 10, color: "var(--boop-color-muted)" }}>No flags yet.</td></tr>
          ) : null}
        </tbody>
      </table>
      {flags.error ? <p style={errorText}>{flags.error}</p> : null}
      {err ? <p style={errorText}>⚠ {err}</p> : null}
    </div>
  );
}

export function FeatureFlagsPage() {
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Feature flags</h1>
      <AdminApiProvider>
        <FlagsInner />
      </AdminApiProvider>
    </div>
  );
}
