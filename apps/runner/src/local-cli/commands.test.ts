import assert from "node:assert/strict";
import test from "node:test";

import { applyOverrides, rerunOverrides } from "./commands.ts";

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

test("the next run applies the queued overrides to its settings", () => {
  const settings = {
    model: "openrouter/auto",
    mode: "local" as const,
    rerun: null,
  };
  const next = applyOverrides(
    settings,
    rerunOverrides(
      { model: "openrouter/test", mode: "runner-clone", rerunMode: "full" },
      settings,
    ),
  );
  assert.deepEqual(next, {
    model: "openrouter/test",
    mode: "runner-clone",
    rerun: "full",
  });
});

test("a resume rerun clears the flag on the next run's settings", () => {
  const settings = {
    model: "openrouter/auto",
    mode: "local" as const,
    rerun: "full" as const,
  };
  const next = applyOverrides(
    settings,
    rerunOverrides({ rerunMode: "resume" }, settings),
  );
  assert.equal(next.rerun, null);
  assert.equal(next.model, "openrouter/auto");
});

test("overrides that name no setting leave the next run alone", () => {
  const settings = {
    model: "openrouter/auto",
    mode: "local" as const,
    rerun: null,
  };
  assert.deepEqual(applyOverrides(settings, {}), settings);
});
