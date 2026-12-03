import assert from "node:assert/strict";
import test from "node:test";

import { commandLineArgs, isEntryPathArg, parseArgs } from "./review.ts";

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

test("commandLineArgs drops the compiled entry path Bun puts in argv", () => {
  // Bun's compiled executable has shipped both shapes: the first user
  // argument at argv[1], and the embedded entry path at argv[1].
  assert.deepEqual(
    commandLineArgs([
      "/usr/local/bin/boop-review",
      "compiled://root/boop-review",
      "owner/repo#1",
    ]),
    ["owner/repo#1"],
  );
  assert.deepEqual(
    commandLineArgs([
      "/usr/local/bin/boop-review",
      "/$bunfs/root/boop-review",
      "owner/repo#1",
    ]),
    ["owner/repo#1"],
  );
  assert.deepEqual(
    commandLineArgs(["/usr/local/bin/boop-review", "compiled://root/boop-review"]),
    [],
  );
});

test("the compiled entry path is recognised without a resolved script path", () => {
  // A compiled binary cannot always resolve its own entry path. The
  // compiled shapes are recognised anyway, so the entry never lands
  // in the PR argument.
  assert.equal(isEntryPathArg("compiled://root/boop-review", null), true);
  assert.equal(isEntryPathArg("/$bunfs/root/boop-review", null), true);
  assert.equal(isEntryPathArg("owner/repo#1", null), false);
});

test("the script path is recognised as the entry when it resolves", () => {
  assert.equal(
    isEntryPathArg(
      "/repo/apps/runner/scripts/review",
      "/repo/apps/runner/scripts/review",
    ),
    true,
  );
  assert.equal(isEntryPathArg("/repo/apps/runner/scripts/review", null), false);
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

  const explicitReview = parseArgs(["review", "owner/repo#42", "--model", "openrouter/test"]);
  assert.equal(explicitReview.prArg, "owner/repo#42");
  assert.equal(explicitReview.model, "openrouter/test");
  assert.equal(parseArgs(["review"]).prArg, null);
  // A later "review" is not treated as the initial subcommand.
  assert.equal(parseArgs(["owner/repo#1", "review"]).prArg, "review");
  assert.equal(parseArgs(["doctor"]).command, "doctor");
  assert.equal(parseArgs(["self-check"]).command, "self-check");
  const prompt = parseArgs(["prompt", "owner/repo#42", "--include", "all"]);
  assert.equal(prompt.command, "prompt");
  assert.equal(prompt.prArg, "owner/repo#42");
  assert.equal(prompt.include, "all");
  assert.equal(parseArgs(["prompt", "owner/repo#42", "--all"]).include, "all");
});
