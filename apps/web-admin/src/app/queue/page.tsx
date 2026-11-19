import { adminRunsList } from "@boop/api-client/admin";

import { adminApi } from "../../lib/admin-api";
import {
  QUEUE_FEED_LIMIT,
  QUEUE_ROW_LIMIT,
  queueSortKey,
  type QueueSection,
} from "../../lib/queue-wait";
import { QueueView, type QueueSectionData } from "./queue-view";

// BOOP-541: the operator queue. Its own route beside Runs because it
// asks a different question: what is the platform doing now, and what
// is stuck. It reads the receiver's cross-tenant runs feed — a
// projection the receiver writes — never the orchestrator's system
// tables. Each live state is one bounded read; a failed section stays
// failed beside the sections that loaded, so partial results are
// explicit rather than an empty page.

export const metadata = { title: "Queue" };
export const dynamic = "force-dynamic";

const SECTIONS: QueueSection[] = ["queued", "parked", "running"];

/**
 * One bounded read per live state. The feed is newest-first by
 * COALESCE(started_at, enqueued_at); the queue sorts that bounded read
 * by wait descending so the oldest wait is the first row, then caps it
 * at the display limit. The sort timestamp is captured once so every
 * row is measured against the same instant.
 */
async function readSection(
  api: Awaited<ReturnType<typeof adminApi>>,
  section: QueueSection,
): Promise<QueueSectionData> {
  try {
    const page = await adminRunsList(api, `status=${section}&limit=${QUEUE_FEED_LIMIT}`);
    const now = Date.now();
    const runs = page.runs
      .filter((run) => run.status === section)
      .sort((a, b) => queueSortKey(section, b, now) - queueSortKey(section, a, now))
      .slice(0, QUEUE_ROW_LIMIT);
    return { runs, error: null };
  } catch (err) {
    return { runs: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export default async function QueuePage() {
  const api = await adminApi();
  const [queued, parked, running] = await Promise.all(
    SECTIONS.map((section) => readSection(api, section)),
  );
  return <QueueView queued={queued} parked={parked} running={running} />;
}
