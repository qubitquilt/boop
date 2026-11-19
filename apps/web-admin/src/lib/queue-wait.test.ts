import { describe, expect, test } from "bun:test";

import { RUN_STATUS_SUBLINES } from "@boop/ui";

import {
  LONG_WAIT_MS,
  NO_RUNNER_LABEL,
  QUEUE_FEED_LIMIT,
  QUEUE_ROW_LIMIT,
  isLongWait,
  parkReason,
  queueEmptyCopy,
  queueSortKey,
  queueStateLabel,
  runningForCell,
  runningForMs,
  waitBehind,
  waitCell,
  waitedMs,
  type QueueRun,
} from "./queue-wait";

const NOW = new Date("2026-11-18T12:00:00Z").getTime();

function run(patch: Partial<QueueRun> = {}): QueueRun {
  return {
    id: "boop-acme-repo-1-abc1234",
    owner: "acme",
    repo: "repo",
    pr_number: 12,
    commit_sha: "abc1234",
    review_number: 1,
    installation_id: 1,
    status: "queued",
    enqueued_at: "2026-11-18T11:40:00Z",
    created_at: "2026-11-18T11:40:00Z",
    updated_at: "2026-11-18T11:40:00Z",
    ...patch,
  };
}

describe("queue wait timing", () => {
  test("waited is measured from enqueued_at, never from started_at or created_at", () => {
    const r = run({
      enqueued_at: "2026-11-18T11:00:00Z",
      started_at: "2026-11-18T11:55:00Z",
      created_at: "2026-11-18T11:59:00Z",
    });
    expect(waitedMs(r, NOW)).toBe(60 * 60 * 1000);
  });

  test("a queued run with no enqueued_at has no wait, not a zero wait", () => {
    expect(waitedMs(run({ enqueued_at: undefined }), NOW)).toBe(null);
    expect(waitCell(run({ enqueued_at: undefined }), NOW)).toBe(null);
  });

  test("a malformed enqueue stamp is no wait", () => {
    expect(waitedMs(run({ enqueued_at: "not-a-date" }), NOW)).toBe(null);
  });

  test("running for is measured from the real start, not the enqueue", () => {
    const r = run({
      status: "running",
      enqueued_at: "2026-11-18T10:00:00Z",
      started_at: "2026-11-18T11:55:00Z",
    });
    expect(runningForMs(r, NOW)).toBe(5 * 60 * 1000);
    expect(runningForMs(run({ started_at: undefined }), NOW)).toBe(null);
  });

  test("a future stamp is clamped to zero, not a negative age", () => {
    expect(waitedMs(run({ enqueued_at: "2026-11-18T12:30:00Z" }), NOW)).toBe(0);
  });

  test("the wait cell is long only past the cap; a future instant renders nothing", () => {
    expect(isLongWait(null)).toBe(false);
    expect(isLongWait(LONG_WAIT_MS - 1)).toBe(false);
    expect(isLongWait(LONG_WAIT_MS)).toBe(true);
    expect(waitCell(run(), null)).toBe(null);
    expect(waitCell(run({ enqueued_at: "2026-11-18T11:40:00Z" }), NOW)?.long).toBe(false);
    expect(waitCell(run({ enqueued_at: "2026-11-18T11:00:00Z" }), NOW)?.long).toBe(true);
  });

  test("a running-for cell is never coloured, however long the run", () => {
    expect(runningForCell(run({ started_at: "2026-11-18T02:00:00Z" }), NOW)).toBe("600m 0s");
    expect(runningForCell(run({ started_at: undefined }), NOW)).toBe(null);
  });

  test("the oldest wait sorts first and stamp-less rows sort last", () => {
    const oldest = run({ id: "oldest", enqueued_at: "2026-11-18T10:00:00Z" });
    const newest = run({ id: "newest", enqueued_at: "2026-11-18T11:55:00Z" });
    const unknown = run({ id: "unknown", enqueued_at: undefined });
    const ordered = [unknown, newest, oldest].sort(
      (a, b) => queueSortKey("queued", b, NOW) - queueSortKey("queued", a, NOW),
    );
    expect(JSON.stringify(ordered.map((r) => r.id))).toBe(
      JSON.stringify(["oldest", "newest", "unknown"]),
    );
  });

  test("a running section sorts on its start, not its enqueue", () => {
    const r = run({
      status: "running",
      enqueued_at: "2026-11-18T11:00:00Z",
      started_at: "2026-11-18T11:55:00Z",
    });
    expect(queueSortKey("running", r, NOW)).toBe(5 * 60 * 1000);
    expect(queueSortKey("queued", r, NOW)).toBe(60 * 60 * 1000);
  });
});

describe("queue copy", () => {
  test("the wait-behind text names the repository whose Lease is held", () => {
    expect(waitBehind(run())).toBe("for a free slot in acme/repo");
  });

  test("the park reason is the shared operator subline", () => {
    expect(parkReason()).toBe(RUN_STATUS_SUBLINES.parked);
  });

  test("the state word is No runner, never Unroutable", () => {
    expect(queueStateLabel("queued")).toBe("Queued");
    expect(queueStateLabel("parked")).toBe("Parked");
    expect(queueStateLabel("unroutable")).toBe(NO_RUNNER_LABEL);
    expect(queueStateLabel("unroutable").includes("Unroutable")).toBe(false);
  });

  test("every empty state names its filter and what the view would show", () => {
    for (const section of ["queued", "parked", "running"] as const) {
      const copy = queueEmptyCopy(section);
      expect(copy.description.includes(`${section} filter`)).toBe(true);
      expect(copy.description.length > 40).toBe(true);
    }
  });
});

describe("queue bounds", () => {
  test("the view is bounded: a bounded feed and a smaller display cap", () => {
    expect(QUEUE_FEED_LIMIT <= 200).toBe(true);
    expect(QUEUE_ROW_LIMIT < QUEUE_FEED_LIMIT).toBe(true);
  });
});
