import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs with the e2e preflight tests, where Chromium is already required.
// A nonzero exit alone cannot prove that the focus check ran.
//
// The log lines asserted below are the output contract of
// packages/ui/scripts/check-state-contrast.ts. Its header says so:
// rewording one of those lines breaks this test on purpose, because
// they are what a reviewer reads when a gate fails.
test("contrast negative control reports each failure and off-selector coverage", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/check-state-contrast.ts", "scripts/contrast-negative-control.html"],
    {
      cwd: fileURLToPath(new URL("../packages/ui/", import.meta.url)),
      encoding: "utf8",
      timeout: 60000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  for (const id of [1, 3, 6, 8]) {
    assert.match(result.stdout, new RegExp(`^default FAIL #case-${id}\\b`, "m"));
  }
  // The gradient fixture has two hand-computed ratios: the worst pixel
  // behind the text is 1.57:1 and the best is 4.48:1. Asserting both
  // proves the checker took the minimum over every rendered pixel and
  // not the first one it read. The pixel floor is a property of the
  // fixture: its text covers more than a hundred rendered pixels, so a
  // checker that sampled one or two could not produce that number.
  assert.match(
    result.stdout,
    /^default MEASURED FAIL #case-4: 1\.57:1 \(need 4\.5\) across \d{3,} rendered pixels \(worst\), 4\.48:1 \(best\)/m,
  );
  // The fixture header says case 2 (#767676 on #fff, 4.54:1) and case
  // 5 (an icon, 3:1) must pass. Asserting the failures alone would let
  // a checker that over-fails stay green, so the passes are asserted
  // too: no state may report them as a failure, and the resting state
  // must still count three passing text nodes.
  assert.doesNotMatch(result.stdout, /FAIL #case-(2|5)\b/);
  assert.match(result.stdout, /^default: 3 text nodes passed, 4 failed, 1 incomplete$/m);
  assert.match(result.stdout, /^focus\[\d+\] indicator visible button#case-2:/m);
  assert.match(
    result.stdout,
    /^focus\[\d+\] FAIL button#case-9: no visible focus style changed from rest/m,
  );
  assert.match(
    result.stdout,
    /^focus\[unmatched\] SKIPPED: div#case-10 \(outside audit selector\)/m,
  );
  assert.match(result.stdout, /1 off-selector keyboard stops skipped/);
});
