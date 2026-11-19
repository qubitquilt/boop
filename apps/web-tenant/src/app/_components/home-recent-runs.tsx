"use client";

import Link from "next/link";
import { RunStatusBadge } from "@boop/ui";
import type { TenantRunsResponse } from "@boop/api-client/tenant";
import { fmtDuration, fmtUSD, runDurationMs, runStartTime } from "@/lib/client-api";
import { LocalTime } from "@/app/_components/local-time";
import { FeedList } from "@/app/_components/feed-list";

// Matches the existing feed title measure, which keeps long PR titles on
// one line without widening the table.
const desktopTitle =
  "block max-w-[420px] truncate font-medium text-foreground hover:underline"; // ds-allow-hardcode: title measure

/**
 * The home recent-reviews list. Server data and the PR title map cross
 * the boundary as props; one set of columns drives the card and table.
 */
export function HomeRecentRuns({
  slug,
  runs,
  prTitles,
}: {
  slug: string;
  runs: TenantRunsResponse["runs"];
  prTitles: Record<string, string>;
}) {
  return (
    <FeedList
      rows={runs}
      rowKey={(run) => run.id}
      columns={[
        {
          key: "pr",
          header: "PR",
          render: (run, _index, layout) => {
            const key = `${run.owner}/${run.repo}#${run.pr_number}`;
            const title = prTitles[key] || key;
            return (
              <>
                <Link
                  href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                  className={
                    layout === "desktop" ? desktopTitle : "hover:underline"
                  }
                >
                  {title}
                </Link>
                <span className="font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">{key}</span>
              </>
            );
          },
        },
        {
          key: "status",
          header: "Status",
          render: (run) => <RunStatusBadge status={run.status} audience="tenant" />,
        },
        {
          key: "cost",
          header: "Cost",
          className: "text-right font-mono",
          headerClassName: "text-right",
          render: (run) => fmtUSD(run.cost_usd),
        },
        {
          key: "duration",
          header: "Duration",
          className: "text-right font-mono",
          headerClassName: "text-right",
          render: (run) => {
            const ms = runDurationMs(run);
            return ms != null ? fmtDuration(ms) : "-";
          },
        },
        {
          key: "started",
          header: "Started / waited",
          className: "whitespace-nowrap",
          render: (run) => {
            const start = runStartTime(run);
            return start ? (
              <LocalTime iso={start} />
            ) : (
              <span className="text-muted-foreground">—</span>
            );
          },
        },
      ]}
    />
  );
}
