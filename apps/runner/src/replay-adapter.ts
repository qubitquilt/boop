// `bun src/replay-adapter.ts` — the bench adapter in replay mode (#1004).
//
// The ReviewBench adapter's contract is unchanged: RB_* names the pull
// request, RB_REPO is the checkout at RB_HEAD, and RB_OUT is the findings
// file. RB_REPLAY_DIR names the recording for this pull request:
//
//   model-calls.jsonl | .json    #1003's model-call ledger
//   tool-calls.jsonl  | .json    #1003's tool-call ledger
//   artifacts/<filename>         the bodies the ledger names
//
// Every model call and recorded tool invocation is served from the
// recording. A lookup miss throws before the adapter writes a findings
// file, so a replay that cannot be reproduced fails closed instead of
// posting an output nobody recorded. The Decisions API is not part of
// the #1003 ledgers; any attempted decision is counted as a miss, never
// disabled or sent live.

import { fileURLToPath } from "node:url";

import { runBenchAdapter, BenchContractError } from "./bench-adapter.ts";
import { openReplayRuntime } from "./lib/replay.ts";

function requireReplayDir(env: NodeJS.ProcessEnv): string {
  const dir = (env.RB_REPLAY_DIR ?? "").trim();
  if (dir === "") {
    throw new BenchContractError("missing RB_REPLAY_DIR — replay mode requires a recording directory");
  }
  return dir;
}

async function main(): Promise<void> {
  const dir = requireReplayDir(process.env);
  const replay = await openReplayRuntime(dir);
  console.log(`[bench] replay: ${dir}`);
  const result = await runBenchAdapter(process.env, { replay });
  const report = replay.report();
  console.log(
    `[bench] replay report: ${report.model_hits}/${report.recorded_model_calls} model call(s),` +
      ` ${report.tool_hits}/${report.recorded_tool_calls} tool call(s),` +
      ` misses ${report.model_misses + report.tool_misses + report.decision_misses},` +
      ` unused ${report.unused_model_calls.length + report.unused_tool_calls.length}`,
  );
  console.log(`[bench] replay findings: ${result.findingsPath}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error(`[bench] replay failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
}