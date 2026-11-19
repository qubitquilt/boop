import { adminRunsList } from "@boop/api-client/admin";

import { adminApi } from "../../lib/admin-api";
import { readQueueSection } from "../../lib/queue-feed";
import type { QueueSection } from "../../lib/queue-wait";
import { QueueView } from "./queue-view";

// BOOP-541: the operator queue. Its own route beside Runs because it
// asks a different question: what is the platform doing now, and
// what is stuck. It reads the receiver's cross-tenant runs feed — a
// projection the receiver writes — never the orchestrator's system
// tables. Each live state is one bounded read; a failed section stays
// failed beside the sections that loaded, so partial results are
// explicit rather than an empty page.

export const metadata = { title: "Queue" };
export const dynamic = "force-dynamic";

const SECTIONS: QueueSection[] = ["queued", "parked", "running"];

export default async function QueuePage() {
  const api = await adminApi();
  const readPage = (query: string) => adminRunsList(api, query);
  const [queued, parked, running] = await Promise.all(
    SECTIONS.map((section) => readQueueSection(readPage, section)),
  );
  return <QueueView queued={queued} parked={parked} running={running} />;
}
