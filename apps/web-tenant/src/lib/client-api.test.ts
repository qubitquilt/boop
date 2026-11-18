// BOOP-479 review O2: the server-rendered list rows need a timestamp
// format that does not depend on the runtime's locale or time zone.
// fmtDateTimeUTC is the deterministic snapshot LocalTime renders until
// hydration.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { fmtDateTimeUTC, runDurationMs } from "@/lib/client-api";

test("fmtDateTimeUTC formats in UTC with a pinned locale", () => {
  // The glue between date and time differs across ICU builds (bun
  // renders "Sep 1 at 11:30 PM", Node and Chromium "Sep 1, 11:30
  // PM"), so the assertion pins the UTC clock, not the punctuation.
  assert.match(fmtDateTimeUTC("2026-09-01T23:30:00Z"), /Sep 1.*11:30/);
  assert.match(fmtDateTimeUTC("2026-09-02T00:15:00Z"), /Sep 2.*12:15/);
});

// A queued run that reaches a terminal status without ever running has
// an end and an enqueue time but no start. Its queue wait must not be
// reported as execution duration; only a real started_at counts.
test("runDurationMs needs a real start, not the enqueue time", () => {
  const enqueuedAt = "2026-07-01T11:00:00Z";
  const endedAt = "2026-07-01T12:00:00Z";

  const queuedTerminal = { enqueued_at: enqueuedAt, ended_at: endedAt };
  assert.equal(runDurationMs(queuedTerminal), null);

  const started = {
    started_at: "2026-07-01T11:30:00Z",
    enqueued_at: enqueuedAt,
    ended_at: endedAt,
  };
  assert.equal(runDurationMs(started), 30 * 60 * 1000);

  // A stamped duration still wins, even when only the enqueue time
  // is present. The receiver owns that number.
  const stamped = { enqueued_at: enqueuedAt, ended_at: endedAt, duration_ms: 42 };
  assert.equal(runDurationMs(stamped), 42);
});
