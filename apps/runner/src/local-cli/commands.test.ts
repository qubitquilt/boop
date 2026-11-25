import assert from "node:assert/strict";
import test from "node:test";

import { rerunOverrides } from "./commands.ts";

test("a queued rerun carries the palette's model and mode into the next run", () => {
  const overrides = rerunOverrides(
    { model: "openrouter/test", mode: "runner-clone", rerunMode: "full" },
    { model: "openrouter/auto", mode: "local" },
  );
  assert.deepEqual(overrides, {
    model: "openrouter/test",
    mode: "runner-clone",
    rerun: "full",
  });
});

test("a queued rerun keeps the current settings the palette did not touch", () => {
  const overrides = rerunOverrides(
    { rerunMode: "partial" },
    { model: "openrouter/auto", mode: "local" },
  );
  assert.deepEqual(overrides, {
    model: "openrouter/auto",
    mode: "local",
    rerun: "partial",
  });
});

test("a resume request clears the rerun flag", () => {
  const overrides = rerunOverrides({ rerunMode: "resume" }, {});
  assert.equal(overrides.rerun, null);
  assert.equal(overrides.model, undefined);
});
