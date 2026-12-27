"use client";

import { useEffect, useRef, useState, use } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Button,
  FormField,
  Input,
  PageContainer,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SpendingBar,
  Surface,
  SurfaceHeaderTitle,
  budgetUsage,
} from "@boop/ui";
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

export default function BudgetSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [cap, setCap] = useState<string>("");
  const [alertPct, setAlertPct] = useState<string>("");
  const [behavior, setBehavior] =
    useState<(typeof ON_CAP_BEHAVIORS)[number]>("pause");
  const [kpi, setKpi] = useState<TenantKpi | null>(null);
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  // BOOP-478: the zod issues that name a field render under that field
  // and mark it aria-invalid; the first one takes focus. Issues without
  // a field path (or a server rejection) stay in the form-level status.
  const [fieldErrors, setFieldErrors] = useState<
    { field: "cap" | "alert"; text: string }[]
  >([]);
  const capRef = useRef<HTMLInputElement | null>(null);
  const alertRef = useRef<HTMLInputElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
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
        setLoadState("ready");
      } catch {
        if (alive) {
          setLoadError(
            "We could not load the saved budget. Reload before editing so the stored cap is not replaced.",
          );
          setLoadState("failed");
        }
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
    if (loadState !== "ready" || saving) return;
    setStatus(null);
    const doc: BudgetDoc = {
      ...(cap !== "" ? { monthly_usd_cap: Number(cap) } : {}),
      ...(alertPct !== "" ? { alert_threshold_pct: Number(alertPct) } : {}),
      on_cap_behavior: behavior,
    };
    const parsed = budgetSchema.safeParse(doc);
    if (!parsed.success) {
      const fieldErrors: { field: "cap" | "alert"; text: string }[] = [];
      const loose: string[] = [];
      for (const issue of parsed.error.issues) {
        const text = `${issue.path.join(".")}: ${issue.message}`;
        if (issue.path[0] === "monthly_usd_cap")
          fieldErrors.push({ field: "cap", text });
        else if (issue.path[0] === "alert_threshold_pct")
          fieldErrors.push({ field: "alert", text });
        else loose.push(text);
      }
      setFieldErrors(fieldErrors);
      setStatus(
        loose.length > 0 ? { kind: "err", text: loose.join("; ") } : null,
      );
      // The first invalid field takes focus, so the failure is
      // announced at the field instead of only printed near the button.
      const first = fieldErrors[0];
      if (first?.field === "cap") capRef.current?.focus();
      else if (first?.field === "alert") alertRef.current?.focus();
      return;
    }
    setFieldErrors([]);
    setSaving(true);
    try {
      await tenantApi().patchTenantConfigField(slug, "budget", parsed.data);
      setStatus({
        kind: "ok",
        text: "Budget saved. The new cap applies to incoming review requests.",
      });
    } catch (e) {
      // The receiver's 422 names the config document ("budget"), not a
      // control, so there is no field to mark: the rejection stays at
      // the form level, where the alert is announced. The zod mirror
      // above is the field-precise path by design (config-schemas.ts).
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not save the budget. Check the values and try again.",
      });
    } finally {
      setSaving(false);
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
        actions={
          <div className="flex items-center gap-3 text-sm">
            <Link
              href={`/t/${encodeURIComponent(slug)}/billing`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              Billing
            </Link>
            <Link
              href={`/t/${encodeURIComponent(slug)}/reports`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              Reports
            </Link>
          </div>
        }
      >
        {kpi ? (
          <>
            <SpendingBar
              value={previewUsage.ratio ?? 0}
              ariaLabel="Budget usage"
              color={
                previewUsage.state === "over"
                  ? "var(--boop-blocking)"
                  : previewUsage.state === "warning"
                    ? "var(--boop-followup)"
                    : "var(--boop-optional)"
              }
            />
            <p className="mt-2 text-sm text-muted-foreground">
              {fmtUSD(spent)} spent
              {savedUsage.displayPct != null
                ? ` · ${savedUsage.displayPct}% of the configured budget`
                : ""}
            </p>
            {budget > 0 ? (
              <p
                role="status"
                className={
                  previewUsage.state === "over"
                    ? "m-0 text-sm text-destructive"
                    : previewUsage.state === "warning"
                      ? "m-0 text-sm text-tier-followup"
                      : "m-0 text-sm text-status-succeeded-fg"
                }
              >
                {previewUsage.state === "over"
                  ? "This month’s spend is over the cap."
                  : previewUsage.state === "warning"
                    ? "This month’s spend is near the cap."
                    : "This month’s spend is within the cap."}
              </p>
            ) : null}
          </>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">
            {loadState === "loading"
              ? "Loading current spend…"
              : "Current spend is unavailable."}
          </p>
        )}
      </Surface>

      {loadError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {loadError}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              Reload settings
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Budget"
            subtitle="Monthly cap + alert + on-cap behavior"
          />
        }
      >
        <div className="flex max-w-2xl flex-col gap-4">
          <FormField
            id="budget-cap"
            label="Monthly spend limit"
            description="Leave blank for no monthly cap."
            error={fieldErrors.find((e) => e.field === "cap")?.text}
          >
            <Input
              ref={capRef}
              type="number"
              min={0}
              step="1"
              value={cap}
              placeholder="e.g. 50"
              disabled={loadState !== "ready" || saving}
              onChange={(e) => {
                setCap(e.target.value);
                setStatus(null);
                setFieldErrors([]);
              }}
            />
          </FormField>
          <FormField
            id="budget-alert"
            label="Alert threshold"
            description="Warn when this share of the cap is used."
            error={fieldErrors.find((e) => e.field === "alert")?.text}
          >
            <Input
              ref={alertRef}
              type="number"
              min={0}
              max={100}
              step="1"
              value={alertPct}
              placeholder="e.g. 80"
              disabled={loadState !== "ready" || saving}
              onChange={(e) => {
                setAlertPct(e.target.value);
                setStatus(null);
                setFieldErrors([]);
              }}
            />
          </FormField>
          <div className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
            When the limit is reached
            <Select
              value={behavior}
              onValueChange={(value) => {
                if (
                  value &&
                  ON_CAP_BEHAVIORS.includes(
                    value as (typeof ON_CAP_BEHAVIORS)[number],
                  )
                ) {
                  setBehavior(value as (typeof ON_CAP_BEHAVIORS)[number]);
                  setStatus(null);
                }
              }}
              disabled={loadState !== "ready" || saving}
            >
              <SelectTrigger aria-label="When the limit is reached">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="pause">Pause reviews</SelectItem>
                  <SelectItem value="continue">Continue reviews</SelectItem>
                  <SelectItem value="continue_bill_overage">
                    Continue and allow overage
                  </SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <span className="text-xs font-normal text-muted-foreground">
              Pausing rate-limits new review requests. Continuing can exceed the
              monthly cap.
            </span>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            onClick={() => void save()}
            disabled={loadState !== "ready" || saving}
          >
            {saving ? "Saving…" : "Save budget"}
          </Button>
          {status ? (
            <span
              role={status.kind === "err" ? "alert" : "status"}
              className={
                status.kind === "ok"
                  ? "text-sm text-status-succeeded-fg"
                  : "text-sm text-destructive"
              }
            >
              {status.text}
            </span>
          ) : null}
        </div>
      </Surface>
    </PageContainer>
  );
}
