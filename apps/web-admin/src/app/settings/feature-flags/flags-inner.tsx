"use client";

import { useState } from "react";
import type { components } from "@boop/api-client";
import { Button, DataTable, Input, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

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
      await api.put(
        `/api/admin/settings/flags/${encodeURIComponent(flag.tenant_id)}/${encodeURIComponent(flag.flag_key)}`,
        {
          enabled: !flag.enabled,
          rollout_pct: flag.rollout_pct,
        },
      );
      flags.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  const setRollout = async (flag: FeatureFlag, pct: number) => {
    setErr(null);
    try {
      await api.put(
        `/api/admin/settings/flags/${encodeURIComponent(flag.tenant_id)}/${encodeURIComponent(flag.flag_key)}`,
        {
          enabled: flag.enabled,
          rollout_pct: pct,
        },
      );
      flags.reload();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Feature flags"
            subtitle="A flag reaches a run when enabled AND the run's bucketed user hash is below the rollout percentage. The resolved set rides the Job's BOOP_FEATURE_FLAGS_JSON env var."
          />
        }
      >
        <DataTable<FeatureFlag>
          columns={[
            {
              key: "tenant_id",
              header: "Tenant",
              render: (f) => (
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {f.tenant_id}
                </code>
              ),
            },
            {
              key: "flag_key",
              header: "Flag",
              render: (f) => (
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {f.flag_key}
                </code>
              ),
            },
            {
              key: "enabled",
              header: "Enabled",
              value: (f) => (f.enabled ? "on" : "off"),
            },
            {
              key: "rollout_pct",
              header: "Rollout %",
              align: "right",
              render: (f) => (
                <Input
                  type="number"
                  min={0}
                  max={100}
                  defaultValue={f.rollout_pct}
                  onBlur={(e) => {
                    const pct = Number(e.target.value);
                    if (pct !== f.rollout_pct && pct >= 0 && pct <= 100)
                      setRollout(f, pct);
                  }}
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
                <Button size="sm" onClick={() => toggle(f)}>
                  {f.enabled ? "Disable" : "Enable"}
                </Button>
              ),
            },
          ]}
          rows={flags.data?.flags ?? []}
          rowKey={(f) => `${f.tenant_id}/${f.flag_key}`}
          emptyLabel="No flags yet."
          csvFilename="feature-flags.csv"
        />
        {flags.error ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-md) 0 0",
            }}
          >
            {flags.error}
          </p>
        ) : null}
        {err ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-sm) 0 0",
            }}
          >
            ⚠ {err}
          </p>
        ) : null}
      </Surface>
    </div>
  );
}

export function FeatureFlagsPage() {
  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 1200,
        margin: "0 auto",
      }}
    >
      <AdminApiProvider>
        <FlagsInner />
      </AdminApiProvider>
    </div>
  );
}
