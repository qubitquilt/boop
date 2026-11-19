"use client";

import Link from "next/link";
import {
  Badge,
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

/** The widths sum to 100: a fixed grid, so long repo paths wrap in place. */
const TRACK_WIDTHS = ["16%", "16%", "13%", "14%", "26%", "15%"];

function reasonFor(section: QueueSection, run: QueueRun): string {
  switch (section) {
    case "queued":
      return waitBehind(run);
    case "parked":
      return parkReason();
    case "running":
      // A running Job is not waiting behind anything. Leaving the cell
      // blank would hide why the column exists; saying so keeps the two
      // columns distinct without inventing a state.
      return "not waiting; the Job is running";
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
  const reasonHeader =
    section === "parked" ? "Park reason" : section === "queued" ? "Waits behind" : "Waiting on";

  return (
    <Table
      className="table-fixed"
      data-testid={`queue-table-${section}`}
      aria-label={`${section} runs`}
    >
      <colgroup>
        {TRACK_WIDTHS.map((width, i) => (
          <col key={i} style={{ width }} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow className="bg-muted hover:bg-muted">
          <TableHead className={HEAD} scope="col">
            Waited
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Running for
          </TableHead>
          <TableHead className={HEAD} scope="col">
            State
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Tenant
          </TableHead>
          <TableHead className={HEAD} scope="col">
            Repo / PR
          </TableHead>
          <TableHead className={HEAD} scope="col">
            {reasonHeader}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => {
          const wait = section === "running" ? null : waitCell(run, now);
          const running = section === "running" ? runningForCell(run, now) : null;
          return (
            <TableRow
              key={run.id}
              data-boop-touch
              data-testid={`queue-row-${run.id}`}
            >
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
              <TableCell
                className={`${CELL} ${MUTED} tabular-nums`}
                data-testid={`queue-running-for-${run.id}`}
              >
                {running ?? <span className={DASH}>&mdash;</span>}
              </TableCell>
              <TableCell className={CELL} data-testid={`queue-state-${run.id}`}>
                <StateCell run={run} />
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
                <span data-boop-break className="block">
                  {run.owner}/{run.repo}
                </span>
                <a
                  href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
                  target="_blank"
                  rel="noreferrer"
                  className={LINK}
                  data-boop-break
                >
                  #{run.pr_number}
                </a>
              </TableCell>
              <TableCell className={`${CELL} ${MUTED}`} data-testid={`queue-reason-${run.id}`}>
                {reasonFor(section, run)}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
