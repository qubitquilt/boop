import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { createFdWriter, makeLogger } from "./log.ts";

const ctx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: "42",
  prHeadSha: "87bcc09abcdef0123456789abcdef0123456789",
};

function capture(): { lines: string[]; write: (line: string) => boolean } {
  const lines: string[] = [];
  return {
    lines,
    write: (line) => {
      lines.push(line);
      return true;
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
    return true;
  });
  log("start", "boop runner starting");
  assert.equal(seen, true);
});

// --- the default writer's retry loop (BOOP-169 review B1/B2/F1-F3) ----------

type FakeWrite = {
  write: (fd: number, bytes: Uint8Array, offset: number, length: number) => number;
  out: () => string;
  calls: () => number;
};

// feed: one item per fd-1 call, in order. A number is the byte count the
// call reports; an Error is thrown. fd 2 (a drop note) is always accepted.
function fakeStdout(feed: Array<number | Error>): FakeWrite {
  const chunks: Buffer[] = [];
  let calls = 0;
  return {
    write: (fd, bytes, offset, length) => {
      const chunk = Buffer.from(bytes).subarray(offset, offset + length);
      if (fd !== 1) {
        chunks.push(chunk);
        return length;
      }
      const step = feed[calls];
      calls++;
      if (step === undefined) throw new Error("unexpected extra write");
      if (step instanceof Error) throw step;
      if (step <= 0) return step;
      chunks.push(chunk.subarray(0, Math.min(step, chunk.length)));
      return Math.min(step, chunk.length);
    },
    out: () => Buffer.concat(chunks).toString("utf8"),
    calls: () => calls,
  };
}

function eagain(): Error {
  return Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" });
}

