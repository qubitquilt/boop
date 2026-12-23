import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { LocalReviewPresenter, selectPresenterMode } from "./presenter.ts";

const meta = {
  pr: "owner/repo#42",
  head: "abc123456789",
  base: "main",
  model: "openrouter/auto",
  files: 4,
};

function capture(): {
  stdout: PassThrough;
  stderr: PassThrough;
  text: () => string;
  errorText: () => string;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let output = "";
  let errorOutput = "";
  stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  stderr.on("data", (chunk) => {
    errorOutput += chunk.toString();
  });
  return {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    text: () => output,
    errorText: () => errorOutput,
  };
}

test("the mode picker needs a TTY and refuses a CI job", () => {
  const base = {
    verbose: false,
    noTui: false,
    preview: false,
    isTTY: true,
    ci: false,
  };
  assert.equal(selectPresenterMode(base), "tui");
  assert.equal(selectPresenterMode({ ...base, ci: true }), "plain");
  assert.equal(selectPresenterMode({ ...base, isTTY: false }), "plain");
  assert.equal(selectPresenterMode({ ...base, noTui: true }), "plain");
  assert.equal(selectPresenterMode({ ...base, preview: true }), "plain");
  assert.equal(selectPresenterMode({ ...base, verbose: true }), "verbose");
});

test("a TUI-mode error is replayed on stderr when the screen closes", async () => {
  const io = capture();
  const presenter = new LocalReviewPresenter({
    mode: "tui",
    meta,
    stdout: io.stdout,
    stderr: io.stderr,
  });

  presenter.error("the staged range covers 40 files but the PR changes 4");
  assert.equal(io.errorText(), "");

  await presenter.closeTui();
  assert.match(io.errorText(), /the staged range covers 40 files/);
});

test("a TUI-mode warning is replayed on stderr when the screen closes", async () => {
  const io = capture();
  const presenter = new LocalReviewPresenter({
    mode: "tui",
    meta,
    stdout: io.stdout,
    stderr: io.stderr,
  });

  presenter.warn("the run log hit its cap");
  assert.equal(io.errorText(), "");

  await presenter.closeTui();
  assert.match(io.errorText(), /the run log hit its cap/);
});

test("a closed stderr cannot make the teardown fail", async () => {
  const io = capture();
  const closedStderr = {
    write() {
      throw new Error("EPIPE");
    },
  } as unknown as NodeJS.WriteStream;
  const presenter = new LocalReviewPresenter({
    mode: "tui",
    meta,
    stdout: io.stdout,
    stderr: closedStderr,
  });

  presenter.warn("the run log hit its cap");
  // The replay runs inside the teardown: a throwing write must not
  // replace the failure that put the run there.
  await assert.doesNotReject(
    () => presenter.closeTui(),
    "a throwing stderr write must not reject the teardown",
  );
});

test("plain mode writes compact progress and no terminal control bytes", () => {
  const io = capture();
  const presenter = new LocalReviewPresenter({
    mode: "plain",
    meta,
    stdout: io.stdout,
    stderr: io.stderr,
    now: () => 1_000,
  });

  presenter.info("starting");
  presenter.stage({
    id: "sniff",
    scope: "",
    status: "running",
    ended: false,
    attempts: 0,
  });
  presenter.stage({
    id: "sniff",
    scope: "",
    status: "passed",
    ended: true,
    attempts: 0,
  });

  const output = io.text();
  assert.match(output, /\[review\] starting/);
  assert.match(output, /\[review\] ✓ Review/);
  assert.doesNotMatch(output, /\x1b\[/);
});

test("commands configure the next run and queue a rerun", () => {
  const presenter = new LocalReviewPresenter({ mode: "tui", meta });

  assert.equal(
    presenter.handleCommand({ type: "set-model", value: "openrouter/test" }),
    true,
  );
  assert.equal(presenter.state.meta.model, "openrouter/test");
  assert.equal(
    presenter.handleCommand({ type: "rerun", mode: "partial" }),
    true,
  );

  assert.deepEqual(presenter.takeRerunRequest(), {
    model: "openrouter/test",
    rerunMode: "full",
  });
  assert.equal(presenter.takeRerunRequest(), null);
});

test("a queued full rerun is not downgraded by later configuration", () => {
  const presenter = new LocalReviewPresenter({ mode: "tui", meta });
  presenter.handleCommand({ type: "rerun", mode: "full" });
  presenter.handleCommand({ type: "set-mode", value: "runner-clone" });
  assert.deepEqual(presenter.takeRerunRequest(), {
    mode: "runner-clone",
    rerunMode: "full",
  });
});

test("verbose mode keeps raw runner JSON while plain mode suppresses it", () => {
  const plain = capture();
  new LocalReviewPresenter({
    mode: "plain",
    meta,
    stdout: plain.stdout,
    stderr: plain.stderr,
  }).logWriter()('{"level":"INFO","stage":"start","msg":"boop runner starting"}\n');

  const verbose = capture();
  new LocalReviewPresenter({
    mode: "verbose",
    meta,
    stdout: verbose.stdout,
    stderr: verbose.stderr,
  }).logWriter()('{"level":"INFO","stage":"start","msg":"boop runner starting"}\n');

  assert.doesNotMatch(plain.text(), /boop runner starting/);
  assert.match(verbose.text(), /boop runner starting/);
});
