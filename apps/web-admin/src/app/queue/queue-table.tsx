"use client";

import Link from "next/link";
import {
  Badge,
  ProfileBadge,
  RunStatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@boop/ui";
import type { RunStatusBadgeStatus } from "@boop/ui";

import {
  NO_RUNNER_LABEL,
  parkReason,
  queueStateLabel,
  runningForCell,
  waitBehind,
  waitCell,
  type QueueRun,
  type QueueSection,
} from "../../lib/queue-wait";

// BOOP-541: the queue table is a real table on every width, never a
// card list on mobile. It is `table-fixed` with percentage tracks and
// wrapping cells, so it fits the card at 320px and the scroll container
// the Table primitive carries never has to scroll. "Waited" is the
// only coloured cell; "running for" is deliberately inert.

const HEAD =
  "h-9 px-2 align-top text-[length:var(--boop-font-size-2xs)] font-medium uppercase tracking-[0.07em] text-muted-foreground whitespace-normal";
const CELL =
  "px-2 py-2.5 align-top text-[length:var(--boop-font-size-sm)] whitespace-normal break-words";
const MUTED = "text-muted-foreground";
const AMBER = "font-semibold text-tier-followup";
const LINK = "font-medium text-primary underline-offset-4 hover:underline";
const DASH = "text-muted-foreground";

/** Track widths per section, summing to 100%, so long repo paths wrap in place. */
const WAITING_WIDTHS = ["14%", "13%", "13%", "14%", "24%", "22%"];
const RUNNING_WIDTHS = ["15%", "13%", "15%", "16%", "28%", "13%"];

function reasonFor(section: QueueSection, run: QueueRun): string {
  switch (section) {
    case "queued":
      return waitBehind(run);
    case "parked":
      return parkReason();
    case "running":
      return "";
  }
}

function StateCell({ run }: { run: QueueRun }) {
  if (queueStateLabel(run.status) === NO_RUNNER_LABEL) {
    return (
      <Badge variant="outline" className="rounded-sm px-1.5 py-0 font-medium">
        {NO_RUNNER_LABEL}
      </Badge>
    );
  }
  return <RunStatusBadge status={run.status as RunStatusBadgeStatus} />;
}

export type QueueTableProps = {
  section: QueueSection;
  runs: QueueRun[];
  /** Mounted clock, null during SSR; wait ages render once it ticks. */
  now: number | null;
};

export function QueueTable({ section, runs, now }: QueueTableProps) {
  const isRunning = section === "running";
  const reasonHeader = section === "parked" ? "Park reason" : "Waits behind";
  const widths = isRunning ? RUNNING_WIDTHS : WAITING_WIDTHS;

  return (
    <Table
      className="table-fixed"
      data-testid={`queue-table-${section}`}
      aria-label={`${section} runs`}
    >
      <colgroup>
        {widths.map((width, i) => (
          <col key={i} style={{ width }} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow className="bg-muted hover:bg-muted">
          <TableHead className={HEAD} scope="col">
            {isRunning ? "Running for" : "Waited"}
          </TableHead>
          <TableHead className={HEAD} scope="col">
            State
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Profile
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Tenant
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Repo / PR
          </TableHead>
          <TableHead className={HEAD} scope="col">
            {isRunning ? "Run" : reasonHeader}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => {
          const wait = isRunning ? null : waitCell(run, now);
          const running = isRunning ? runningForCell(run, now) : null;
          const runHref = `/runs/${encodeURIComponent(run.id)}`;
          return (
            <TableRow
              key={run.id}
              data-boop-touch
              data-testid={`queue-row-${run.id}`}
            >
              {isRunning ? (
                <TableCell
                  className={`${CELL} ${MUTED} tabular-nums`}
                  data-testid={`queue-running-for-${run.id}`}
                >
                  {running ?? <span className={DASH}>&mdash;</span>}
                </TableCell>
              ) : (
                <TableCell
                  className={`${CELL} tabular-nums`}
                  data-testid={`queue-wait-${run.id}`}
                >
                  {wait ? (
                    <span className={wait.long ? AMBER : undefined}>{wait.text}</span>
                  ) : (
                    <span className={DASH}>&mdash;</span>
                  )}
                </TableCell>
              )}
              <TableCell className={CELL} data-testid={`queue-state-${run.id}`}>
                <StateCell run={run} />
              </TableCell>
              <TableCell className={CELL}>
                <ProfileBadge profile={run.facet ?? "review"} />
              </TableCell>
              <TableCell className={CELL}>
                {run.tenant_id ? (
                  <Link href={`/tenants/${encodeURIComponent(run.tenant_id)}`} className={LINK}>
                    {run.tenant_id}
                  </Link>
                ) : (
                  <span className={MUTED}>legacy</span>
                )}
              </TableCell>
              <TableCell className={CELL}>
                <Link href={runHref} className={`${LINK} block`} data-boop-break>
                  {run.owner}/{run.repo}#{run.pr_number}
                </Link>
                <a
                  href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  data-boop-break
                >
                  GitHub ↗
                </a>
              </TableCell>
              {isRunning ? (
                <TableCell className={CELL}>
                  <Link href={runHref} className={LINK}>
                    Open run
                  </Link>
                </TableCell>
              ) : (
                <TableCell className={`${CELL} ${MUTED}`} data-testid={`queue-reason-${run.id}`}>
                  <span className="block">{reasonFor(section, run)}</span>
                  <Link href={runHref} className={`${LINK} mt-1 inline-block text-xs`}>
                    Open run
                  </Link>
                </TableCell>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
