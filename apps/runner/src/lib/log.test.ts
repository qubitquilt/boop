import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { makeLogger } from "./log.ts";

const ctx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: "42",
  prHeadSha: "87bcc09abcdef0123456789abcdef0123456789",
};

function capture(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    write: (line) => {
      lines.push(line);
    },
  };
}

test("makeLogger.log emits INFO line with pr/sha stamped", () => {
  const { lines, write } = capture();
  const { log } = makeLogger(ctx, write);
  log("clone", "starting", { foo: "bar" });

  assert.equal(lines.length, 1);
  const obj = JSON.parse(lines[0]!.trim());
  assert.equal(obj.level, "INFO");
  assert.equal(obj.stage, "clone");
  assert.equal(obj.msg, "starting");
  assert.equal(obj.pr, "qubitquilt/boop#42");
  assert.equal(obj.sha, "87bcc09abcdef0123456789abcdef0123456789");
  assert.equal(obj.foo, "bar");
});

test("makeLogger.errlog emits ERROR line", () => {
  const { lines, write } = capture();
  const { errlog } = makeLogger(ctx, write);
  errlog("cleanup", "boom", { err: "ENOENT" });

  const obj = JSON.parse(lines[0]!.trim());
  assert.equal(obj.level, "ERROR");
  assert.equal(obj.stage, "cleanup");
  assert.equal(obj.msg, "boom");
  assert.equal(obj.err, "ENOENT");
});

test("makeLogger works with partial ctx (no prHeadSha)", () => {
  const { lines, write } = capture();
  const { log } = makeLogger({ prOwner: "o", prRepo: "r", prNumber: "1", prHeadSha: "" }, write);
  log("start", "ok");

  const obj = JSON.parse(lines[0]!.trim());
  assert.equal(obj.pr, "o/r#1");
  assert.equal(obj.sha, "");
});

// BOOP-169: the regression this ticket exists for. A run's stdout must
// begin with the boot line, not with the post-summary tail. The writer
// below stands in for the container's stdout: it is called once per line,
// synchronously, and the assertion pins the first line of a full staged
// waterfall to `start`.
test("makeLogger: a staged waterfall writes start first and every stage in order", () => {
  const { lines, write } = capture();
  const { log } = makeLogger(ctx, write);

  log("start", "boop runner starting", { review_number: 42 });
  log("rtk", "adapter initialised", { source: "binary" });
  log("agents_config", "inline models doc applied", { entries: 2 });
  log("classify", "classified PR", { type: "bug-fix" });
  log("dispatch", "picked experts", { names: ["silent-fallbacks"] });
  log("expert", "starting", { expert: "silent-fallbacks" });
  log("openrouter", "sending completion", { model: "vendor/model" });
  log("done", "summary comment posted", { confidence: "high" });

  assert.equal(lines.length, 8, "one synchronous write per stage");
  const stages = lines.map((line) => JSON.parse(line).stage);
  assert.deepEqual(stages, [
    "start",
    "rtk",
    "agents_config",
    "classify",
    "dispatch",
    "expert",
    "openrouter",
    "done",
  ]);
  assert.equal(stages[0], "start", "the first line kubectl logs shows is the boot line");
});

// The write itself is synchronous: the line is in the sink before the
// logger call returns. An async writer would let the call return first.
test("makeLogger: the writer receives the line before the call returns", () => {
  let seen = false;
  const { log } = makeLogger(ctx, () => {
    seen = true;
  });
  log("start", "boop runner starting");
  assert.equal(seen, true);
});

// BOOP-169, end to end through a real pipe. A child process writes a
// whole waterfall and then exits immediately, the way the runner's fatal
// and SIGTERM paths do. Every line has to survive the pipe, and the first
// one has to be `start`. The async `process.stdout.write` this replaced
// loses most of a burst written just before `process.exit`.
test("makeLogger: the container pipe receives every line before process.exit", () => {
  const moduleUrl = new URL("./log.ts", import.meta.url).href;
  const script = `
    const { makeLogger } = await import(${JSON.stringify(moduleUrl)});
    const ctx = { prOwner: "o", prRepo: "r", prNumber: "1", prHeadSha: "abc" };
    const { log } = makeLogger(ctx);
    const filler = "x".repeat(2000);
    log("start", "boop runner starting");
    for (let i = 0; i < 300; i++) log("stage", "line " + i, { filler });
    log("done", "summary comment posted");
    process.exit(0);
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 302, "start + 300 stages + done all reach the pipe");
  assert.equal(JSON.parse(lines[0]!).stage, "start", "the pipe's first line is the boot line");
  assert.equal(JSON.parse(lines[lines.length - 1]!).stage, "done");
});
