// Drift test for gen-flag-keys.ts (BOOP-354).
//
// The admin settings surface returns the runner's known flag
// keys so a mis-typed key is visible instead of silently dead.
// The generated Go file must match RUNNER_FEATURE_FLAG_KEYS; a
// flag added in flags.ts without regenerating leaves the admin
// UI warning against a stale list. This re-renders from the
// source and compares the committed bytes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_FEATURE_FLAG_KEYS } from "../src/lib/flags.ts";
import { renderFlagKeysGo } from "./gen-flag-keys.ts";

const GO_OUT = join(
  import.meta.dirname,
  "..",
  "..",
  "receiver",
  "internal",
  "webhook",
  "flagkeys_gen.go",
);

test("flagkeys_gen.go matches RUNNER_FEATURE_FLAG_KEYS", () => {
  const committed = readFileSync(GO_OUT, "utf8");
  assert.equal(
    committed,
    renderFlagKeysGo(RUNNER_FEATURE_FLAG_KEYS),
    "flagkeys_gen.go drifted from flags.ts — regenerate via `cd apps/runner && bun scripts/gen-flag-keys.ts`",
  );
});
