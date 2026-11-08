// Structured JSON logger.
//
// The runner is a one-shot process; logs go to stdout, are picked up
// by `kubectl logs`, and triaged by humans. The shape is a single JSON
// object per line:
//
//   {"level":"INFO","stage":"clone","msg":"…","pr":"o/r#1","sha":"…", …}
//
// `pr` and `sha` are stamped automatically from a `ctx` (the loaded
// config) so callers don't have to repeat the PR coordinates on every
// line. Extra fields are accepted as a third argument.
//
// BOOP-169: the default writer is synchronous. `process.stdout.write`
// queues on a pipe and only drains when the event loop turns, so a pod
// whose stdout is the container pipe can lose everything queued before
// the tail when the process exits. The default writer puts each line on
// fd 1 before the call returns.
//
// A pipe can also refuse a write (EAGAIN) while the container's log
// reader is behind, so the writer loops over short writes and waits for
// EAGAIN for at most one second per line. After a line times out, lines
// written during the next second get a single attempt, so a stalled
// reader cannot stack a second of stall onto every line of a burst;
// once that second has passed a line gets a fresh budget again. A line
// that is abandoned after a partial write gets a newline (with its own
// budget) so the next record still parses. A line is dropped rather
// than thrown, because logging must never fail a review.
//
// `makeLogger(ctx)` returns a bound logger; this is the only thing the
// pipeline needs to import. The writer is a parameter (default: the
// synchronous fd-1 writer) so tests and callers can capture the same
// bytes. A writer returns false when it dropped the line.

import { writeSync } from "node:fs";

import type { Ctx } from "../types.ts";

type LogExtra = Record<string, unknown> | undefined;

// One line, newline included. Returns false when the line was dropped.
export type LogWriter = (line: string) => boolean;

const WRITE_RETRY_MS = 1_000;
const WRITE_RETRY_CELL = new Int32Array(new SharedArrayBuffer(4));

type FdWrite = (
  fd: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => number;

interface FdWriterOptions {
  /** The fd write primitive. Defaults to fs.writeSync. */
  write?: FdWrite;
  /** How long one line may wait for the reader. Defaults to 1000 ms. */
  retryMs?: number;
  /** Clock and sleep seams so tests do not wait in real time. */
  now?: () => number;
  sleep?: (ms: number) => void;
  /** Called for every dropped line. Defaults to the stderr notes below. */
  onDrop?: () => void;
}

type WriteOutcome =
  | { kind: "complete" }
  | { kind: "deadline"; partial: boolean }
  | { kind: "error"; partial: boolean };

// Exported for the tests that exercise the retry loop. The logger's
// public contract is makeLogger and LogWriter; this factory is not a
// second entry point for callers.
export function createFdWriter(options: FdWriterOptions = {}): LogWriter {
  const write = options.write ?? writeSync;
  const retryMs = options.retryMs ?? WRITE_RETRY_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => Atomics.wait(WRITE_RETRY_CELL, 0, 0, ms));
  const onDrop = options.onDrop;
  // Blocking is allowed again once this time has passed after a stall.
  let stallUntil = 0;
  // Lines dropped since the last whole line. The default reporting uses
  // it to say how much was lost when the reader recovers.
  let dropped = 0;

  const note = (text: string): void => {
    try {
      write(2, Buffer.from(text), 0, Buffer.byteLength(text));
    } catch {
      // stderr is gone too; there is nowhere left to report it.
    }
  };

  const writeBytes = (bytes: Uint8Array, budget: number): WriteOutcome => {
    let offset = 0;
    const deadline = now() + budget;
    while (offset < bytes.length) {
      let written = 0;
      try {
        written = write(1, bytes, offset, bytes.length - offset);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EAGAIN") {
          return { kind: "error", partial: offset > 0 };
        }
      }
      if (written > 0) {
        offset += written;
        continue;
      }
      // An EAGAIN and a zero-byte return both mean "no progress"; wait
      // for the reader until the budget runs out.
      if (now() >= deadline) return { kind: "deadline", partial: offset > 0 };
      sleep(1);
    }
    return { kind: "complete" };
  };

  const drop = (partial: boolean): false => {
    if (partial) {
      // The next record must start on a fresh line. The terminator has
      // its own budget because the line's budget is already spent.
      writeBytes(Buffer.from("\n"), retryMs);
    }
    dropped++;
    if (onDrop) onDrop();
    else if (dropped === 1) note("boop-runner: a log line was dropped; the log reader is not draining\n");
    return false;
  };

  return (line: string): boolean => {
    const budget = now() < stallUntil ? 0 : retryMs;
    const outcome = writeBytes(Buffer.from(line), budget);
    if (outcome.kind === "complete") {
      if (dropped > 0) {
        if (!onDrop) note(`boop-runner: ${dropped} log line(s) dropped while the log reader stalled\n`);
        dropped = 0;
      }
      stallUntil = 0;
      return true;
    }
    // A closed pipe is not a stall: it ends the writer's usefulness, but
    // it must not put later lines into one-attempt mode. Only a line that
    // spent a full budget arms the suppression window; a suppressed drop
    // leaves the window's end alone so it cannot slide forever.
    if (outcome.kind === "deadline" && budget > 0) stallUntil = now() + retryMs;
    return drop(outcome.partial);
  };
}

const defaultWriter = createFdWriter();

type EmitFields = {
  level: string;
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">;
  stage: string;
  msg: string;
  extra: LogExtra;
};

function emit({ level, ctx, stage, msg, extra }: EmitFields, write: LogWriter) {
  const base = {
    level,
    stage,
    msg,
    pr: `${ctx.prOwner}/${ctx.prRepo}#${ctx.prNumber}`,
    sha: ctx.prHeadSha,
  };
  write(JSON.stringify({ ...base, ...(extra || {}) }) + "\n");
}

export function makeLogger(
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">,
  write: LogWriter = defaultWriter,
) {
  return {
    log: (stage: string, msg: string, extra?: LogExtra) =>
      emit({ level: "INFO", ctx, stage, msg, extra }, write),
    errlog: (stage: string, msg: string, extra?: LogExtra) =>
      emit({ level: "ERROR", ctx, stage, msg, extra }, write),
  };
}
