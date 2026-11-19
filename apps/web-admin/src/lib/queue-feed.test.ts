import { describe, expect, test } from "bun:test";

import { readQueueSection, type QueueFeedPage } from "./queue-feed";
import { QUEUE_FEED_PAGES, QUEUE_ROW_LIMIT, type QueueRun } from "./queue-wait";

const NOW = new Date("2026-11-18T12:00:00Z").getTime();

function run(patch: Partial<QueueRun>): QueueRun {
  return {
    id: "run-1",
    owner: "acme",
    repo: "repo",
    pr_number: 1,
    anchor_type: "pr",
    anchor_ref: "1",
    commit_sha: "abc1234",
    review_number: 1,
    installation_id: 1,
    status: "queued",
    enqueued_at: "2026-11-18T11:00:00Z",
    created_at: "2026-11-18T11:00:00Z",
    updated_at: "2026-11-18T11:00:00Z",
    ...patch,
  };
}

/** A fake feed of newest-first pages, recording every query the reader sent. */
function pagedFeed(pages: QueueRun[][], { endless = false } = {}) {
  const queries: string[] = [];
  let index = 0;
  return {
    queries,
    read: async (query: string): Promise<QueueFeedPage> => {
      queries.push(query);
      const rows = pages[index] ?? [];
      index += 1;
      const more = endless || index < pages.length;
      return { runs: rows, next_cursor: more ? `cursor-${index}` : undefined };
    },
  };
}

describe("queue feed reading", () => {
  test("the oldest wait in a later feed page is still found before the display cap", async () => {
    // 201 queued runs, oldest first in the array; the receiver serves the
    // newest 200 on page one, so the longest wait is only on page two.
    const all = Array.from({ length: 201 }, (_, i) => {
      const stamp = new Date(NOW - (200 - i) * 60_000).toISOString();
      return run({ id: `run-${i}`, enqueued_at: stamp });
    });
    const feed = pagedFeed([all.slice(1).reverse(), all.slice(0, 1)]);

    const section = await readQueueSection(feed.read, "queued", NOW);

    expect(section.error).toBe(null);
    expect(feed.queries.length).toBe(2);
    expect(feed.queries[1]?.includes("cursor=cursor-1")).toBe(true);
    expect(section.runs[0]?.id).toBe("run-0");
    expect(section.runs.length).toBe(QUEUE_ROW_LIMIT);
  });

  test("a feed that ends stops immediately; a cursor chain is capped", async () => {
    const onePage = pagedFeed([[run({ id: "only" })]]);
    await readQueueSection(onePage.read, "queued", NOW);
    expect(onePage.queries.length).toBe(1);

    const endless = pagedFeed([], { endless: true });
    await readQueueSection(endless.read, "queued", NOW);
    expect(endless.queries.length).toBe(QUEUE_FEED_PAGES);
  });

  test("one failed section returns its error while another still has rows", async () => {
    const failing = await readQueueSection(
      async () => {
        throw new Error("mock receiver: injected queued failure");
      },
      "queued",
      NOW,
    );
    const feed = pagedFeed([[run({ id: "parked-1", status: "parked" })]]);
    const parked = await readQueueSection(feed.read, "parked", NOW);

    expect(failing.runs.length).toBe(0);
    expect(failing.error).toBe("mock receiver: injected queued failure");
    expect(parked.error).toBe(null);
    expect(parked.runs[0]?.id).toBe("parked-1");
  });
});
