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
// BOOP-169: the write is synchronous. `process.stdout.write` queues on
// a pipe and only drains when the event loop turns; a pod whose stdout
// is the container pipe can lose everything queued before the tail when
// the process leaves the loop. `fs.writeSync(1, line)` puts each line on
// the pipe before the call returns, so the stage waterfall survives an
// exit path that never flushes stdout. One write per line keeps the
// records from interleaving.
//
// `makeLogger(ctx)` returns a bound logger; this is the only thing the
// pipeline needs to import. Tests get the same shape by constructing a
// ctx-shaped object directly, or by passing their own writer.
//
// The writer seam exists for tests and for a caller that wants to teeing
// the same bytes somewhere else; the default is the synchronous fd-1
// write above.

import { writeSync } from "node:fs";

import type { Ctx } from "../types.ts";

type LogExtra = Record<string, unknown> | undefined;

// A writer receives one complete line, newline included. The default
// writes it to fd 1 synchronously.
export type LogWriter = (line: string) => void;

// `writeSync` on a pipe that a reader has closed (a pod whose log stream
// is gone) throws EPIPE. A log line must never fail a review, so the
// failure is swallowed: there is nowhere left to report it.
function defaultWriter(line: string): void {
  try {
    writeSync(1, line);
  } catch {
    // See above.
  }
}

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