// A fake clock: each sleep advances it, so the retry budget is
// deterministic and the test never waits in real time. `advance` moves it
// for the time-based re-arm test.
function clockedWriter(fake: FakeWrite, retryMs: number) {
  let clock = 0;
  let sleeps = 0;
  let drops = 0;
  const writer = createFdWriter({
    write: fake.write,
    retryMs,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      sleeps++;
    },
    onDrop: () => {
      drops++;
    },
  });
  return {
    writer,
    clock: () => clock,
    sleeps: () => sleeps,
    drops: () => drops,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("createFdWriter retries EAGAIN and delivers the whole line", () => {
  const fake = fakeStdout([eagain(), eagain(), 6]);
  const { writer, sleeps } = clockedWriter(fake, 1000);
  assert.equal(writer("hello\n"), true);
  assert.equal(fake.out(), "hello\n");
  assert.equal(fake.calls(), 3);
  assert.equal(sleeps(), 2);
});

test("createFdWriter loops over short writes", () => {
  const fake = fakeStdout([3, 3, 3]);
  const { writer, sleeps } = clockedWriter(fake, 1000);
  assert.equal(writer("abcdef\n"), true);
  assert.equal(fake.out(), "abcdef\n");
  assert.equal(fake.calls(), 3);
  assert.equal(sleeps(), 0);
});

test("createFdWriter stops at the deadline and reports one drop", () => {
  const fake = fakeStdout([eagain(), eagain(), eagain(), eagain(), eagain(), eagain()]);
  const { writer, clock, drops } = clockedWriter(fake, 5);
  assert.equal(writer("x\n"), false);
  assert.equal(drops(), 1);
  assert.equal(fake.calls(), 6);
  assert.ok(clock() >= 5);
});

test("createFdWriter retries the terminator when the reader is still stalled", () => {
  // line: 3 bytes, then four EAGAINs to the deadline (t=3). The
  // terminator gets its own budget and succeeds on its fourth attempt.
  const fake = fakeStdout([3, eagain(), eagain(), eagain(), eagain(), eagain(), eagain(), eagain(), 1]);
  const { writer, drops } = clockedWriter(fake, 3);
  assert.equal(writer("abcdef\n"), false);
  assert.equal(fake.out(), "abc\n", "the terminator lands despite the stall");
  assert.equal(drops(), 1);
  assert.equal(fake.calls(), 9);
});

test("createFdWriter terminates a partial record after a non-EAGAIN error", () => {
  const fake = fakeStdout([
    3,
    Object.assign(new Error("broken pipe"), { code: "EPIPE" }),
    1,
  ]);
  const { writer, drops } = clockedWriter(fake, 1000);
  assert.equal(writer("abcdef\n"), false);
  assert.equal(fake.out(), "abc\n", "the partial record gets a newline terminator");
  assert.equal(drops(), 1);
});

test("createFdWriter returns on a non-EAGAIN error at offset zero", () => {
  const fake = fakeStdout([
    Object.assign(new Error("broken pipe"), { code: "EPIPE" }),
  ]);
  const { writer, sleeps, drops } = clockedWriter(fake, 1000);
  assert.equal(writer("x\n"), false);
  assert.equal(drops(), 1);
  assert.equal(fake.calls(), 1);
  assert.equal(sleeps(), 0, "EPIPE does not wait out the budget");
});

test("createFdWriter does not spin on a zero-byte return", () => {
  const fake = fakeStdout([0, 0, 0, 0, 0, 0]);
  const { writer, clock } = clockedWriter(fake, 5);
  assert.equal(writer("x\n"), false);
  assert.equal(fake.calls(), 6, "one call per millisecond of budget, not an infinite loop");
  assert.ok(clock() >= 5, "the deadline is checked on a zero-byte return");
});

test("createFdWriter calls onDrop for every dropped line", () => {
  const fake = fakeStdout([eagain(), eagain(), eagain(), eagain()]);
  const { writer, drops } = clockedWriter(fake, 1);
  assert.equal(writer("one\n"), false);
  assert.equal(writer("two\n"), false);
  assert.equal(drops(), 2, "onDrop is not a first-drop-only hook");
});

test("createFdWriter restores a full budget after the stall window", () => {
  // line one stalls at t=2 (retry 2) and blocks retries until t=4.
  // line two at t=2 gets one attempt. Advancing to t=4 gives line three
  // a fresh budget, so it retries again.
  const fake = fakeStdout([
    eagain(), eagain(), eagain(),
    eagain(),
    eagain(), eagain(), eagain(),
  ]);
  const { writer, sleeps, drops, advance } = clockedWriter(fake, 2);
  assert.equal(writer("one\n"), false);
  assert.equal(writer("two\n"), false, "inside the stall window: one attempt");
  assert.equal(sleeps(), 2, "the suppressed line does not sleep");
  advance(2);
  assert.equal(writer("three\n"), false);
  assert.equal(sleeps(), 4, "after the window the line retries again");
  assert.equal(drops(), 3);
});

test("createFdWriter clears the stall after a recovered line", () => {
  // line one stalls at t=2 (retry 2); line two lands at t=2 and clears
  // the stall; line three must then get a full budget again.
  const fake = fakeStdout([
    eagain(), eagain(), eagain(),
    4,
    eagain(), eagain(), eagain(),
  ]);
  const { writer, sleeps } = clockedWriter(fake, 2);
  assert.equal(writer("one\n"), false);
  const sleepsAfterOne = sleeps();
  assert.equal(writer("two\n"), true, "a clean write recovers the writer");
  assert.equal(fake.out(), "two\n");
  const callsAfterTwo = fake.calls();
  assert.equal(writer("three\n"), false);
  assert.equal(
    fake.calls() - callsAfterTwo,
    3,
    "the post-recovery line made three attempts, not one",
  );
  assert.equal(
    sleeps() - sleepsAfterOne,
    2,
    "the post-recovery line spent its own budget",
  );
});

test("createFdWriter reports the first drop and the total on recovery", () => {
  // No custom onDrop, so the default stderr notes run through the fake.
  let clock = 0;
  const fake = fakeStdout([eagain(), eagain(), 4]);
  const writer = createFdWriter({
    write: fake.write,
    retryMs: 1,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
  });
  assert.equal(writer("one\n"), false);
  assert.match(fake.out(), /a log line was dropped/);
  assert.equal(writer("two\n"), true);
  assert.match(fake.out(), /1 log line\(s\) dropped while the log reader stalled/);
});

test("makeLogger swallows a writer's false return", () => {
  const { lines } = capture();
  const { log } = makeLogger(ctx, (line) => {
    lines.push(line);
    return false;
  });
  assert.doesNotThrow(() => log("start", "boop runner starting"));
  assert.equal(lines.length, 1);
});

// BOOP-169, end to end through a real pipe. A child process writes a
// whole waterfall and then exits immediately, the way the runner's fatal
// and SIGTERM paths do. Every line has to survive the pipe, and the first
// one has to be `start`.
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
