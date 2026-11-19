import {
  QUEUE_FEED_PAGES,
  queueFeedQuery,
  selectQueueRows,
  type QueueRun,
  type QueueSection,
} from "./queue-wait";

/**
 * BOOP-541: the queue's bounded reads. The receiver feed is newest-first,
 * so taking one page would put the oldest waits beyond the cut and then
 * sort only the survivors. The reader walks up to QUEUE_FEED_PAGES pages
 * to gather older rows before `selectQueueRows` picks the longest waits.
 *
 * A failed section returns its own error and empty rows; the other two
 * sections still resolve, so one broken feed cannot blank the page.
 */

export type QueueSectionData = {
  runs: QueueRun[];
  error: string | null;
};

export type QueueFeedPage = {
  runs: QueueRun[];
  next_cursor?: string | null;
};

export type QueueFeedReader = (query: string) => Promise<QueueFeedPage>;

export async function readQueueSection(
  readPage: QueueFeedReader,
  section: QueueSection,
  now: number = Date.now(),
): Promise<QueueSectionData> {
  try {
    const collected: QueueRun[] = [];
    let cursor = "";
    for (let page = 0; page < QUEUE_FEED_PAGES; page++) {
      const result = await readPage(queueFeedQuery(section, cursor));
      collected.push(...result.runs);
      if (!result.next_cursor) break;
      cursor = result.next_cursor;
    }
    return { runs: selectQueueRows(collected, section, now), error: null };
  } catch (err) {
    return { runs: [], error: err instanceof Error ? err.message : String(err) };
  }
}
