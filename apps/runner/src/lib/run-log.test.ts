// run.jsonl artifact tests (BOOP-136): the envelope builder
// serializes the accumulated runLog lines verbatim, and the
// 10 MB cap keeps the LAST lines (the end is where failures
// live) behind a truncation marker that is the first line.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRunLogEnvelope,
  RUN_LOG_MAX_BYTES,
} from "./artifacts.ts";

const logged: string[] = [];
function log(stage: string, msg: string, extra?: Record<string, unknown>): void {
  logged.push(JSON.stringify({ stage, msg, ...extra }));
}

function lineOfLength(n: number, seed: string): string {
  let line = seed;
  while (line.length < n) line += seed;
  return line.slice(0, n);
}

test("buildRunLogEnvelope: empty / absent runLog produces no envelope", () => {
  assert.equal(buildRunLogEnvelope(undefined), null);
  assert.equal(buildRunLogEnvelope([]), null);
});

test("buildRunLogEnvelope: bytes round-trip to the original lines", () => {
  const runLog = [
    JSON.stringify({ level: "INFO", stage: "auth", msg: "minted installation token" }),
    JSON.stringify({ level: "INFO", stage: "clone", msg: "repo cloned" }),
    JSON.stringify({ level: "ERROR", stage: "review", msg: "expert failed" }),
  ];
  const envelope = buildRunLogEnvelope(runLog);
  assert.ok(envelope, "envelope expected");
  assert.equal(envelope?.kind, "logs");
  assert.equal(envelope?.filename, "run.jsonl");
  const text = new TextDecoder().decode(envelope?.bytes);
  const lines = text.split("\n").filter(Boolean);
  assert.deepEqual(lines, runLog);
});

test("buildRunLogEnvelope: 10 MB cap keeps the LAST lines behind a first-line marker", () => {
  // ~2 KB lines; 10k of them is ~20 MB, double the cap.
  const runLog: string[] = [];
  for (let i = 0; i < 10_000; i += 1) {
    runLog.push(JSON.stringify({ level: "INFO", stage: "experts", msg: lineOfLength(2000, `l${i}-`), i }));
  }
  const envelope = buildRunLogEnvelope(runLog, log);
  assert.ok(envelope, "envelope expected");
  assert.ok(
    envelope && envelope.bytes.byteLength <= RUN_LOG_MAX_BYTES,
    `artifact ${envelope?.bytes.byteLength} bytes exceeds the ${RUN_LOG_MAX_BYTES} cap`,
  );
  const text = new TextDecoder().decode(envelope?.bytes);
  const lines = text.split("\n").filter(Boolean);
  const marker = JSON.parse(lines[0] ?? "{}") as { level?: string; stage?: string; msg?: string };
  assert.equal(marker.level, "INFO");
  assert.equal(marker.stage, "logs");
  assert.match(marker.msg ?? "", /^run\.jsonl truncated, dropped first \d+ lines$/);
  // The tail survives: the last line of the original buffer is
  // the last line of the artifact.
  assert.equal(lines[lines.length - 1], runLog[runLog.length - 1]);
  // The dropped count names the lost prefix.
  const dropped = Number((marker.msg ?? "").match(/dropped first (\d+) lines/)?.[1]);
  assert.equal(dropped + (lines.length - 1), runLog.length);
  // The truncation decision went to stdout.
  assert.ok(logged.some((l) => l.includes("run.jsonl truncated")));
});
