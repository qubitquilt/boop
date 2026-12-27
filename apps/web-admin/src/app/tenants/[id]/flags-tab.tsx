"use client";

import { useState } from "react";
import Link from "next/link";
import type { components } from "@boop/api-client";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  DataTable,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";
import { useAdminApi } from "../../../lib/admin-api-client";
import { useApiData } from "../../../lib/use-api-data";

type FlagsResponse = components["schemas"]["AdminFlagsResponse"];
type FeatureFlag = components["schemas"]["FeatureFlag"];

export function FlagsTab({ tenantId }: { tenantId: string }) {
  const api = useAdminApi();
  const flags = useApiData<FlagsResponse>("/api/admin/settings/flags");
  const [toggleErr, setToggleErr] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const tenantFlags = (flags.data?.flags ?? []).filter((f) => f.tenant_id === tenantId);

  const toggle = async (f: FeatureFlag) => {
    const id = `${f.repo_full_name}/${f.flag_key}`;
    setBusyKey(id);
    setToggleErr(null);
    try {
      await api.put(
        `/api/admin/settings/flags/${encodeURIComponent(f.tenant_id)}/${encodeURIComponent(f.flag_key)}`,
        {
          enabled: !f.enabled,
          rollout_pct: f.rollout_pct,
          ...(f.repo_full_name ? { repo_full_name: f.repo_full_name } : {}),
        },
      );
      flags.reload();
    } catch (err) {
      setToggleErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Feature flags"
          subtitle="Tenant-wide and repo-scoped overrides applied to this tenant's jobs."
        />
      }
      actions={
        <Link
          href="/settings/feature-flags"
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          Manage all flags
        </Link>
      }
    >
      {toggleErr ? (
        <Alert variant="destructive" role="alert" className="mb-4">
          <AlertDescription>{toggleErr}</AlertDescription>
        </Alert>
      ) : null}
      {flags.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{flags.error}</AlertDescription>
        </Alert>
      ) : !flags.data ? (
        <Skeleton className="h-36 w-full" />
      ) : (
        <DataTable<FeatureFlag>
          columns={[
            {
              key: "repo_full_name",
              header: "Scope",
              value: (f) => f.repo_full_name || "tenant-wide",
              render: (f) => (
                <code className="font-mono text-xs text-muted-foreground">
                  {f.repo_full_name || "tenant-wide"}
                </code>
              ),
            },
            {
              key: "flag_key",
              header: "Flag",
              render: (f) => (
                <code className="font-mono text-xs text-foreground">{f.flag_key}</code>
              ),
            },
            {
              key: "enabled",
              header: "Status",
              value: (f) => (f.enabled ? "on" : "off"),
              render: (f) => (
                <Badge
                  variant="outline"
                  className={
                    f.enabled
                      ? "border-tier-optional-border text-status-succeeded-fg"
                      : "text-muted-foreground"
                  }
                >
                  {f.enabled ? "Enabled" : "Disabled"}
                </Badge>
              ),
            },
            {
              key: "rollout_pct",
              header: "Rollout %",
              align: "right",
              value: (f) => f.rollout_pct,
              render: (f) => `${f.rollout_pct}%`,
            },
            {
              key: "updated_at",
              header: "Updated",
              value: (f) => f.updated_at?.replace("T", " ").slice(0, 19) ?? "—",
            },
            {
              key: "actions",
              header: "",
              render: (f) => {
                const id = `${f.repo_full_name}/${f.flag_key}`;
                return (
                  <Button
                    size="sm"
                    disabled={busyKey === id}
                    onClick={() => void toggle(f)}
                  >
                    {f.enabled ? "Disable" : "Enable"}
                  </Button>
                );
              },
            },
          ]}
          rows={tenantFlags}
          rowKey={(f) => `${f.repo_full_name}/${f.flag_key}`}
          emptyLabel="No feature flags set for this tenant."
          csvFilename={`flags-${tenantId}.csv`}
        />
      )}
    </Surface>
  );
}
