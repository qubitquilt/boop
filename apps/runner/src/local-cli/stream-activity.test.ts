import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { normalizeEvent } from "../lib/llm/stream_events.ts";
import {
  formatStreamActivity,
  readStreamActivity,
} from "./stream-activity.ts";

test("stream activity surfaces reasoning, tools, and messages", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "boop-stream-activity-"));
  const stage = path.join(root, "api-surface");
  await fs.mkdir(stage, { recursive: true });
  const sessionID = "session-1";
  const toolStarted = normalizeEvent(
    {
      type: "session.tool.input.started",
      data: { sessionID, id: "call-1", name: "read_file" },
    },
    sessionID,
  )[0];
  const toolDone = normalizeEvent(
    {
      type: "session.tool.input.ended",
      data: {
        sessionID,
        id: "call-1",
        name: "read_file",
        input: { path: "src/index.ts" },
      },
    },
    sessionID,
  )[0];
  const lines = [
    {
      t: 10,
      event: {
        type: "response.reasoning_text.delta",
        itemId: "reason-1",
        delta: "Checking the changed path",
      },
    },
    { t: 20, event: toolStarted },
    { t: 21, event: toolDone },
    {
      t: 30,
      event: {
        type: "response.output_text.delta",
        itemId: "message-1",
        delta: "The route is guarded",
      },
    },
  ].map((row) => JSON.stringify(row));
  await fs.writeFile(path.join(stage, "api-surface.jsonl"), `${lines.join("\n")}\n`);

  const activity = await readStreamActivity(root, 6);
  assert.equal(activity.length, 3);
  const rendered = activity.map(formatStreamActivity).join("\n");
  assert.match(rendered, /reasoning · api-surface\/reason-1: Checking/);
  assert.match(rendered, /tool · api-surface\/read_file: .*src\/index\.ts/);
  assert.match(rendered, /message · api-surface\/message-1: The route is guarded/);

  await fs.rm(root, { recursive: true, force: true });
});

test("stream activity tolerates a missing or partial stream", async () => {
  assert.deepEqual(await readStreamActivity(undefined), []);
  assert.deepEqual(await readStreamActivity("/definitely/missing"), []);
});
