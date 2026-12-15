// Local OpenAI-compatible upstream for the OpenCode host tests.
//
// The host talks to it as if it were OpenRouter (the provider's
// baseURL is pointed here), so the real session loop, tool dispatch,
// usage mapping and error shapes are exercised with no network. Each
// test supplies a script: given the request body and its index, what
// to answer.

import http from "node:http";
import type { AddressInfo } from "node:net";

export type Reply =
  | { kind: "tool"; name: string; args: unknown }
  | { kind: "text"; text: string; usage?: { prompt_tokens: number; completion_tokens: number } }
  | { kind: "empty" }
  | { kind: "status"; status: number; body: string }
  | { kind: "hang" };

export type ModelRequest = {
  model?: string;
  messages?: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ type: string; function: { name: string } }>;
  temperature?: number;
  max_completion_tokens?: number;
  [key: string]: unknown;
};

export type Upstream = {
  baseURL: string;
  requests: ModelRequest[];
  close: () => Promise<void>;
};

const MODEL = "openrouter/auto";

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
}

function chunk(delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: "gen-1",
    object: "chat.completion.chunk",
    created: 0,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  };
}

export async function startUpstream(
  script: (body: ModelRequest, index: number) => Reply,
): Promise<Upstream> {
  const requests: ModelRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const srv = http.createServer((req, res) => {
    if (req.method !== "POST") {
      // OpenCode 2.5 probes GET /v1/models/user on provider startup; ignore
      // catalog discovery requests so `requests` tracks model calls only.
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: ModelRequest = {};
      try {
        body = JSON.parse(raw) as ModelRequest;
      } catch {
        body = {};
      }
      requests.push(body);
      const reply = script(body, requests.length - 1);
      if (reply.kind === "hang") return;
      if (reply.kind === "status") {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(reply.body);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (reply.kind === "tool") {
        res.end(
          sse([
            chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${requests.length}`,
                    type: "function",
                    function: { name: reply.name, arguments: JSON.stringify(reply.args) },
                  },
                ],
              },
              null,
            ),
            chunk({}, "tool_calls"),
            { id: "gen-1", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [],
              usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } },
          ]),
        );
        return;
      }
      if (reply.kind === "empty") {
        res.end(sse([chunk({}, "stop")]));
        return;
      }
      const usage = reply.usage ?? { prompt_tokens: 11, completion_tokens: 3 };
      res.end(
        sse([
          chunk({ role: "assistant", content: reply.text }, null),
          chunk({}, "stop"),
          { id: "gen-1", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [],
            usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } },
        ]),
      );
    });
  });
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

export const MODEL_ID = MODEL;
