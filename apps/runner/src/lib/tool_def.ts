// Runner-owned tool definition.
//
// The agent tools (run_command, read_file, git_diff, code_search,
// git_log, edit_file, read_learnings, edit_learnings) are defined here
// instead of with the @openrouter/agent SDK. The shape is the one the
// SDK produced — `{ type: "function", function: { name, description,
// inputSchema, execute, timeoutMs?, maxConcurrency? } }` — so
// instrumentTools (run_events.ts) and the call adapter read it
// unchanged. The backend that runs the model (lib/opencode/) owns
// input validation, the per-tool deadline, and the concurrency cap.

import type { ZodType } from "zod";

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: ZodType;
  execute: (input: never) => unknown;
  timeoutMs?: number;
  maxConcurrency?: number;
};

export type ToolWrapper = {
  type: "function";
  function: ToolDefinition;
};

export function tool(definition: ToolDefinition): ToolWrapper {
  return { type: "function", function: definition };
}
