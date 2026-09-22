"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import type { TenantSummary } from "@boop/api-client/admin-tenant";
import { AdminApiProvider } from "../../../lib/admin-api-client";
import { OverviewTab } from "./overview-tab";
import { ConfigTab } from "./config-tab";
import { SecretsTab } from "./secrets-tab";
import { ReposTab } from "./repos-tab";
import { MembersTab } from "./members-tab";
import { BillingTab } from "./billing-tab";
import { RunsTab } from "./runs-tab";
import { ReportsTab } from "./reports-tab";
import { AuditTab } from "./audit-tab";
import { DangerZone } from "./danger-zone";

// BOOP-286: the tab shell. Local state drives the active
// tab (no URL round trip per click); each tab fetches its
// own data through the provider on first render.

const TABS = [
  ["overview", "Overview"],
  ["config", "Config"],
  ["secrets", "Secrets"],
  ["repos", "Repos"],
  ["members", "Members"],
  ["billing", "Billing"],
  ["runs", "Runs"],
  ["reports", "Reports"],
  ["audit", "Audit"],
  ["danger", "Danger zone"],
] as const;

type TabKey = (typeof TABS)[number][0];

const navButton = (active: boolean): React.CSSProperties => ({
  padding: "6px 12px",
  background: "none",
  border: "none",
  borderBottom: active ? "2px solid var(--boop-color-fg)" : "2px solid transparent",
  cursor: "pointer",
  fontWeight: active ? 600 : 400,
  color: active ? "var(--boop-color-fg)" : "var(--boop-color-muted)",
});

export function TenantDetail({
  tenantId,
  summary,
  error,
}: {
  tenantId: string;
  summary: TenantSummary | null;
  error: string | null;
}) {
  const [tab, setTab] = useState<TabKey>("overview");
  return (
    <AdminApiProvider>
      <div style={{ padding: "1rem" }}>
        <p style={{ marginBottom: 0 }}>
          <Link href="/tenants">← Tenants</Link>
        </p>
        <h1 style={{ margin: "0.4rem 0" }}>
          {summary?.display_name || tenantId}{" "}
          {summary?.paused ? (
            <span style={{
              background: "var(--boop-status-warn-bg)",
              color: "var(--boop-status-warn-fg)",
              fontSize: "0.75rem",
              padding: "2px 8px",
              borderRadius: 4,
              verticalAlign: "middle",
            }}>PAUSED</span>
          ) : null}
        </h1>
        {error ? <p style={{ color: "var(--boop-accent-bad)" }}>Failed to load: {error}</p> : null}
        {summary ? (
          <p style={{ color: "var(--boop-color-muted)", marginTop: 0 }}>
            plan {summary.plan} · {summary.repo_count} repos · priority{" "}
            {summary.plan_limits?.priority_class} · {summary.plan_limits?.daily_review_limit}{" "}
            reviews/day · {summary.plan_limits?.storage_quota_gb} GB
          </p>
        ) : null}
        <nav style={{ display: "flex", gap: 4, borderBottom: "1px solid var(--boop-color-border)", marginBottom: "1rem", flexWrap: "wrap" }}>
          {TABS.map(([key, label]) => (
            <button key={key} type="button" style={navButton(tab === key)} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </nav>
        {renderTab(tab, tenantId, summary)}
      </div>
    </AdminApiProvider>
  );
}

function renderTab(tab: TabKey, tenantId: string, summary: TenantSummary | null): ReactNode {
  switch (tab) {
    case "overview":
      return <OverviewTab tenantId={tenantId} />;
    case "config":
      return <ConfigTab tenantId={tenantId} />;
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
      return <DangerZone tenantId={tenantId} displayName={summary?.display_name || tenantId} paused={summary?.paused ?? false} />;
  }
}
