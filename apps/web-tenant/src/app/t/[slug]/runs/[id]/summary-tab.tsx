import { serverGet } from "@/lib/server-api";
import type { TenantArtifactsResponse, TenantRun } from "@boop/api-client/src/tenant";
import { fmtUSD } from "@/lib/client-api";

/**
 * BOOP-281 D3: the summary tab. The final review lives on
 * GitHub, not in the API — this tab deep-links to the PR
 * thread and, when the narrate-stage response artifact
 * exists, renders its bytes beside the link. The GitHub
 * comment stays the canonical copy.
 */

const block: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "1rem",
  display: "flex",
  flexDirection: "column",
  gap: "0.75rem",
};
const pre: React.CSSProperties = {
  whiteSpace: "pre-wrap",
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.8rem",
  background: "var(--boop-color-bg, #fafafa)",
  padding: "0.75rem",
  borderRadius: "var(--boop-radius-sm, 4px)",
  maxHeight: 480,
  overflow: "auto",
};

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
  // The narrate stage's final response artifact. s3_key
  // shapes are `<kind>/<run>/<file>` — the match stays a
  // substring probe so a key rename does not blank the tab.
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
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 860 }}>
      <div style={block}>
        <strong>The review lives on GitHub</strong>
        <p style={{ margin: 0 }}>
          BoopPr posted the review comment on{" "}
          <a href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`} target="_blank" rel="noreferrer">
            {run.owner}/{run.repo}#{run.pr_number}
          </a>
          . The thread is the canonical copy — reply there to give feedback, or use the Feedback tab for the per-finding
          loop.
        </p>
      </div>

      {narrateArtifact ? (
        <div style={block}>
          <strong>Narrator response (from this run&apos;s artifacts)</strong>
          <pre style={pre}>{narrateText ?? "Could not fetch the narrate artifact (presigned URL fetch failed)."}</pre>
          <span style={{ color: "var(--boop-color-fg-muted, #666)", fontSize: "0.8rem" }}>
            {narrateArtifact.sha256.slice(0, 12)} · {(narrateArtifact.size_bytes / 1024).toFixed(1)} KiB · cost {fmtUSD(run.cost_usd)}
          </span>
        </div>
      ) : (
        <p style={{ color: "var(--boop-color-fg-muted, #666)" }}>
          No narrate response artifact on this run — the summary above is the whole review output.
        </p>
      )}
    </div>
  );
}
