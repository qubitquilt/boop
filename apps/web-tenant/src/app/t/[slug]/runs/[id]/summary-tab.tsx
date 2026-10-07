import { serverGet } from "@/lib/server-api";
import type { TenantArtifactsResponse, TenantRun } from "@boop/api-client/tenant";
import { fmtUSD } from "@/lib/client-api";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";

/**
 * BOOP-281 D3: the summary tab. The final review lives on
 * GitHub, not in the API — this tab deep-links to the PR
 * thread and, when the narrate-stage response artifact
 * exists, renders its bytes beside the link. The GitHub
 * comment stays the canonical copy.
 */

export async function SummaryTab({
  slug,
  runID,
  run,
  artifacts,
}: {
  slug: string;
  runID: string;
  run: TenantRun;
  artifacts: TenantArtifactsResponse;
}) {
  const narrateArtifact = artifacts.artifacts.find(
    (a) => a.kind === "response" && a.s3_key.includes("narrate") && a.uploaded,
  );

  let narrateText: string | null = null;
  if (narrateArtifact) {
    try {
      const presigned = await serverGet<{ url: string }>(
        `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/artifacts/${narrateArtifact.kind}/download`,
      );
      const res = await fetch(presigned.url, { cache: "no-store" });
      if (res.ok) narrateText = await res.text();
    } catch {
      narrateText = null;
    }
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-lg)",
        maxWidth: 860,
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="The review lives on GitHub"
            subtitle="The thread is the canonical copy"
          />
        }
      >
        <p
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-sm)",
            lineHeight: 1.55,
            margin: 0,
          }}
        >
          BoopPr posted the review comment on{" "}
          <a
            href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--boop-accent-on-soft)" }}
          >
            {run.owner}/{run.repo}#{run.pr_number}
          </a>
          . Reply there to give feedback, or use the Feedback tab for
          the per-finding loop.
        </p>
      </Surface>

      {narrateArtifact ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Narrator response"
              subtitle="From this run's artifacts"
            />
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
            {narrateText ??
              "Could not fetch the narrate artifact (presigned URL fetch failed)."}
          </pre>
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
              marginTop: "var(--boop-spacing-sm)",
              fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
            }}
          >
            {narrateArtifact.sha256.slice(0, 12)} ·{" "}
            {(narrateArtifact.size_bytes / 1024).toFixed(1)} KiB · cost{" "}
            {fmtUSD(run.cost_usd)}
          </span>
        </Surface>
      ) : (
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          No narrate response artifact on this run — the summary
          above is the whole review output.
        </p>
      )}
    </div>
  );
}
