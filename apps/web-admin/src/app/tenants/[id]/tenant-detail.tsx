"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { RunStatusBadge, Tabs } from "@boop/ui";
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
  { key: "overview", label: "Overview" },
  { key: "config", label: "Config" },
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
      <div
        style={{
          padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
          maxWidth: 1200,
          margin: "0 auto",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--boop-spacing-md)",
            marginBottom: "var(--boop-spacing-lg)",
          }}
        >
          <Link
            href="/tenants"
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-xs)",
              textDecoration: "none",
            }}
          >
            ← Tenants
          </Link>
          <span style={{ color: "var(--boop-fg-faint)" }}>·</span>
          <h1
            style={{
              margin: 0,
              color: "var(--boop-fg-strong)",
              fontSize: "var(--boop-font-size-2xl)",
              fontWeight: 570,
              letterSpacing: "-0.025em",
            }}
          >
            {summary?.display_name || tenantId}
          </h1>
          {summary?.paused ? (
            <RunStatusBadge status="canceled" />
          ) : (
            <RunStatusBadge status="succeeded" />
          )}
        </div>
        {error ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            Failed to load: {error}
          </p>
        ) : null}
        {summary ? (
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-xs)",
              marginTop: 0,
              marginBottom: "var(--boop-spacing-lg)",
            }}
          >
            plan <strong style={{ color: "var(--boop-fg-soft)", fontWeight: 500 }}>{summary.plan}</strong> ·{" "}
            {summary.repo_count} repos · priority{" "}
            <strong style={{ color: "var(--boop-fg-soft)", fontWeight: 500 }}>
              {summary.plan_limits?.priority_class}
            </strong>{" "}
            · {summary.plan_limits?.daily_review_limit} reviews/day ·{" "}
            {summary.plan_limits?.storage_quota_gb} GB
          </p>
        ) : null}
        <Tabs
          tabs={TABS.map((t) => ({ key: t.key, label: t.label }))}
          activeKey={tab}
          onChange={(k) => setTab(k as TabKey)}
        />
        <div style={{ paddingTop: "var(--boop-spacing-lg)" }}>
          {renderTab(tab, tenantId, summary)}
        </div>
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
      return (
        <DangerZone
          tenantId={tenantId}
          displayName={summary?.display_name || tenantId}
          paused={summary?.paused ?? false}
        />
      );
  }
}
