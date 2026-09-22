import Link from "next/link";
import { RunStatusBadge } from "@boop/ui";
import type { TenantRun } from "@boop/api-client/src/tenant";
import { fmtUSD } from "@/lib/client-api";

/**
 * BOOP-281f / D2: the history tab. No lineage endpoint —
 * the runs list for the same owner/repo, filtered to this
 * PR's number and ordered by started_at, IS the lineage:
 * earlier rows are the parents, later rows the reviews
 * that superseded this one. review_number disambiguates
 * re-reviews.
 */

const list: React.CSSProperties = { display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 720 };
const row = (current: boolean): React.CSSProperties => ({
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.6rem 0.8rem",
  fontSize: "0.85rem",
  display: "flex",
  gap: "0.75rem",
  alignItems: "center",
  background: current ? "var(--boop-status-neutral-bg, #f5f5f5)" : "transparent",
});
const link: React.CSSProperties = { color: "inherit", textDecoration: "none" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };

export function HistoryTab({ slug, runID, history }: { slug: string; runID: string; history: TenantRun[] }) {
  if (history.length === 0) {
    return <p style={muted}>No other runs on this PR.</p>;
  }
  const idx = history.findIndex((r) => r.id === runID);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: 720 }}>
      <p style={{ ...muted, margin: 0 }}>
        Reviews of this PR, oldest first — earlier rows fed this run&apos;s context, later rows superseded it.
      </p>
      <div style={list}>
        {history.map((r, i) => {
          const isCurrent = r.id === runID;
          const relation = !isCurrent && idx >= 0 ? (i < idx ? "parent" : i > idx ? "superseded by" : "") : isCurrent ? "this run" : "";
          return (
            <div key={r.id} style={row(isCurrent)}>
              {relation ? (
                <strong style={{ minWidth: 96, display: "inline-block" }}>
                  {relation === "this run" ? "→ this run" : relation}
                </strong>
              ) : (
                <span style={{ minWidth: 96, display: "inline-block" }} />
              )}
              <Link href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}`} style={link}>
                review #{r.review_number}
              </Link>
              <RunStatusBadge status={r.status} />
              <span style={muted}>{fmtUSD(r.cost_usd)}</span>
              <span style={muted}>{new Date(r.started_at).toLocaleString()}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
