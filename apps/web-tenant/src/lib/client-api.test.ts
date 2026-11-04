// BOOP-479 review O2: the server-rendered list rows need a timestamp
// format that does not depend on the runtime's locale or time zone.
// fmtDateTimeUTC is the deterministic snapshot LocalTime renders until
// hydration.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { fmtDateTimeUTC } from "@/lib/client-api";

test("fmtDateTimeUTC formats in UTC with a pinned locale", () => {
  // The glue between date and time differs across ICU builds (bun
  // renders "Sep 1 at 11:30 PM", Node and Chromium "Sep 1, 11:30
  // PM"), so the assertion pins the UTC clock, not the punctuation.
  assert.match(fmtDateTimeUTC("2026-09-01T23:30:00Z"), /Sep 1.*11:30/);
  assert.match(fmtDateTimeUTC("2026-09-02T00:15:00Z"), /Sep 2.*12:15/);
});
