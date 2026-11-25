import assert from "node:assert/strict";
import test from "node:test";

import { commandLineArgs, parseArgs } from "./review.ts";

test("commandLineArgs keeps source script arguments and compiled arguments", () => {
  assert.deepEqual(
    commandLineArgs(["bun", "/repo/apps/runner/scripts/review.ts", "owner/repo#1"]),
    ["owner/repo#1"],
  );
  assert.deepEqual(
    commandLineArgs(["/usr/local/bin/boop-review", "owner/repo#1"]),
    ["owner/repo#1"],
  );
});

test("parseArgs understands local review flags and commands", () => {
  const args = parseArgs([
    "owner/repo#42",
    "--model",
    "openrouter/test",
    "--no-tui",
    "--verbose",
    "--preview",
  ]);
  assert.equal(args.prArg, "owner/repo#42");
  assert.equal(args.model, "openrouter/test");
  assert.equal(args.noTui, true);
  assert.equal(args.verbose, true);
  assert.equal(args.preview, true);
  assert.equal(args.command, null);

  assert.equal(parseArgs(["doctor"]).command, "doctor");
  assert.equal(parseArgs(["self-check"]).command, "self-check");
});
