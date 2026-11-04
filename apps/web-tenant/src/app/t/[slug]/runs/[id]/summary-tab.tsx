import { serverGet } from "@/lib/server-api";
import type {
  TenantArtifactsResponse,
  TenantFindingsResponse,
  TenantRun,
  TenantRunTelemetry,
} from "@boop/api-client/tenant";
import { fmtUSD } from "@/lib/client-api";
import { githubPullURL } from "@/lib/github";
import { filesTouchedLine } from "@/lib/summary-files";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { runArtifactDownloadPath, runSlicePath } from "./_run-api";

/**
 * BOOP-38 D3, reshaped by BOOP-131: the summary tab renders the
 * BOOP-124 structured summary artifact: verdict, lenses
 * run/failed/skipped, findings by severity, files touched,
 * coverage gaps, failed experts, and falls back to derived data
 * (the existing findings + telemetry responses) when the run has
 * no summary artifact, which is the case for every run predating
 * BOOP-124. The GitHub thread stays the canonical copy: a plain
 * link, not the primary content.
 *
 * BOOP-479: the tab fetches the three reads it needs when it
 * renders, then the summary artifact's presign; the presign +
 * artifact fetch stays server-side.
 */

type SummaryArtifact = {
  head_sha?: string;
  verdict?: string;
  classification?: { type: string; confidence: string } | null;
  narrative?: string;
  lenses?: { run: string[]; failed: string[]; skipped: string[] };
  findings_by_severity?: Record<string, number>;
  files_touched?: string[];
  coverage_gaps?: string[];
  failed_experts?: Array<{ name: string; err: string }>;
};

function filenameOf(s3Key: string): string {
  const i = s3Key.lastIndexOf("/");
  return i >= 0 ? s3Key.slice(i + 1) : s3Key;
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
  const [artifacts, findingsRes, telemetry] = await Promise.all([
    serverGet<TenantArtifactsResponse>(runSlicePath(slug, runID, "artifacts")),
    serverGet<TenantFindingsResponse>(runSlicePath(slug, runID, "findings")),
    serverGet<TenantRunTelemetry>(runSlicePath(slug, runID, "telemetry")),
  ]);
  const findings = findingsRes.findings;

  const summaryArtifact = artifacts.artifacts.find(
    (a) => a.kind === "summary" && a.uploaded,
  );

  let summary: SummaryArtifact | null = null;
  if (summaryArtifact) {
    try {
      const presigned = await serverGet<{ url: string }>(
        runArtifactDownloadPath(slug, runID, summaryArtifact.id),
      );
      const res = await fetch(presigned.url, { cache: "no-store" });
      if (res.ok) {
        summary = (await res.json()) as SummaryArtifact;
      }
    } catch {
      summary = null; // the derived fallback answers instead
    }
  }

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
                ? "From this run's structured summary artifact"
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
                .map((e) => `${e.name} (${e.err})`)
                .join("; ")}
            </li>
          ) : null}
        </ul>
        {summaryArtifact ? (
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
              marginTop: "var(--boop-spacing-sm)",
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
            }}
          >
            {filenameOf(summaryArtifact.s3_key)} ·{" "}
            {(summaryArtifact.size_bytes / 1024).toFixed(1)} KiB
          </span>
        ) : null}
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