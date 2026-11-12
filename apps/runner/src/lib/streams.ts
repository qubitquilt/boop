// Per-stage stream sinks (BOOP-65).
//
// Every dispatch stage (walkthrough, classify, <expert>, narrate,
// validator, ste-polisher) can carry a `streamSink` on its CallDeps.
// When present, `callOpenRouter` (openrouter/sdk.ts) appends one JSON
// line per SDK stream event to `<streamsDir>/<stage>/<stage>.jsonl`
// and this module generates the human-readable digest
// (`<stage>.summary.md`) plus a machine-readable `meta.json` on
// close. The digest is derived from the JSONL — no extra SDK calls.
//
// Failure contract: the sink is opened before the SDK call and
// closed in the call's `finally`. A throw anywhere in between
// (SDK error, AbortError, maxCost / maxTokensUsed stop) leaves the
// partial stream on disk — the operator opens the last lines of the
// JSONL to see exactly what the expert was thinking and doing when
// it died (the five-failure decomposition's Failure 4).
//
// Every sink operation is best-effort: a write failure must never
// break the model call it is observing. Errors are recorded on the
// meta.json and surfaced through deps.errlog instead.

import fs from "node:fs/promises";
import path from "node:path";

import type { Deps, StreamSink } from "../types.ts";
import { stripTrailingChars } from "./strings.ts";

// The summary digest's hard cap (ticket scope 1). When the rendered
// markdown exceeds it, the file is cut and a truncation marker is
// appended; the manifest carries `summaryTruncated: true`.
export const STREAM_SUMMARY_MAX_BYTES = 100_000;

// Soft warning threshold for the raw JSONL (ticket scope 5). No
// truncation — a runaway expert is already bounded by stepCap — but
// the manifest records `overCap: true` so an operator scanning the
// artifact index sees the outlier without stat-ing every file.
export const STREAM_JSONL_SOFT_WARN_BYTES = 1_000_000;

// Preview width for args / result / reasoning excerpts in the digest.
const PREVIEW_CHARS = 200;

const TRUNCATION_MARKER = "\n\n_(summary truncated at 100 KB)_\n";

// capUtf8Bytes enforces a byte cap on the digest. The cap is a
// BYTE limit (the ticket says 100 KB) but strings slice by UTF-16
// code units, so the cut runs through a Buffer and repairs a torn
// multi-byte tail before the marker is appended.
function capUtf8Bytes(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return text;
  const marker = Buffer.from(TRUNCATION_MARKER, "utf8");
  const keep = buf.subarray(0, Math.max(0, max - marker.length));
  const cut = stripTrailingChars(keep.toString("utf8"), "\uFFFD");
  return cut + TRUNCATION_MARKER;
}

// StreamStageStats is the per-stage record the manifest's streams
// block renders. `summaryTruncated` and `overCap` are the two soft
// warnings from the ticket; both are omitted when false.
export type StreamStageStats = {
  stage: string;
  events: number;
  bytes: number;
  summaryBytes: number;
  summaryTruncated?: boolean;
  overCap?: boolean;
  error?: string;
};

// StreamMetaFile is what lands next to the JSONL as meta.json — the
// authoritative stat source for the artifact writer (which falls
// back to scanning the files when the meta is missing, e.g. after a
// hard crash between the last event and the close).
export type StreamMetaFile = StreamStageStats & {
  schema: "boop-stream-meta/v1";
  runId: string;
  startedAt: string;
  finishedAt: string;
};

// makeStreamSink builds the per-stage sink descriptor from the
// runtime deps. Returns null when streams are not configured
// (deps.streamsDir / deps.runId unset — production K8s runs today,
// test deps, single-shot paths) so callers can pass the result
// straight onto CallDeps.streamSink.
export function makeStreamSink(
  deps: Pick<Deps, "streamsDir" | "runId">,
  stage: string,
): StreamSink | null {
  if (!deps.streamsDir || !deps.runId || !stage) return null;
  const dir = path.join(deps.streamsDir, stage);
  return {
    path: path.join(dir, `${stage}.jsonl`),
    runId: deps.runId,
    stage,
  };
}

// withStreamSink returns a deps bag whose `streamSink` field targets
// the given dispatch stage. When streams are not configured the
// SAME deps object is returned (no copy, no sink) so disabled runs
// behave exactly as before. Stage functions spread `...deps` into
// their callOpenRouter args, so the sink flows into the SDK wrapper
// without further plumbing.
export function withStreamSink(deps: Deps, stage: string): Deps {
  const sink = makeStreamSink(deps, stage);
  if (!sink) return deps;
  return { ...deps, streamSink: sink };
}

// StreamSinkWriter is the handle callOpenRouter holds between the
// try (open) and the finally (finish). writeEvent appends one
// envelope line; finish awaits the concurrent drain, closes the
// file, regenerates the digest from the JSONL, and writes
// summary.md + meta.json.
export type StreamSinkWriter = {
  writeEvent: (event: unknown) => Promise<void>;
  finish: () => Promise<StreamStageStats>;
};

