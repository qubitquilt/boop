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
// EAGAIN for at most one second per line. After one line times out the
// writer stops waiting for later lines until one lands whole again, so
// a stalled reader cannot stack a second of stall onto every line of a
// burst. A line that is abandoned after a partial write gets a newline
// so the next record still parses; a line is dropped rather than
// thrown, because logging must never fail a review.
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

export type FdWrite = (
  fd: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => number;

export interface FdWriterOptions {
  /** The fd write primitive. Defaults to fs.writeSync. */
  write?: FdWrite;
  /** How long one line may wait for the reader. Defaults to 1000 ms. */
  retryMs?: number;
  /** Clock and sleep seams so tests do not wait in real time. */
  now?: () => number;
  sleep?: (ms: number) => void;
  /** Called once, when the first line is dropped. Defaults to one stderr note. */
  onDrop?: () => void;
}

let dropReported = false;

function reportDrop(): void {
  if (dropReported) return;
  dropReported = true;
  try {
    writeSync(2, "boop-runner: a log line was dropped; the log reader is not draining\n");
  } catch {
    // stderr is gone too; there is nowhere left to report it.
  }
}

export function createFdWriter(options: FdWriterOptions = {}): LogWriter {
  const write = options.write ?? writeSync;
  const retryMs = options.retryMs ?? WRITE_RETRY_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => Atomics.wait(WRITE_RETRY_CELL, 0, 0, ms));
  const onDrop = options.onDrop ?? reportDrop;
  // After one line hits the deadline, later lines get a single attempt
  // until one lands whole again, so a stalled reader cannot stack waits.
  let stalled = false;

  const terminatePartial = (): void => {
    try {
      write(1, Buffer.from("\n"), 0, 1);
    } catch {
      // Nothing left to terminate with.
    }
  };

  return (line: string): boolean => {
    const bytes = Buffer.from(line);
    let offset = 0;
    const deadline = now() + (stalled ? 0 : retryMs);
    while (offset < bytes.length) {
      let written = 0;
      try {
        written = write(1, bytes, offset, bytes.length - offset);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EAGAIN") {
          if (offset > 0) terminatePartial();
          onDrop();
          return false;
        }
      }
      if (written > 0) {
        offset += written;
        continue;
      }
      if (now() >= deadline) {
        if (offset > 0) terminatePartial();
        stalled = true;
        onDrop();
        return false;
      }
      sleep(1);
    }
    stalled = false;
    return true;
  };
}

const defaultWriter = createFdWriter();

function emit(
  level: string,
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">,
  stage: string,
  msg: string,
  extra: LogExtra,
  write: LogWriter,
) {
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
      emit("INFO", ctx, stage, msg, extra, write),
    errlog: (stage: string, msg: string, extra?: LogExtra) =>
      emit("ERROR", ctx, stage, msg, extra, write),
  };
}
