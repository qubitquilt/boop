"use client";

import { useEffect, useState, use } from "react";
import { Button, Input, PageContainer, SpendingBar, Surface, SurfaceHeaderTitle, budgetUsage } from "@boop/ui";
import {
  budgetSchema,
  ON_CAP_BEHAVIORS,
  type BudgetDoc,
} from "@/lib/config-schemas";
import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";
import type { TenantKpi } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-40 / D1: the budget screen. Monthly USD cap,
 * alert-threshold percentage, and the on-cap behavior enum,
 * through a zod-mirrored form → PATCH budget.
 */

const selectStyle: React.CSSProperties = {
  background: "var(--boop-surface-3)",
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-sm)",
  color: "var(--boop-fg)",
  padding: "6px 10px",
  fontSize: "var(--boop-font-size-sm)",
  fontFamily: "inherit",
};

const labelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: "var(--boop-font-size-sm)",
  color: "var(--boop-fg-soft)",
};

export default function BudgetSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [cap, setCap] = useState<string>("");
  const [alertPct, setAlertPct] = useState<string>("");
  const [behavior, setBehavior] = useState<(typeof ON_CAP_BEHAVIORS)[number]>("pause");
  const [kpi, setKpi] = useState<TenantKpi | null>(null);
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [config, kpis] = await Promise.all([
          tenantApi().tenantConfig(slug),
          tenantApi().tenantKPIs(slug),
        ]);
        if (!alive) return;
        setKpi(kpis);
        const doc = config.budget;
        if (doc && typeof doc === "object" && !Array.isArray(doc)) {
          const b = doc as Record<string, unknown>;
          if (typeof b["monthly_usd_cap"] === "number")
            setCap(String(b["monthly_usd_cap"]));
          if (typeof b["alert_threshold_pct"] === "number")
            setAlertPct(String(b["alert_threshold_pct"]));
          if (
            typeof b["on_cap_behavior"] === "string" &&
            ON_CAP_BEHAVIORS.includes(
              b["on_cap_behavior"] as (typeof ON_CAP_BEHAVIORS)[number],
            )
          ) {
            setBehavior(
              b["on_cap_behavior"] as (typeof ON_CAP_BEHAVIORS)[number],
            );
          }
        }
      } catch (e) {
        if (alive)
          setLoadError(
            e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
          );
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  const spent = kpi?.cost_this_month ?? 0;
  const budget = kpi?.monthly_budget_usd ?? 0;
  const alertThreshold = alertPct === "" ? 80 : Number(alertPct);
  const previewCap = cap === "" ? budget : Number(cap);
  const savedUsage = budgetUsage(spent, budget, alertThreshold);
  const previewUsage = budgetUsage(spent, previewCap, alertThreshold);

  async function save() {
    setStatus(null);
    const doc: BudgetDoc = {
      ...(cap !== "" ? { monthly_usd_cap: Number(cap) } : {}),
      ...(alertPct !== "" ? { alert_threshold_pct: Number(alertPct) } : {}),
      on_cap_behavior: behavior,
    };
    const parsed = budgetSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus({
        kind: "err",
        text: parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "budget", parsed.data);
      setStatus({
        kind: "ok",
        text: "Saved — the cap gates the next submitJob (pause behavior rate-limits over-cap Jobs).",
      });
    } catch (e) {
      setStatus({
        kind: "err",
        text: e instanceof BoopApiError
          ? e.param
            ? `${e.param.field}: ${e.param.message}`
            : `save failed (${e.status})`
          : String(e),
      });
    }
  }

  return (
    <PageContainer gap="gap-6" maxWidth={640}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Usage this month"
            subtitle={budget > 0 ? `Budget ${fmtUSD(budget)}` : "No budget set"}
          />
        }
      >
        <SpendingBar
          value={previewUsage.ratio ?? 0}
          color={
            previewUsage.state === "over"
              ? "var(--boop-blocking)"
              : previewUsage.state === "warning"
                ? "var(--boop-followup)"
                : "var(--boop-optional)"
          }
        />
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            margin: "var(--boop-spacing-sm) 0 0",
          }}
        >
          {fmtUSD(spent)} spent
          {savedUsage.displayPct != null
            ? ` · ${savedUsage.displayPct}% of the configured budget`
            : ""}
        </p>
      </Surface>

      {loadError ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {loadError}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Budget"
            subtitle="Monthly cap + alert + on-cap behavior"
          />
        }
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--boop-spacing-md)",
          }}
        >
          <label style={labelStyle}>
            Monthly USD cap
            <Input
              type="number"
              min={0}
              step="1"
              value={cap}
              placeholder="e.g. 50"
              onChange={(e) => setCap(e.target.value)}
            />
          </label>
          <label style={labelStyle}>
            Alert threshold (%)
            <Input
              type="number"
              min={0}
              max={100}
              step="1"
              value={alertPct}
              placeholder="e.g. 80"
              onChange={(e) => setAlertPct(e.target.value)}
            />
          </label>
          <label style={labelStyle}>
            On-cap behavior
            <select
              value={behavior}
              onChange={(e) =>
                setBehavior(e.target.value as (typeof ON_CAP_BEHAVIORS)[number])
              }
              style={selectStyle}
            >
              {ON_CAP_BEHAVIORS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
            <span
              style={{
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-2xs)",
              }}
            >
              pause = over-cap Jobs are rate-limited · continue = keep
              reviewing · continue_bill_overage = keep going past the cap
            </span>
          </label>
        </div>
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-md)",
            alignItems: "center",
            marginTop: "var(--boop-spacing-md)",
          }}
        >
          <Button variant="primary" onClick={() => void save()}>
            Save budget
          </Button>
          {status ? (
            <span
              style={{
                color:
                  status.kind === "ok"
                    ? "var(--boop-accent-good)"
                    : "var(--boop-blocking)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              {status.text}
            </span>
          ) : null}
        </div>
      </Surface>
    </PageContainer>
  );
}
