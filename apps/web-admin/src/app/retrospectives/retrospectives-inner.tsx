"use client";

// BOOP-103: the retrospective console page.
//
// The refusal is the feature. With a 60/15/10/10/5 sampling quota, an
// unweighted average across all retrospectives is meaningless: `run_failed`
// runs are 5% of the sample and 100% failures. An admin page showing one big
// number is WORSE than no page, because it invites a decision.
//
// So: stratum is the leftmost column and a filter rather than decoration;
// the current window_seed and quota split are shown above the numbers; and
// population figures render only when the API says the read supports one
// (which means baseline).

import { useMemo, useState } from "react";
import type { components } from "@boop/api-client";
import {
  Alert,
  AlertDescription,
  Button,
  DataTable,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  Tabs,
} from "@boop/ui";
import { AdminApiProvider, useAdminApi } from "../../lib/admin-api-client";
import { useApiData } from "../../lib/use-api-data";

type RetroListResponse = components["schemas"]["AdminRetrospectivesResponse"];
type RetroRow = components["schemas"]["AdminRetrospective"];
type ThemeResponse = components["schemas"]["AdminRetroThemesResponse"];
type Theme = components["schemas"]["RetroTheme"];

type Tab = "runs" | "patterns" | "health";

const STRATA = [
  "baseline",
  "negative_reaction",
  "low_feedback",
  "prior_still_open",
  "run_failed",
] as const;

/** One row of the Stratum-health tab. The counters are per-status so a
 *  failed analysis is never mistaken for a deliberate no-signal skip. */
type StratumHealthRow = {
  stratum: string;
  succeeded: number;
  failed: number;
  skipped: number;
  meanCost: number;
  meanDurationMs: number;
};

/** The accumulator the useMemo builds before averaging. Kept separate from
 *  the rendered row so the sums never leak into the table. */
type StratumHealthAccumulator = {
  stratum: string;
  succeeded: number;
  failed: number;
  skipped: number;
  running: number;
  costSum: number;
  costN: number;
  durationSum: number;
  durationN: number;
};

/** Status colours. `failed` and `skipped` must be visibly DISTINCT: one is
 *  a broken analysis and the other is a deliberate no-signal skip, and
 *  conflating them would send an operator looking for a defect that was
 *  never a defect. */
function statusClass(status: string) {
  switch (status) {
    case "succeeded":
      return "font-semibold text-foreground";
    case "failed":
      return "font-semibold text-status-failed-fg";
    case "skipped":
      return "italic text-muted-foreground";
    case "running":
    case "pending":
      return "text-muted-foreground";
    default:
      return "";
  }
}

/** The refusal, stated above the numbers where it belongs.
 *
 *  `subtitle` is a plain string prop on SurfaceHeaderTitle, so the window
 *  seed is interpolated into prose rather than marked up inline. The line
 *  that only `baseline` supports a population claim is the feature working,
 *  not decoration. */
function pageSubtitle(windowSeed?: string): string {
  return [
    "A background sampler deep-dives completed review runs for how effective the review was.",
    "Every observation is about the Boop platform, never the reviewed repo.",
    windowSeed ? `Current sample window: ${windowSeed}.` : "",
    "Only the baseline stratum supports a population claim: the other four are",
    "over-sampled relative to their population, so an unweighted average across all",
    "strata is not a number, it is an invitation to a wrong decision.",
  ]
    .filter(Boolean)
    .join(" ");
}

