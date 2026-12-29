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
import { AcceptanceStrip, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type {
  AcceptanceResult,
  TenantAcceptanceResultsResponse,
} from "@boop/api-client/tenant";
import { acceptanceCriteriaFromResults } from "@/lib/acceptance";
import { runSlicePath } from "./_run-api";

/**
 * The summary uses the tenant-safe per-run projection, plus findings
 * and telemetry. Older runs without a summary use the derived fallback.
 * The GitHub thread remains the canonical review.
 */

async function readSummary(
  slug: string,
  runID: string,
): Promise<TenantRunSummary | null> {
  try {
    return await serverGet<TenantRunSummary>(
      runSlicePath(slug, runID, "summary"),
    );
  } catch (err) {
    if (err instanceof ServerApiError && err.status === 404) return null;
    throw err;
  }
}

async function readAcceptanceResults(
  slug: string,
  runID: string,
): Promise<AcceptanceResult[]> {
  try {
    const body = await serverGet<TenantAcceptanceResultsResponse>(
      runSlicePath(slug, runID, "acceptance-results"),
    );
    return body.results;
  } catch (err) {
    if (err instanceof ServerApiError && err.status === 404) return [];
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
  const [summary, findingsRes, telemetry, acceptanceResults] = await Promise.all([
    readSummary(slug, runID),
    serverGet<TenantFindingsResponse>(runSlicePath(slug, runID, "findings")),
    serverGet<TenantRunTelemetry>(runSlicePath(slug, runID, "telemetry")),
    readAcceptanceResults(slug, runID),
  ]);
  const findings = findingsRes.findings;
  const acceptanceCriteria = acceptanceCriteriaFromResults(acceptanceResults);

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
    <div className="flex flex-col gap-4">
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
        <p className="m-0 text-sm leading-relaxed text-muted-foreground">
          The full review comment lives on{" "}
          <a
            href={githubPullURL(run.owner, run.repo, run.pr_number)}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-4 hover:underline"
          >
            {run.owner}/{run.repo}#{run.pr_number}
          </a>
          . Reply there to give feedback, or use the Feedback tab for the
          per-finding loop.
        </p>

        <dl className="mb-0 mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-4">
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

      {acceptanceCriteria.length > 0 ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Acceptance"
              subtitle="This run's criteria results, matching the pull request hub"
            />
          }
        >
          <AcceptanceStrip criteria={acceptanceCriteria} />
        </Surface>
      ) : null}

      {summary?.narrative ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Narrative"
              subtitle="The review output, verbatim"
            />
          }
        >
          <pre className="m-0 max-h-[30rem] overflow-auto whitespace-pre-wrap rounded-md border bg-muted p-4 font-mono text-sm text-foreground">
            {summary.narrative}
          </pre>
        </Surface>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Coverage"
            subtitle="What this run actually saw"
          />
        }
      >
        <ul className="my-0 list-disc pl-5 text-sm leading-relaxed text-muted-foreground">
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
              {(summary?.failed_experts || []).map((e) => e.name).join("; ")}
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
      <dt className="text-xs tracking-wider text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="m-0 mt-1 text-sm font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
