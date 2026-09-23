"use client";

import { useEffect, useState, use } from "react";
import { budgetSchema, ON_CAP_BEHAVIORS, type BudgetDoc } from "@/lib/config-schemas";
import { BoopApiError, fmtUSD, tenantApi } from "@/lib/client-api";
import type { TenantKpi } from "@boop/api-client/tenant";

/**
 * BOOP-283a / D1: the budget screen. Monthly USD cap,
 * alert-threshold percentage, and the on-cap behavior enum,
 * through a zod-mirrored form → PATCH budget. The usage
 * progress bar reads getTenantKPIs (cost_this_month vs the
 * budget) — no separate billing endpoint exists and none
 * is needed.
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 560 };
const label: React.CSSProperties = { display: "flex", flexDirection: "column", gap: "0.25rem", fontSize: "0.85rem" };
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const button: React.CSSProperties = {
  padding: "0.4rem 0.9rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-fg)",
  color: "var(--boop-color-bg, #fff)",
  cursor: "pointer",
};
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.85rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.85rem" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.8rem" };

export default function BudgetSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [cap, setCap] = useState<string>("");
  const [alertPct, setAlertPct] = useState<string>("");
  const [behavior, setBehavior] = useState<(typeof ON_CAP_BEHAVIORS)[number]>("pause");
  const [kpi, setKpi] = useState<TenantKpi | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [config, kpis] = await Promise.all([tenantApi().tenantConfig(slug), tenantApi().tenantKPIs(slug)]);
        if (!alive) return;
        setKpi(kpis);
        const doc = config.budget;
        if (doc && typeof doc === "object" && !Array.isArray(doc)) {
          const b = doc as Record<string, unknown>;
          if (typeof b["monthly_usd_cap"] === "number") setCap(String(b["monthly_usd_cap"]));
          if (typeof b["alert_threshold_pct"] === "number") setAlertPct(String(b["alert_threshold_pct"]));
          if (typeof b["on_cap_behavior"] === "string" && ON_CAP_BEHAVIORS.includes(b["on_cap_behavior"] as never)) {
            setBehavior(b["on_cap_behavior"] as (typeof ON_CAP_BEHAVIORS)[number]);
          }
        }
      } catch (e) {
        if (alive) setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [slug]);

  const spent = kpi?.cost_this_month ?? 0;
  const budget = kpi?.monthly_budget_usd ?? 0;
  const ratio = budget > 0 ? Math.min(spent / budget, 1) : 0;
  const overRatio = budget > 0 ? Math.max(ratio, spent / Number(cap || budget) || ratio) : 0;

  async function save() {
    setStatus(null);
    const doc: BudgetDoc = {
      ...(cap !== "" ? { monthly_usd_cap: Number(cap) } : {}),
      ...(alertPct !== "" ? { alert_threshold_pct: Number(alertPct) } : {}),
      on_cap_behavior: behavior,
    };
    const parsed = budgetSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus({ kind: "err", text: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return;
    }
    try {
      await tenantApi().patchTenantConfigField(slug, "budget", parsed.data);
      setStatus({ kind: "ok", text: "Saved — the cap gates the next submitJob (pause behavior rate-limits over-cap Jobs)." });
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `save failed (${e.status})`) : String(e) });
    }
  }

  return (
    <div style={page}>
      <h3 style={{ margin: 0 }}>Budget</h3>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <div>
        <div style={{ ...label, gap: "0.35rem" }}>
          <span>Usage this month{budget > 0 ? ` (budget ${fmtUSD(budget)})` : ""}</span>
          <div style={{ height: 10, background: "var(--boop-status-neutral-bg, #eee)", borderRadius: 5, overflow: "hidden" }}>
            <div
              style={{
                width: `${Math.round(overRatio * 100)}%`,
                height: "100%",
                background: overRatio >= 1 ? "var(--boop-accent-bad)" : overRatio >= 0.8 ? "var(--boop-accent-warn)" : "var(--boop-accent-good)",
              }}
            />
          </div>
          <span style={muted}>
            {fmtUSD(spent)} spent
            {budget > 0 ? ` · ${Math.round(ratio * 100)}% of the configured budget` : ""}
          </span>
        </div>
      </div>

      <label style={label}>
        Monthly USD cap
        <input style={input} type="number" min={0} step="1" value={cap} placeholder="e.g. 50" onChange={(e) => setCap(e.target.value)} />
      </label>
      <label style={label}>
        Alert threshold (%)
        <input style={input} type="number" min={0} max={100} step="1" value={alertPct} placeholder="e.g. 80" onChange={(e) => setAlertPct(e.target.value)} />
      </label>
      <label style={label}>
        On-cap behavior
        <select style={input} value={behavior} onChange={(e) => setBehavior(e.target.value as (typeof ON_CAP_BEHAVIORS)[number])}>
          {ON_CAP_BEHAVIORS.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
        <span style={muted}>pause = over-cap Jobs are rate-limited · continue = keep reviewing · continue_bill_overage = keep going past the cap</span>
      </label>

      <div style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
        <button style={button} onClick={() => void save()}>
          Save budget
        </button>
        {status ? <span style={status.kind === "ok" ? ok : err}>{status.text}</span> : null}
      </div>
    </div>
  );
}
