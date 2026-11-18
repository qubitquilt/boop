import Link from "next/link";
import { Card, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRunsResponse, TenantRun } from "@boop/api-client/tenant";
import { fmtUSD, runStartTime } from "@/lib/client-api";
import { serverGet } from "@/lib/server-api";
import { runHistoryPath } from "./_run-api";

/**
 * BOOP-38 / D2: the history tab. No lineage endpoint:
 * the runs list for the same owner/repo, filtered to this
 * PR's number and ordered by started_at, IS the lineage.
 * BOOP-479: the tab fetches that list itself when rendered.
 */
export async function HistoryTab({
  slug,
  run,
}: {
  slug: string;
  run: TenantRun;
}) {
  const recentRuns = await serverGet<TenantRunsResponse>(
    runHistoryPath(slug, run),
  );
  const history = recentRuns.runs
    .filter((r) => r.pr_number === run.pr_number)
    .sort((a, b) => {
      const startA = runStartTime(a);
      const startB = runStartTime(b);
      return (startA ? new Date(startA).getTime() : 0) - (startB ? new Date(startB).getTime() : 0);
    });

  if (history.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">No other runs on this PR.</p>
    );
  }
  const idx = history.findIndex((r) => r.id === run.id);
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Lineage"
          subtitle="Reviews of this PR, oldest first"
        />
      }
    >
      <p className="mb-4 mt-0 text-xs text-muted-foreground">
        Earlier rows fed this run's context; later rows superseded it.{" "}
        <code>review_number</code> disambiguates re-reviews.
      </p>
      <div className="flex flex-col gap-2">
        {history.map((r, i) => {
          const isCurrent = r.id === run.id;
          let relation = "";
          if (isCurrent) {
            relation = "→ this run";
          } else if (idx >= 0) {
            if (i < idx) relation = "parent";
            else if (i > idx) relation = "superseded by";
          }
          return (
            <Card
              key={r.id}
              className={`flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-sm text-muted-foreground ${isCurrent ? "border-primary/50 bg-accent/40" : ""}`}
            >
              <span className="inline-block min-w-30 text-xs tracking-wider text-muted-foreground uppercase">
                {relation || "-"}
              </span>
              <Link
                href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}`}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                review #{r.review_number}
              </Link>
              <RunStatusBadge status={r.status} audience="tenant" />
              <span>{fmtUSD(r.cost_usd)}</span>
              <span className="ms-auto text-xs text-muted-foreground">
                {(() => {
                  const start = runStartTime(r);
                  return start ? new Date(start).toLocaleString() : "—";
                })()}
              </span>
            </Card>
          );
        })}
      </div>
    </Surface>
  );
}