function RetroInner() {
  useAdminApi(); // throws by design when not wrapped; keep call, discard return
  const [tab, setTab] = useState<Tab>("runs");
  const [stratum, setStratum] = useState<string>("");
  const [signatureFilter, setSignatureFilter] = useState<string>("");

  const listQuery = stratum ? `?stratum=${encodeURIComponent(stratum)}` : "";
  const list = useApiData<RetroListResponse>(`/api/admin/retrospectives${listQuery}`);
  // The rollup endpoint REFUSES an unfiltered read, so the page must
  // always send one. `min_occurrences=1` is the least surprising
  // default. The path and the schema names still say "themes": the API
  // is a contract, and this page renames the word on the screen only.
  const patterns = useApiData<ThemeResponse>(
    tab === "patterns" ? "/api/admin/retro-themes?min_occurrences=1" : null,
  );

  const rows = useMemo<RetroRow[]>(() => {
    const all = list.data?.retrospectives ?? [];
    if (!signatureFilter) return all;
    // A signature click narrows Runs to the retrospectives that produced
    // observations: they are the rows that can carry the signature. The
    // narrow cannot be by the signature itself, because the Runs payload
    // carries no signature mapping and the rollup carries counts and one
    // sample run rather than the run list. Resolving a signature to its
    // runs needs the receiver to filter, or a detail read of every
    // retrospective on the page.
    return all.filter((r) => r.observations_count > 0);
  }, [list.data, signatureFilter]);

  const counts = list.data?.sampled_runs_by_stratum ?? {};
  const populationOK = list.data?.population_claim_supported === true;

  // Stratum health is computed from the loaded page rather than from a
  // second endpoint: the page is already filtered by whatever stratum the
  // chip has selected, and the tab's job is to show how the RETRO's own
  // statuses break down. A stratum with no rows shows zeros rather than
  // being hidden — "nothing here" is itself the signal an operator needs
  // when deciding whether a stratum is structurally empty or misconfigured.
  const healthRows = useMemo<StratumHealthRow[]>(() => {
    const all = list.data?.retrospectives ?? [];
    const byStratum = new Map<string, StratumHealthAccumulator>();
    for (const s of STRATA) {
      byStratum.set(s, {
        stratum: s, succeeded: 0, failed: 0, skipped: 0, running: 0,
        costSum: 0, costN: 0, durationSum: 0, durationN: 0,
      });
    }
    for (const r of all) {
      const row = byStratum.get(r.stratum);
      if (!row) continue;
      if (r.status === "succeeded") row.succeeded += 1;
      else if (r.status === "failed") row.failed += 1;
      else if (r.status === "skipped") row.skipped += 1;
      else row.running += 1;
      if (r.status === "succeeded") {
        row.costSum += r.retro_cost_usd;
        row.costN += 1;
        if (r.retro_duration_ms != null) {
          row.durationSum += r.retro_duration_ms;
          row.durationN += 1;
        }
      }
    }
    return [...byStratum.values()].map((r) => ({
      stratum: r.stratum,
      succeeded: r.succeeded,
      failed: r.failed,
      skipped: r.skipped,
      meanCost: r.costN > 0 ? r.costSum / r.costN : 0,
      meanDurationMs: r.durationN > 0 ? r.durationSum / r.durationN : 0,
    }));
  }, [list.data]);

  return (
    <PageContainer gap="gap-6">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Retrospectives"
            subtitle={pageSubtitle(list.data?.window_seed)}
          />
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">
            Stratum:
          </span>
          <button
            type="button"
            onClick={() => setStratum("")}
            className={chipClass(stratum === "")}
          >
            all
          </button>
          {STRATA.map((s) => (
            <button
              type="button"
              key={s}
              onClick={() => setStratum(s)}
              className={chipClass(stratum === s)}
            >
              {s}
              {counts[s] != null ? ` (${counts[s]})` : ""}
            </button>
          ))}
        </div>
      </Surface>

      <Tabs
        tabs={[
          { key: "runs", label: "Runs" },
          { key: "patterns", label: "Patterns" },
          { key: "health", label: "Stratum health" },
        ]}
        activeKey={tab}
        onChange={(k) => setTab(k as Tab)}
      />

      {list.error ? (
        <Alert variant="destructive">
          <AlertDescription>Failed to load retrospectives: {list.error}</AlertDescription>
        </Alert>
      ) : null}

      {tab === "runs" && (
        <div id="boop-tabpanel-runs" role="tabpanel" aria-labelledby="boop-tab-runs">
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Runs"
                subtitle={
                  signatureFilter
                    ? `Filtered to the retrospectives with observations, the ones that can carry ${signatureFilter}.`
                    : "One row per analysed run. Stratum is the leftmost column because it changes what a number means."
                }
              />
            }
            actions={
              signatureFilter ? (
                <Button variant="secondary" size="sm" onClick={() => setSignatureFilter("")}>
                  Clear filter
                </Button>
              ) : undefined
            }
          >
            {!populationOK && (
              <p className="mb-2 mt-0 text-sm text-muted-foreground">
                {stratum
                  ? `Population figures are hidden: ${stratum} is over-sampled.`
                  : "Population figures are hidden for this unscoped read."}
              </p>
            )}
            {list.loading && !list.data ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <DataTable<RetroRow>
                columns={[
                  {
                    key: "stratum",
                    header: "Stratum",
                    render: (r) => (
                      <code className="font-mono">
                        {r.stratum}
                      </code>
                    ),
                  },
                  { key: "pr", header: "PR", render: (r) => `${r.reviewed_owner}/${r.reviewed_repo}#${r.reviewed_pr}` },
                  { key: "status", header: "Status", render: (r) => <span className={statusClass(r.status)}>{r.status}</span> },
                  { key: "findings", header: "Findings", render: (r) => String(r.findings_total) },
                  {
                    key: "verdicts",
                    header: "TP / FP / mismatch",
                    render: (r) => `${r.true_positives} / ${r.false_positives} / ${r.severity_mismatch}`,
                  },
                  { key: "observations", header: "Obs", render: (r) => String(r.observations_count) },
                  { key: "cost", header: "Cost", render: (r) => `$${r.retro_cost_usd.toFixed(4)}` },
                  { key: "model", header: "Model", render: (r) => r.model ?? "—" },
                ]}
                rows={rows}
                rowKey={(r) => r.id}
                emptyLabel="No retrospectives in this window. Either the sampler is off, or no run has been sampled yet."
              />
            )}
          </Surface>
        </div>
      )}

      {tab === "patterns" && (
        <div id="boop-tabpanel-patterns" role="tabpanel" aria-labelledby="boop-tab-patterns">
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Patterns"
                subtitle="The rollup, most frequent first. Click a signature to narrow the Runs tab. A pattern is evidence to read, never a decision to apply — see the runbook's decision checklist."
              />
            }
          >
            {patterns.error ? (
              <Alert variant="destructive" className="mb-4">
                <AlertDescription>Failed to load patterns: {patterns.error}</AlertDescription>
              </Alert>
            ) : null}
            {patterns.loading && !patterns.data ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <DataTable<Theme>
                columns={[
                  {
                    key: "subsystem",
                    header: "Subsystem",
                    render: (t) => (
                      <code className="font-mono">
                        {t.subsystem}
                      </code>
                    ),
                  },
                  {
                    key: "signature",
                    header: "Signature",
                    render: (t) => (
                      <button
                        type="button"
                        onClick={() => {
                          setSignatureFilter(t.signature);
                          setTab("runs");
                        }}
                        className="cursor-pointer border-none bg-transparent p-0 font-[inherit] text-primary underline underline-offset-4"
                      >
                        {t.signature}
                      </button>
                    ),
                  },
                  { key: "occurrences", header: "Occurrences", render: (t) => String(t.occurrences) },
                  { key: "runs", header: "Distinct runs", render: (t) => String(t.distinct_runs) },
                  {
                    key: "spread",
                    header: "H / M / L",
                    render: (t) => `${t.runs_high} / ${t.runs_medium} / ${t.runs_low}`,
                  },
                  { key: "claim", header: "Sample claim", render: (t) => t.sample_claim ?? "—" },
                ]}
                rows={patterns.data?.themes ?? []}
                rowKey={(t) => `${t.subsystem}:${t.signature}`}
                emptyLabel="No patterns yet. Either the loop is off, the allowlist is wrong, or the rubric is emitting unaggregatable signatures — in that order."
              />
            )}
          </Surface>
        </div>
      )}

      {tab === "health" && (
        <div id="boop-tabpanel-health" role="tabpanel" aria-labelledby="boop-tab-health">
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Stratum health"
                subtitle="Where the retrospective's own reliability shows up. A stratum with zero runs is either structurally empty (nothing is failing) or misconfigured — check the loop before concluding the former."
              />
            }
          >
            {list.loading && !list.data ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <DataTable<StratumHealthRow>
                columns={[
                  { key: "stratum", header: "Stratum" },
                  { key: "succeeded", header: "Succeeded", render: (r) => String(r.succeeded) },
                  { key: "failed", header: "Failed", render: (r) => String(r.failed) },
                  { key: "skipped", header: "Skipped", render: (r) => String(r.skipped) },
                  { key: "meanCost", header: "Mean cost", render: (r) => `$${r.meanCost.toFixed(4)}` },
                  {
                    key: "meanDuration",
                    header: "Mean duration",
                    render: (r) => (r.meanDurationMs ? `${Math.round(r.meanDurationMs / 1000)}s` : "—"),
                  },
                ]}
                rows={healthRows}
                rowKey={(r) => r.stratum}
                emptyLabel="No retrospectives in this window."
              />
            )}
          </Surface>
        </div>
      )}
    </PageContainer>
  );
}

const CHIP = "cursor-pointer rounded-sm border px-2.5 py-1 text-sm";
const CHIP_ACTIVE = "border-primary bg-primary text-primary-foreground font-medium";
const CHIP_IDLE = "bg-transparent text-muted-foreground hover:text-foreground";

function chipClass(active: boolean): string {
  return `${CHIP} ${active ? CHIP_ACTIVE : CHIP_IDLE}`;
}

export function RetrospectivesPage() {
  // BOOP-103: AdminApiProvider must be mounted by the page component.
  // RetroInner calls useAdminApi(), which throws by design when it is not
  // inside the provider — the same wiring settings/feature-flags uses. Next
  // prerenders /retrospectives at build time, so a missing provider fails
  // the static export rather than rendering.
  return (
    <AdminApiProvider>
      <RetroInner />
    </AdminApiProvider>
  );
}