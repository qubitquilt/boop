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
// fd 1 before the call returns, and makes stdout non-blocking so a full
// pipe reports EAGAIN instead of blocking the process.
//
// A pipe can also refuse a write (EAGAIN) while the container's log
// reader is behind, so the writer loops over short writes and waits for
// EAGAIN for at most one second for the line. A line abandoned after a
// partial write spends its terminator's budget too, and the suppression
// window is armed after the record is abandoned. Lines written during
// that window get a single attempt; the window expires on its own clock,
// not on the first write that happens to succeed, so a slowly draining
// reader cannot alternate between a full wait and a free line. Once the
// window has passed a line gets a fresh budget again. The terminator
// follows the line's budget rule (a full budget normally, one attempt
// inside the window). A dropped line is not thrown; logging must never
// fail a review. The first drop and the number of lines lost when the
// reader recovers go to stderr through an asynchronous, best-effort
// write, so a stalled stderr cannot block the review.

import { writeSync } from "node:fs";

import type { Ctx } from "../types.ts";

type LogExtra = Record<string, unknown> | undefined;

// One line, newline included. Returns false when the line was dropped.
// Diagnostic only: makeLogger's log/errlog return void, and logging
// never fails a review.
export type LogWriter = (line: string) => boolean;

const WRITE_RETRY_MS = 1_000;
const WRITE_RETRY_CELL = new Int32Array(new SharedArrayBuffer(4));

type FdWrite = (
  fd: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => number;

export type DropResult = {
  partial: boolean;
  /** "not-needed" when no terminator had to be written. */
  termination: "not-needed" | "landed" | "failed";
};

interface FdWriterOptions {
  /** The fd write primitive. Defaults to fs.writeSync. */
  fdWrite?: FdWrite;
  /**
   * How long one line may wait for the reader, the terminator's budget,
   * and the length of the suppression window after a stall. Defaults to
   * 1000 ms.
   */
  retryMs?: number;
  /** Clock and sleep seams so tests do not wait in real time. */
  now?: () => number;
  sleep?: (ms: number) => void;
  /**
   * An extra hook called for every dropped line, with whether the record
   * was partial and what happened to its terminator. The stderr notes
   * still run; a throw from the hook is caught and noted.
   */
  onDrop?: (result: DropResult) => void;
  /**
   * How the stderr notes are delivered. Defaults to a best-effort
   * process.stderr.write.
   */
  note?: (text: string) => void;
}

type WriteOutcome =
  | { kind: "complete" }
  | { kind: "deadline"; partial: boolean }
  | { kind: "error"; partial: boolean };

// Node writes a piped stdout asynchronously, which normally leaves fd 1
// non-blocking. Setting it explicitly means a full pipe reports EAGAIN
// to writeSync instead of blocking the process inside the syscall. The
// private handle is the only way to do this from Node; on a runtime
// without it, writes stay blocking and the retry budget cannot apply.
let stdoutConfigured = false;
function configureStdout(): void {
  if (stdoutConfigured) return;
  stdoutConfigured = true;
  try {
    const handle = (process.stdout as unknown as {
      _handle?: { setBlocking?: (blocking: boolean) => void };
    })._handle;
    handle?.setBlocking?.(false);
  } catch {
    // No handle on this runtime; keep the default behavior.
  }
}

// A missing 'error' listener turns an asynchronous stderr failure (an
// EPIPE after the reader closes, for example) into an uncaught
// exception. Keep one no-op listener for the process.
try {
  process.stderr.on("error", () => {});
} catch {
  // stderr is not an event stream here.
}

// Notes are best effort. process.stderr.write hands the bytes to the
// stream instead of looping on the fd, so it does not wait on a full
// stderr pipe the way a synchronous write would.
function defaultNote(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    // stderr is gone; there is nowhere left to report it.
  }
}

