import Link from "next/link";
import { RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRun } from "@boop/api-client/tenant";
import { fmtUSD } from "@/lib/client-api";

/**
 * BOOP-281f / D2: the history tab. No lineage endpoint —
 * the runs list for the same owner/repo, filtered to this
 * PR's number and ordered by started_at, IS the lineage.
 */

export function HistoryTab({
  slug,
  runID,
  history,
}: {
  slug: string;
  runID: string;
  history: TenantRun[];
}) {
  if (history.length === 0) {
    return (
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        No other runs on this PR.
      </p>
    );
  }
  const idx = history.findIndex((r) => r.id === runID);
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Lineage"
          subtitle="Reviews of this PR, oldest first"
        />
      }
    >
      <p
        style={{
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-xs)",
          margin: "0 0 var(--boop-spacing-md)",
        }}
      >
        Earlier rows fed this run&apos;s context; later rows
        superseded it. <code>review_number</code> disambiguates
        re-reviews.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-sm)" }}>
        {history.map((r, i) => {
          const isCurrent = r.id === runID;
          const relation =
            !isCurrent && idx >= 0
              ? i < idx
                ? "parent"
                : i > idx
                  ? "superseded by"
                  : ""
              : isCurrent
                ? "→ this run"
                : "";
          return (
            <div
              key={r.id}
              style={{
                display: "flex",
                gap: "var(--boop-spacing-md)",
                alignItems: "center",
                padding: "10px 14px",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius)",
                background: isCurrent ? "var(--boop-accent-soft)" : "var(--boop-surface-2)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
              }}
            >
              <span
                style={{
                  minWidth: 120,
                  display: "inline-block",
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                }}
              >
                {relation || "—"}
              </span>
              <Link
                href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}`}
                style={{ color: "var(--boop-fg)", textDecoration: "none" }}
              >
                review #{r.review_number}
              </Link>
              <RunStatusBadge status={r.status} />
              <span>{fmtUSD(r.cost_usd)}</span>
              <span
                style={{
                  marginLeft: "auto",
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
              >
                {new Date(r.started_at).toLocaleString()}
              </span>
            </div>
          );
        })}
      </div>
    </Surface>
  );
}
