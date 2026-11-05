import { serverGet, ServerApiError } from "@/lib/server-api";
import type {
  TenantFindingsResponse,
  TenantRun,
  TenantRunSummary,
  TenantRunTelemetry,
} from "@boop/api-client/tenant";
import { fmtUSD } from "@/lib/client-api";
import { githubPullURL } from "@/lib/github";
import { filesTouchedLine } from "@/lib/summary-files";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { runSlicePath } from "./_run-api";

/**
 * The summary uses the tenant-safe per-run projection, plus findings
 * and telemetry. Older runs without a summary use the derived fallback.
 * The GitHub thread remains the canonical review.
 */

async function readSummary(slug: string, runID: string): Promise<TenantRunSummary | null> {
  try {
    return await serverGet<TenantRunSummary>(runSlicePath(slug, runID, "summary"));
  } catch (err) {
    if (err instanceof ServerApiError && err.status === 404) return null;
    throw err;
  }
}

export async function SummaryTab({
  slug,
  runID,
  run,
}: {
  slug: string;
  runID: string;
  run: TenantRun;
}) {
  const [summary, findingsRes, telemetry] = await Promise.all([
    readSummary(slug, runID),
    serverGet<TenantFindingsResponse>(runSlicePath(slug, runID, "findings")),
    serverGet<TenantRunTelemetry>(runSlicePath(slug, runID, "telemetry")),
  ]);
  const findings = findingsRes.findings;

  const severityCounts: Record<string, number> = {};
  for (const f of findings) {
    if (!f.posted) continue;
    const key = f.severity || "info";
    severityCounts[key] = (severityCounts[key] || 0) + 1;
  }
  const lensesRun = telemetry.lenses
    .filter((l) => !l.lens.startsWith("decisions:"))
    .map((l) => l.lens);
  const filesTouched = Array.from(
    new Set(findings.filter((f) => f.path).map((f) => f.path as string)),
  );
  const filesLine = filesTouchedLine(
    summary !== null,
    summary?.files_touched,
    filesTouched,
  );

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-lg)",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Review summary"
            subtitle={
              summary
                ? "From this run's review summary"
                : "Derived from this run's findings: no structured summary was recorded"
            }
          />
        }
      >
        {/* The GitHub thread is the canonical copy; a plain link,
            not the card that used to be the tab's primary content. */}
        <p
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-sm)",
            lineHeight: 1.55,
            margin: 0,
          }}
        >
          The full review comment lives on{" "}
          <a
            href={githubPullURL(run.owner, run.repo, run.pr_number)}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--boop-accent-on-soft)" }}
          >
            {run.owner}/{run.repo}#{run.pr_number}
          </a>
          . Reply there to give feedback, or use the Feedback tab for
          the per-finding loop.
        </p>

        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))",
            gap: "var(--boop-spacing-md)",
            marginTop: "var(--boop-spacing-md)",
            marginBottom: 0,
          }}
        >
          <SummaryStat label="Verdict" value={summary?.verdict || "-"} />
          <SummaryStat
            label="Classification"
            value={
              summary?.classification
                ? `${summary.classification.type} (${summary.classification.confidence})`
                : "-"
            }
          />
          <SummaryStat
            label="Findings"
            value={
              Object.entries(summary?.findings_by_severity || severityCounts)
                .map(([k, n]) => `${n} ${k}`)
                .join(" · ") || "none"
            }
          />
          <SummaryStat label="Cost" value={fmtUSD(run.cost_usd)} />
        </dl>
      </Surface>

      {summary?.narrative ? (
        <Surface
          header={
            <SurfaceHeaderTitle title="Narrative" subtitle="The review output, verbatim" />
          }
        >
          <pre
            style={{
              whiteSpace: "pre-wrap",
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
              fontSize: "var(--boop-font-size-sm)",
              background: "var(--boop-surface-2)",
              color: "var(--boop-fg)",
              padding: "var(--boop-spacing-md)",
              borderRadius: "var(--boop-radius)",
              maxHeight: 480,
              overflow: "auto",
              margin: 0,
              border: "1px solid var(--boop-border)",
            }}
          >
            {summary.narrative}
          </pre>
        </Surface>
      ) : null}

      <Surface
        header={<SurfaceHeaderTitle title="Coverage" subtitle="What this run actually saw" />}
      >
        <ul style={{ margin: 0, paddingLeft: 18, color: "var(--boop-fg-soft)", fontSize: "var(--boop-font-size-sm)", lineHeight: 1.7 }}>
          <li>
            Lenses run:{" "}
            {(summary?.lenses?.run || lensesRun).join(", ") || "none recorded"}
            {(summary?.lenses?.failed || []).length > 0
              ? ` · failed: ${(summary?.lenses?.failed || []).join(", ")}`
              : ""}
            {(summary?.lenses?.skipped || []).length > 0
              ? ` · skipped: ${(summary?.lenses?.skipped || []).join(", ")}`
              : ""}
          </li>
          <li>
            Files touched:{" "}
            {filesLine.known ? (
              <>
                {filesLine.count} file{filesLine.count === 1 ? "" : "s"}
              </>
            ) : (
              "unknown: the run could not resolve its review scope"
            )}
          </li>
          {(summary?.coverage_gaps || []).length > 0 ? (
            <li>Coverage gaps: {(summary?.coverage_gaps || []).join("; ")}</li>
          ) : null}
          {(summary?.failed_experts || []).length > 0 ? (
            <li>
              Failed experts:{" "}
              {(summary?.failed_experts || [])
                .map((e) => e.name)
                .join("; ")}
            </li>
          ) : null}
        </ul>
      </Surface>
    </div>
  );
}

function SummaryStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt
        style={{
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-2xs)",
          textTransform: "uppercase",
          letterSpacing: "0.07em",
        }}
      >
        {label}
      </dt>
      <dd
        style={{
          margin: "3px 0 0",
          color: "var(--boop-fg)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {value}
      </dd>
    </div>
  );
}