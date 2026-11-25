// Bun-only smoke test for the OpenTUI local-review view.
//
// The Node test suite cannot load OpenTUI's native renderer. This
// script uses OpenTUI's in-memory test renderer instead, so CI proves
// the real view composes without taking over the terminal.

import assert from "node:assert/strict";
import { createTestRenderer } from "@opentui/core/testing";

import {
  applyStageEvent,
  initialProgressState,
  type ReviewMeta,
} from "../src/local-cli/progress.ts";
import { createTuiController } from "../src/local-cli/tui.ts";

const meta: ReviewMeta = {
  pr: "owner/repo#42",
  head: "abc123456789",
  base: "main",
  model: "openrouter/auto",
  files: 4,
};

const setup = await createTestRenderer({ width: 100, height: 30 });
const commands: string[] = [];
let cancelled = false;
const controller = await createTuiController(
  meta,
  async () => setup.renderer,
  (command) => {
    commands.push(command.type);
    return true;
  },
  () => {
    cancelled = true;
  },
);
const state = initialProgressState(meta, 1_000);
applyStageEvent(
  state,
  { id: "sniff", scope: "", status: "running", ended: false, attempts: 0 },
  1_100,
);
applyStageEvent(
  state,
  { id: "dispatch", scope: "sniff", status: "running", ended: false, attempts: 0 },
  1_200,
);
controller.update(state, 1_200);
await setup.renderOnce();

const frame = setup.captureCharFrame();
assert.match(frame, /BOOP REVIEW/);
assert.match(frame, /owner\/repo#42/);
assert.match(frame, /Review/);
assert.match(frame, /Dispatch/);

setup.mockInput.pressEnter();
await setup.renderOnce();
assert.ok((setup.captureCharFrame().match(/Dispatch/g) || []).length >= 2);

setup.mockInput.pressKey("k", { ctrl: true });
await setup.renderOnce();
assert.match(setup.captureCharFrame(), /Commands/);
await setup.mockInput.typeText("rerun review");
await setup.renderOnce();
assert.match(setup.captureCharFrame(), /Rerun review/);
setup.mockInput.pressEnter();
await setup.renderOnce();
assert.deepEqual(commands, ["rerun"]);

setup.mockInput.pressKey("k", { ctrl: true });
await setup.renderOnce();
await setup.mockInput.typeText("set model");
await setup.renderOnce();
setup.mockInput.pressEnter();
await setup.renderOnce();
await setup.mockInput.typeText("openrouter/test");
await setup.renderOnce();
setup.mockInput.pressEnter();
await setup.renderOnce();
assert.deepEqual(commands, ["rerun", "set-model"]);

controller.showFinal(["[review] approved · high confidence"]);
await setup.renderOnce();
const finalFrame = setup.captureCharFrame();
assert.match(finalFrame, /approved · high confidence/);
assert.match(finalFrame, /Enter exit/);
assert.doesNotMatch(finalFrame, /BOOP REVIEW/);

controller.notify("model openrouter/auto · mode local");
await setup.renderOnce();
assert.match(setup.captureCharFrame(), /model openrouter\/auto · mode local/);
const exited = controller.waitForExit();
setup.mockInput.pressEnter();
await exited;
assert.equal(cancelled, false);

setup.mockInput.pressKey("c", { ctrl: true });
await new Promise((resolve) => setTimeout(resolve, 10));
assert.equal(cancelled, true);

await controller.close();
console.log("OpenTUI smoke passed");
