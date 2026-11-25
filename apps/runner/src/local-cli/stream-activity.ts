// Live activity extracted from the runner's per-stage stream files.
//
// The runner writes one JSONL file per model call. It contains the
// reasoning deltas, tool calls, and assistant text for that call. The
// terminal reads the tails of those files so the operator can expand
// what an expert is doing without waiting for the artifact to close.

import fs from "node:fs/promises";
import path from "node:path";

export type StreamActivity = {
  atMs: number;
  orderMs: number;
  kind: "reasoning" | "tool" | "message";
  label: string;
  text: string;
};

type StreamEvent = {
  t?: unknown;
  type?: unknown;
  itemId?: unknown;
  delta?: unknown;
  item?: unknown;
  output?: unknown;
};

function preview(value: unknown, max = 120): string {
  const text =
    typeof value === "string"
      ? value
      : value === undefined || value === null
        ? ""
        : JSON.stringify(value);
  const oneLine = text
    // Model output is data, never terminal control sequences.
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readTail(file: string, maxBytes = 64 * 1024): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    const length = Math.max(0, stat.size);
    const start = Math.max(0, length - maxBytes);
    const buffer = Buffer.alloc(length - start);
    if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

function eventsFrom(raw: string): StreamActivity[] {
  const reasoning = new Map<
    string,
    { text: string; atMs: number }
  >();
  const messages = new Map<
    string,
    { text: string; atMs: number }
  >();
  const tools = new Map<
    string,
    { name: string; args: string; atMs: number }
  >();

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { t?: unknown; event?: unknown };
      const event = asRecord(record.event) as StreamEvent | null;
      if (!event) continue;
      const atMs = typeof record.t === "number" ? record.t : 0;
      const type = typeof event.type === "string" ? event.type : "";

      if (type === "response.reasoning_text.delta") {
        const id = typeof event.itemId === "string" ? event.itemId : "reasoning";
        const current = reasoning.get(id) || { text: "", atMs };
        current.text += typeof event.delta === "string" ? event.delta : "";
        current.atMs = atMs;
        reasoning.set(id, current);
      } else if (type === "response.output_text.delta") {
        const id = typeof event.itemId === "string" ? event.itemId : "message";
        const current = messages.get(id) || { text: "", atMs };
        current.text += typeof event.delta === "string" ? event.delta : "";
        current.atMs = atMs;
        messages.set(id, current);
      } else if (
        type === "response.output_item.added" ||
        type === "response.output_item.done"
      ) {
        const item = asRecord(event.item);
        if (item?.type === "function_call") {
          const id =
            typeof item.callId === "string" ? item.callId : `tool-${tools.size}`;
          const current = tools.get(id);
          tools.set(id, {
            name:
              typeof item.name === "string"
                ? item.name
                : current?.name || "tool",
            args:
              typeof item.arguments === "string" && item.arguments
                ? item.arguments
                : current?.args || "",
            atMs,
          });
        }
      }
    } catch {
      // A partial final line is expected while a stream is being written.
    }
  }

  const out: StreamActivity[] = [];
  for (const [id, value] of reasoning) {
    const text = preview(value.text);
    if (text) {
      out.push({
        atMs: value.atMs,
        orderMs: value.atMs,
        kind: "reasoning",
        label: id,
        text,
      });
    }
  }
  for (const [id, value] of messages) {
    const text = preview(value.text);
    if (text) {
      out.push({
        atMs: value.atMs,
        orderMs: value.atMs,
        kind: "message",
        label: id,
        text,
      });
    }
  }
  for (const value of tools.values()) {
    const text = preview(value.args);
    if (text) {
      out.push({
        atMs: value.atMs,
        orderMs: value.atMs,
        kind: "tool",
        label: value.name,
        text,
      });
    }
  }
  return out;
}

export async function readStreamActivity(
  streamsDir: string | undefined,
  limit = 6,
): Promise<StreamActivity[]> {
  if (!streamsDir) return [];
  try {
    const entries = await fs.readdir(streamsDir, { withFileTypes: true });
    const files: Array<{ path: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(streamsDir, entry.name);
      for (const name of await fs.readdir(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const file = path.join(dir, name);
        const stat = await fs.stat(file);
        files.push({ path: file, mtimeMs: stat.mtimeMs });
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const activities: StreamActivity[] = [];
    for (const file of files.slice(0, 6)) {
      const raw = await readTail(file.path);
      const events = eventsFrom(raw);
      const stage = path.basename(file.path, ".jsonl");
      for (const event of events) {
        activities.push({
          ...event,
          label: `${stage}/${event.label}`,
          orderMs: file.mtimeMs + event.atMs / 1_000_000,
        });
      }
    }
    activities.sort((a, b) => b.orderMs - a.orderMs);
    return activities.slice(0, limit);
  } catch {
    return [];
  }
}

export function formatStreamActivity(activity: StreamActivity): string {
  const prefix =
    activity.kind === "reasoning"
      ? "reasoning"
      : activity.kind === "tool"
        ? "tool"
        : "message";
  return `${prefix} · ${activity.label}: ${activity.text}`;
}
