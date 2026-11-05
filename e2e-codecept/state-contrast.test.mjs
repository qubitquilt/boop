import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs with the e2e preflight tests, where Chromium is already required.
// A nonzero exit alone cannot prove that the focus check ran.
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
  // not the first one it read.
  assert.match(
    result.stdout,
    /^default MEASURED FAIL #case-4: 1\.57:1 \(need 4\.5\) across \d{3,} rendered pixels \(worst\), 4\.48:1 \(best\)/m,
  );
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
