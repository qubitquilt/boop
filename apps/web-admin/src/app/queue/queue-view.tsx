"use client";

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, EmptyState, Surface, SurfaceHeaderTitle } from "@boop/ui";

import type { QueueSectionData } from "../../lib/queue-feed";
import { LONG_WAIT_MS, QUEUE_ROW_LIMIT, queueEmptyCopy, type QueueSection } from "../../lib/queue-wait";
import { useNow } from "../../lib/use-now";
import { QueueTable } from "./queue-table";

// BOOP-541: the operator queue. Three bounded reads of the receiver's
// runs feed, each its own section. Queued leads because "what is
// waiting" is the question; parked is separate so its reason is never
// confused with a free-slot wait; running sits last as the contrast
// that makes the Waited column mean something.

export type QueueViewProps = {
  queued: QueueSectionData;
  parked: QueueSectionData;
  running: QueueSectionData;
};

const SUBTITLES: Record<QueueSection, string> = {
  queued: `Longest waits first, bounded to ${QUEUE_ROW_LIMIT} rows. Waited turns amber at ${LONG_WAIT_MS / 60000} minutes, never red.`,
  parked: `Waiting for an event, bounded to ${QUEUE_ROW_LIMIT} rows. Each row carries its park reason.`,
  running: `Jobs in flight. Running for is not a wait and is never coloured.`,
};

function QueueSectionSurface({
  section,
  data,
  now,
}: {
  section: QueueSection;
  data: QueueSectionData;
  now: number | null;
}) {
  const title = section.charAt(0).toUpperCase() + section.slice(1);
  const empty = queueEmptyCopy(section);
  return (
    <Surface
      data-testid={`queue-section-${section}`}
      header={
        <SurfaceHeaderTitle
          title={title}
          subtitle={data.error ? `Failed to load: ${data.error}` : SUBTITLES[section]}
        />
      }
    >
      {data.error ? (
        <p className="m-0 mb-3 text-sm text-tier-blocking">{`The ${section} feed could not be read: ${data.error}`}</p>
      ) : null}
      {data.runs.length === 0 && !data.error ? (
        <EmptyState title={empty.title} description={empty.description} />
      ) : (
        <QueueTable section={section} runs={data.runs} now={now} />
      )}
    </Surface>
  );
}

export function QueueView({ queued, parked, running }: QueueViewProps) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  // One mounted clock for every cell, so all rows are measured at the
  // same instant and SSR agrees with the first client render.
  const now = useNow();

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        startRefresh(() => router.refresh());
      }
    }, 10_000);
    return () => window.clearInterval(id);
  }, [router]);

  return (
    <div className="flex flex-col gap-6 p-[var(--boop-gutter)]" data-testid="queue-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        {/* The topbar owns the page's single h1. This is the lead copy. */}
        <p className="m-0 max-w-[720px] text-[length:var(--boop-font-size-sm)] text-muted-foreground">
          What is waiting, for which tenant, and how long it has waited. Waits come from the
          receiver&apos;s runs feed and are measured from enqueue time, not from the run row&apos;s
          start. Auto-refreshes every 10 seconds.
        </p>
        <Button
          variant="secondary"
          size="sm"
          loading={refreshing}
          loadingLabel="Refreshing…"
          onClick={() => startRefresh(() => router.refresh())}
        >
          Refresh
        </Button>
      </div>

      <QueueSectionSurface section="queued" data={queued} now={now} />
      <QueueSectionSurface section="parked" data={parked} now={now} />
      <QueueSectionSurface section="running" data={running} now={now} />
    </div>
  );
}