export async function openStreamSink(
  sink: StreamSink,
  startedAtMs: number,
  opts: { log?: Deps["log"]; errlog?: Deps["errlog"] } = {},
): Promise<StreamSinkWriter> {
  const dir = path.dirname(sink.path);
  await fs.mkdir(dir, { recursive: true });
  // Append mode: a retried stage (workflow retry machinery, the
  // meta-review refine re-pass, the polisher loop) appends the next
  // attempt's events to the same file instead of overwriting the
  // previous attempt's partial stream — the earlier lines are the
  // evidence for why the retry happened.
  const handle = await fs.open(sink.path, "a");
  let events = 0;
  let bytes = 0;
  let error: string | undefined;

  const writeEvent = async (event: unknown): Promise<void> => {
    try {
      const line = JSON.stringify({ t: Date.now() - startedAtMs, event });
      await handle.write(line + "\n");
      events += 1;
      bytes += Buffer.byteLength(line) + 1;
    } catch (err) {
      // Sink writes are observability, not correctness. Record the
      // first failure on the meta file and stop trying — a broken
      // disk must not turn into a broken review.
      if (!error) error = String(err instanceof Error ? err.message : err);
    }
  };

  const finish = async (): Promise<StreamStageStats> => {
    await handle.close();
    const stats: StreamStageStats = {
      stage: sink.stage,
      events,
      bytes,
      summaryBytes: 0,
    };
    if (error) stats.error = error;
    try {
      const raw = await fs.readFile(sink.path, "utf8");
      const parsed = parseStreamLines(raw);
      // bytes from disk is authoritative (a crash-truncated file
      // should not be misreported either way).
      stats.bytes = Buffer.byteLength(raw);
      stats.events = parsed.length;
      if (stats.bytes > STREAM_JSONL_SOFT_WARN_BYTES) stats.overCap = true;
      const summary = buildStreamSummary(sink.stage, parsed, {
        runId: sink.runId,
        bytes: stats.bytes,
      });
      const capped = capUtf8Bytes(summary, STREAM_SUMMARY_MAX_BYTES);
      await fs.writeFile(path.join(dir, `${sink.stage}.summary.md`), capped);
      stats.summaryBytes = Buffer.byteLength(capped);
      if (capped !== summary) stats.summaryTruncated = true;
    } catch (err) {
      // The JSONL is the durable artifact; the digest is a
      // convenience. A digest failure is recorded, never thrown.
      if (!stats.error) {
        stats.error = String(err instanceof Error ? err.message : err);
      }
    }
    try {
      const meta: StreamMetaFile = {
        schema: "boop-stream-meta/v1",
        runId: sink.runId,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        ...stats,
      };
      await fs.writeFile(
        path.join(dir, "meta.json"),
        JSON.stringify(meta, null, 2) + "\n",
      );
    } catch {
      // meta.json is redundant with the artifact manifest scan;
      // losing it degrades nothing.
    }
    return stats;
  };

  return { writeEvent, finish };
}

// parseStreamLines splits a JSONL buffer back into `{ t, event }`
// records, skipping blank and unparseable lines (a crash mid-write
// can leave a torn final line — the digest still renders the events
// that landed).
export function parseStreamLines(
  raw: string,
): Array<{ t: number; event: Record<string, unknown> }> {
  const out: Array<{ t: number; event: Record<string, unknown> }> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as {
        t?: unknown;
        event?: Record<string, unknown>;
      };
      if (rec && typeof rec === "object" && rec.event && typeof rec.event === "object") {
        out.push({ t: typeof rec.t === "number" ? rec.t : 0, event: rec.event });
      }
    } catch {
      // Torn line from a hard kill — skip.
    }
  }
  return out;
}

