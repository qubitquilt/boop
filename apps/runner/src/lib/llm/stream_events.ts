// Normalize OpenCode session events into the stream digest's vocabulary.
//
// lib/streams.ts renders the operator digest from OpenResponses-style
// records (response.output_text.delta, response.output_item.*,
// tool.call_output, response.reasoning_text.delta, turn.*). The host
// emits its own session event names. This module is the single mapping
// between them, so the digest stays untouched and the JSONL keeps one
// stable shape.

export type StreamRecord = Record<string, unknown>;

type HostEvent = {
  type?: string;
  data?: Record<string, unknown>;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Maps one host event to zero or more digest records. `sessionID`
 * filters events from other sessions sharing the event stream.
 */
export function normalizeEvent(event: HostEvent, sessionID: string): StreamRecord[] {
  const data = event.data ?? {};
  if (data.sessionID !== sessionID) return [];
  switch (event.type) {
    case "session.step.started":
      return [{ type: "turn.start", turnNumber: data.ordinal ?? 0 }];
    case "session.step.ended":
      return [{ type: "turn.end", turnNumber: data.ordinal ?? 0 }];
    case "session.text.delta":
      return [
        {
          type: "response.output_text.delta",
          itemId: String(data.assistantMessageID ?? "message"),
          delta: text(data.delta),
        },
      ];
    case "session.reasoning.delta":
      return [
        {
          type: "response.reasoning_text.delta",
          itemId: String(data.assistantMessageID ?? "reasoning"),
          delta: text(data.delta),
        },
      ];
    case "session.tool.input.started":
      return [
        {
          type: "response.output_item.added",
          item: {
            type: "function_call",
            callId: String(data.id ?? ""),
            name: text(data.name),
            arguments: "",
          },
        },
      ];
    case "session.tool.input.ended":
      return [
        {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            callId: String(data.id ?? ""),
            name: text(data.name),
            arguments: JSON.stringify(data.input ?? {}),
          },
        },
      ];
    case "session.tool.success":
      return [
        {
          type: "tool.call_output",
          output: { callId: String(data.id ?? ""), output: contentText(data.content) },
        },
      ];
    case "session.tool.failed":
      return [
        {
          type: "tool.call_output",
          output: {
            callId: String(data.id ?? ""),
            output: `error: ${JSON.stringify(data.error ?? data.metadata ?? "failed")}`,
          },
        },
      ];
    default:
      return [];
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((part) => {
      if (part && typeof part === "object") {
        const p = part as { type?: string; text?: string; uri?: string };
        if (typeof p.text === "string") return p.text;
        if (typeof p.uri === "string") return `[file ${p.uri}]`;
      }
      return typeof part === "string" ? part : "";
    })
    .join("");
}
