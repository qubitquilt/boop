"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  Alert,
  AlertDescription,
  PageHeader,
  Tabs,
  TenantStatusBadge,
} from "@boop/ui";
import type { TenantSummary } from "@boop/api-client/admin-tenant";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { OverviewTab } from "./overview-tab";
import { ConfigTab } from "./config-tab";
import { FlagsTab } from "./flags-tab";
import { SecretsTab } from "./secrets-tab";
import { ReposTab } from "./repos-tab";
import { MembersTab } from "./members-tab";
import { BillingTab } from "./billing-tab";
import { RunsTab } from "./runs-tab";
import { ReportsTab } from "./reports-tab";
import { AuditTab } from "./audit-tab";
import { DangerZone } from "./danger-zone";

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "config", label: "Config" },
  { key: "flags", label: "Feature flags" },
  { key: "secrets", label: "Secrets" },
  { key: "repos", label: "Repos" },
  { key: "members", label: "Members" },
  { key: "billing", label: "Billing" },
  { key: "runs", label: "Runs" },
  { key: "reports", label: "Reports" },
  { key: "audit", label: "Audit" },
  { key: "danger", label: "Danger zone" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

function resolveTab(raw?: string): TabKey {
  if (raw && TABS.some((t) => t.key === raw)) {
    return raw as TabKey;
  }
  return "overview";
}

export function TenantDetail({
  tenantId,
  summary,
  error,
  initialTab,
}: {
  tenantId: string;
  summary: TenantSummary | null;
  error: string | null;
  initialTab?: string;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<TabKey>(() => resolveTab(initialTab));
  const [pausedState, setPausedState] = useState<boolean>(summary?.paused ?? false);

  const selectTab = (nextKey: string) => {
    const resolved = resolveTab(nextKey);
    setTab(resolved);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (resolved === "overview") {
        url.searchParams.delete("tab");
      } else {
        url.searchParams.set("tab", resolved);
      }
      window.history.replaceState(null, "", url.toString());
    }
  };

  const subtitle = summary
    ? `Plan: ${summary.plan} · ${summary.repo_count} repos · priority ${summary.plan_limits?.priority_class ?? "—"} · ${summary.plan_limits?.storage_quota_gb ?? "—"} GB`
    : undefined;

  return (
    <AdminApiProvider>
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 p-[var(--boop-gutter)]">
        <PageHeader
          backHref="/tenants"
          backLabel="Tenants"
          title={summary?.display_name || tenantId}
          subtitle={subtitle}
          badge={
            <TenantStatusBadge
              status={summary ? (pausedState ? "paused" : "active") : "unknown"}
            />
          }
        />
        {error ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>Failed to load tenant summary: {error}</AlertDescription>
          </Alert>
        ) : null}
        <Tabs
          tabs={TABS.map((t) => ({ key: t.key, label: t.label }))}
          activeKey={tab}
          onChange={selectTab}
        />
        <div
          id={`boop-tabpanel-${tab}`}
          role="tabpanel"
          aria-labelledby={`boop-tab-${tab}`}
        >
          {renderTab(tab, tenantId, summary, pausedState, (next) => {
            setPausedState(next);
            router.refresh();
          })}
        </div>
      </div>
    </AdminApiProvider>
  );
}

function renderTab(
  tab: TabKey,
  tenantId: string,
  summary: TenantSummary | null,
  pausedState: boolean,
  onPausedChange: (paused: boolean) => void,
): ReactNode {
  switch (tab) {
    case "overview":
      return <OverviewTab tenantId={tenantId} />;
    case "config":
      return <ConfigTab tenantId={tenantId} />;
    case "flags":
      return <FlagsTab tenantId={tenantId} />;
    case "secrets":
      return <SecretsTab />;
    case "repos":
      return <ReposTab tenantId={tenantId} />;
    case "members":
      return <MembersTab tenantId={tenantId} />;
    case "billing":
      return <BillingTab tenantId={tenantId} summary={summary} />;
    case "runs":
      return <RunsTab tenantId={tenantId} />;
    case "reports":
      return <ReportsTab tenantId={tenantId} />;
    case "audit":
      return <AuditTab tenantId={tenantId} />;
    case "danger":
      return (
        <DangerZone
          tenantId={tenantId}
          displayName={summary?.display_name || tenantId}
          paused={pausedState}
          onPausedChange={onPausedChange}
        />
      );
  }
}