function createFdWriter(options: FdWriterOptions = {}): LogWriter {
  const fdWrite = options.fdWrite ?? writeSync;
  const retryMs = options.retryMs ?? WRITE_RETRY_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => Atomics.wait(WRITE_RETRY_CELL, 0, 0, ms));
  const onDrop = options.onDrop;
  const note = options.note ?? defaultNote;
  // Blocking is allowed again once this time has passed after a stall.
  let stallUntil = 0;
  // Lines dropped since the last whole line, and how many of those could
  // not be terminated. The recovery note reports both.
  let dropped = 0;
  let unterminated = 0;

  const safeNote = (text: string): void => {
    try {
      note(text);
    } catch {
      // A note sink cannot fail the review.
    }
  };

  const writeBytes = (fd: number, bytes: Uint8Array, budget: number): WriteOutcome => {
    let offset = 0;
    const deadline = now() + budget;
    while (offset < bytes.length) {
      let written = 0;
      try {
        written = fdWrite(fd, bytes, offset, bytes.length - offset);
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

  const drop = (
    outcome: { kind: "deadline" | "error"; partial: boolean },
    terminatorBudget: number,
  ): false => {
    let termination: DropResult["termination"] = "not-needed";
    if (outcome.partial) {
      // The next record must start on a fresh line. terminatorBudget is 0
      // inside the suppression window, which means one attempt, not none.
      const term = writeBytes(1, Buffer.from("\n"), terminatorBudget);
      termination = term.kind === "complete" ? "landed" : "failed";
      if (termination === "failed") unterminated++;
    }
    if (onDrop) {
      try {
        onDrop({ partial: outcome.partial, termination });
      } catch {
        // A monitoring hook cannot fail the review; say that it broke.
        safeNote("boop-runner: the onDrop hook threw; the drop was still counted\n");
      }
    }
    dropped++;
    if (dropped === 1) {
      safeNote(
        termination === "failed"
          ? "boop-runner: a log line was dropped and its partial record could not be terminated; the next line may be unparseable\n"
          : "boop-runner: a log line was dropped; the log reader is not draining\n",
      );
    }
    return false;
  };

  return (line: string): boolean => {
    const suppressed = now() < stallUntil;
    const budget = suppressed ? 0 : retryMs;
    const outcome = writeBytes(1, Buffer.from(line), budget);
    if (outcome.kind === "complete") {
      if (dropped > 0) {
        const tail = unterminated > 0 ? `; ${unterminated} left unterminated` : "";
        safeNote(`boop-runner: ${dropped} log line(s) dropped while the log reader stalled${tail}\n`);
        dropped = 0;
        unterminated = 0;
      }
      // Do not clear stallUntil here: the window is a fixed throttle and
      // expires on its own clock, or a slowly draining reader could pay a
      // full wait on every other line.
      return true;
    }
    // A closed pipe is not a stall: it ends the writer's usefulness, but
    // it must not put later lines into one-attempt mode. Only a line that
    // spent a full budget starts the suppression window.
    const stallStarted = outcome.kind === "deadline" && !suppressed;
    const result = drop(outcome, budget);
    // Arm after the terminator: a partial record spends up to two budgets
    // (its line and its terminator), and the window must cover the lines
    // written after that, or every partial line would cost two seconds.
    if (stallStarted) stallUntil = now() + retryMs;
    return result;
  };
}

// Lazily built so importing the module does not change the host's stdout
// mode; the first default-writer call configures it.
let defaultWriter: LogWriter | undefined;
function getDefaultWriter(): LogWriter {
  if (!defaultWriter) {
    configureStdout();
    defaultWriter = createFdWriter();
  }
  return defaultWriter;
}

// Exported for the retry-loop tests only. Production builds the writer
// through the module-private factory above; this alias is not a second
// entry point for callers.
export const createFdWriterForTest = createFdWriter;

type EmitFields = {
  level: string;
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">;
  stage: string;
  msg: string;
  extra: LogExtra;
};

function emit(
  { level, ctx, stage, msg, extra }: EmitFields,
  writer: LogWriter,
  note: (text: string) => void,
) {
  const base = {
    level,
    stage,
    msg,
    pr: `${ctx.prOwner}/${ctx.prRepo}#${ctx.prNumber}`,
    sha: ctx.prHeadSha,
  };
  let line: string;
  try {
    line = JSON.stringify({ ...base, ...(extra || {}) }) + "\n";
  } catch {
    // A circular or BigInt extra must not escape as a throw from a log
    // call. Keep the coordinates and the message; lose only the extras,
    // and say so on the injected note sink.
    line = JSON.stringify(base) + "\n";
    try {
      note(
        "boop-runner: a log line's extra fields were not serializable; the line kept its coordinates\n",
      );
    } catch {
      // A note sink cannot fail the review.
    }
  }
  writer(line);
}

export function makeLogger(
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber" | "prHeadSha">,
  logWriter?: LogWriter,
  note: (text: string) => void = defaultNote,
) {
  const writer = logWriter ?? getDefaultWriter();
  return {
    log: (stage: string, msg: string, extra?: LogExtra) =>
      emit({ level: "INFO", ctx, stage, msg, extra }, writer, note),
    errlog: (stage: string, msg: string, extra?: LogExtra) =>
      emit({ level: "ERROR", ctx, stage, msg, extra }, writer, note),
  };
}