function preview(text: unknown, max = PREVIEW_CHARS): string {
  const s = typeof text === "string" ? text : text == null ? "" : String(text);
  if (s.length <= max) return s;
  return s.slice(0, max) + `…(+${s.length - max} chars)`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

// buildStreamSummary renders the operator-facing digest from the
// JSONL records. It reads the SDK events defensively (field-presence
// checks, no type imports from the SDK) so an SDK shape change
// degrades the digest, never the run.
//
// Sections (ticket scope 1):
//   - one row per tool call: name, args preview, result preview,
//     duration (added → tool.call_output)
//   - one row per reasoning block: total length + first 200 chars
//   - one row per message: accumulated text preview + length
//   - turn boundaries with the +ms delta from the previous event
export function buildStreamSummary(
  stage: string,
  records: Array<{ t: number; event: Record<string, unknown> }>,
  opts: { runId?: string; bytes?: number } = {},
): string {
  const lines: string[] = [];
  const last = records[records.length - 1];
  const wallMs = last ? last.t : 0;
  lines.push(`# ${stage} — stream summary`);
  lines.push("");
  if (opts.runId) lines.push(`- run: \`${opts.runId}\``);
  lines.push(`- events: ${records.length}`);
  if (typeof opts.bytes === "number") {
    lines.push(`- jsonl bytes: ${opts.bytes}`);
  }
  lines.push(`- wall: ${wallMs} ms`);
  lines.push("");

  // --- tool calls -----------------------------------------------------
  type ToolRow = {
    name: string;
    args: string;
    callId: string;
    addedT: number;
    doneT: number | null;
    outputT: number | null;
    output: string | null;
  };
  const tools = new Map<string, ToolRow>();
  const toolOrder: string[] = [];
  const reasoning = new Map<string, { len: number; head: string; firstT: number }>();
  const reasoningOrder: string[] = [];
  const messages = new Map<string, { text: string; firstT: number }>();
  const messageOrder: string[] = [];
  const turns: Array<{ n: number; kind: "start" | "end"; t: number }> = [];

  for (const { t, event } of records) {
    const type = typeof event.type === "string" ? event.type : "(unknown)";
    if (type === "turn.start" || type === "turn.end") {
      turns.push({ n: Number(event.turnNumber ?? 0), kind: type === "turn.start" ? "start" : "end", t });
      continue;
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = asRecord(event.item);
      if (item && item.type === "function_call") {
        const callId = typeof item.callId === "string" ? item.callId : `idx-${tools.size}`;
        let row = tools.get(callId);
        if (!row) {
          row = {
            name: typeof item.name === "string" ? item.name : "(unknown tool)",
            args: "",
            callId,
            addedT: t,
            doneT: null,
            outputT: null,
            output: null,
          };
          tools.set(callId, row);
          toolOrder.push(callId);
        }
        if (typeof item.arguments === "string") row.args = item.arguments;
        if (type === "response.output_item.done") row.doneT = t;
      }
      continue;
    }
    if (type === "tool.call_output") {
      const output = asRecord(event.output);
      const callId = typeof output?.callId === "string" ? output.callId : "";
      const row = callId ? tools.get(callId) : undefined;
      if (row) {
        row.outputT = t;
        row.output =
          typeof output?.output === "string" ? output.output : JSON.stringify(output?.output ?? null);
      }
      continue;
    }
    if (type === "response.reasoning_text.delta") {
      const itemId = typeof event.itemId === "string" ? event.itemId : "reasoning";
      const text = typeof event.delta === "string" ? event.delta : "";
      let r = reasoning.get(itemId);
      if (!r) {
        r = { len: 0, head: "", firstT: t };
        reasoning.set(itemId, r);
        reasoningOrder.push(itemId);
      }
      r.len += text.length;
      if (r.head.length < PREVIEW_CHARS) r.head += text;
      continue;
    }
    if (type === "response.output_text.delta") {
      const itemId = typeof event.itemId === "string" ? event.itemId : "message";
      const text = typeof event.delta === "string" ? event.delta : "";
      let m = messages.get(itemId);
      if (!m) {
        m = { text: "", firstT: t };
        messages.set(itemId, m);
        messageOrder.push(itemId);
      }
      m.text += text;
      continue;
    }
  }

  // Tool calls section.
  lines.push(`## Tool calls (${toolOrder.length})`);
  lines.push("");
  if (toolOrder.length === 0) {
    lines.push("_no tool calls_");
    lines.push("");
  }
  for (const callId of toolOrder) {
    const row = tools.get(callId)!;
    const duration =
      row.outputT !== null
        ? `${row.outputT - row.addedT}ms`
        : row.doneT !== null
          ? `${row.doneT - row.addedT}ms (no result)`
          : "pending";
    lines.push(`### \`${row.name}\` — ${duration}`);
    lines.push("");
    lines.push("- args: ```" + preview(row.args) + "```");
    if (row.output !== null) {
      lines.push("- result: ```" + preview(row.output) + "```");
    } else {
      lines.push("- result: _(none recorded)_");
    }
    lines.push("");
  }

  // Reasoning blocks section.
  lines.push(`## Reasoning (${reasoningOrder.length})`);
  lines.push("");
  if (reasoningOrder.length === 0) {
    lines.push("_no reasoning deltas_");
    lines.push("");
  }
  for (const itemId of reasoningOrder) {
    const r = reasoning.get(itemId)!;
    lines.push(
      `- +${r.firstT}ms \`${itemId}\`: ${r.len} chars — ${preview(r.head.replace(/\s+/g, " ").trim(), PREVIEW_CHARS)}`,
    );
  }
  lines.push("");

  // Message deltas section.
  lines.push(`## Messages (${messageOrder.length})`);
  lines.push("");
  if (messageOrder.length === 0) {
    lines.push("_no message deltas_");
    lines.push("");
  }
  for (const itemId of messageOrder) {
    const m = messages.get(itemId)!;
    lines.push(
      `- +${m.firstT}ms \`${itemId}\`: ${m.text.length} chars — ${preview(m.text.replace(/\s+/g, " ").trim(), PREVIEW_CHARS)}`,
    );
  }
  lines.push("");

  // Turn timeline.
  if (turns.length > 0) {
    lines.push("## Turns");
    lines.push("");
    for (const turn of turns) {
      lines.push(`- +${turn.t}ms turn.${turn.kind} #${turn.n}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
