// `bun run replay:verify [sample-dir]` — the replay comparison check.
//
// A fixed sample carries a recording and the posted output the recorded
// attempt produced. This script replays the recording, re-parses the
// response through the real narrate parser, and compares the posted shape
// byte for byte. A difference is either a recording change (the model
// request hash no longer matches) or a pure-stage change in the code —
// the script prints the first differing field so the diff can be
// attributed instead of guessed.
//
// Default sample: benchmark/replay/pure-stage-sample, the fixed sample
// committed with #1004. The sample's expected.json carries the digests;
// benchmark/replay/README.md records the evidence.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../src/lib/canonical.ts";
import { compareCodeUnit } from "../src/lib/strings.ts";
import { parseReviewOutput } from "../src/lib/openrouter/parser.ts";
import { openReplayRuntime } from "../src/lib/replay.ts";

const DEFAULT_SAMPLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../benchmark/replay/pure-stage-sample",
);

type Expected = {
  model_request: {
    model: string;
    prompt: string;
    system?: string;
    temperature?: number;
  };
  response_sha256: string;
  posted: {
    summary: string;
    confidence: string;
    inline_comments: unknown[];
  };
  posted_sha256: string;
  tool: {
    tool: string;
    args: unknown;
    result: unknown;
  };
};

export type ReplayVerifyResult = {
  sample: string;
  model_text_sha256: string;
  posted_sha256: string;
  expected_posted_sha256: string;
  matches: boolean;
  differences: string[];
  unused_recorded_rows: number;
};

function sha256(value: unknown): string {
  return createHash("sha256")
    .update(new TextEncoder().encode(canonicalJson(value)))
    .digest("hex");
}

function firstDifference(expected: unknown, actual: unknown, prefix = ""): string | null {
  if (JSON.stringify(expected) === JSON.stringify(actual)) return null;
  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    const keys = new Set([
      ...Object.keys(expected as Record<string, unknown>),
      ...Object.keys(actual as Record<string, unknown>),
    ]);
    for (const key of [...keys].sort(compareCodeUnit)) {
      const diff = firstDifference(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        prefix ? `${prefix}.${key}` : key,
      );
      if (diff) return diff;
    }
  }
  return `${prefix || "(root)"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

export async function verifyReplaySample(
  sampleDir: string = DEFAULT_SAMPLE,
): Promise<ReplayVerifyResult> {
  const expected = JSON.parse(
    await fs.readFile(path.join(sampleDir, "expected.json"), "utf8"),
  ) as Expected;
  const replay = await openReplayRuntime(sampleDir);
  const result = await replay.model(expected.model_request);
  const parsed = parseReviewOutput(result.text);
  const posted = {
    summary: parsed.summary,
    confidence: parsed.confidence,
    inline_comments: parsed.inlineComments,
  };
  const postedDigest = sha256(posted);
  const differences: string[] = [];
  if (parsed.parseError) differences.push(`parse: ${parsed.parseError}`);
  const postedDiff = firstDifference(expected.posted, posted);
  if (postedDiff) differences.push(`posted ${postedDiff}`);
  if (postedDigest !== expected.posted_sha256) {
    differences.push(
      `posted_sha256: expected ${expected.posted_sha256}, got ${postedDigest}`,
    );
  }
  const tool = await replay.tool(expected.tool.tool, expected.tool.args);
  const toolDiff = firstDifference(expected.tool.result, tool);
  if (toolDiff) differences.push(`tool ${toolDiff}`);
  const report = replay.report();
  // Unused rows are reported, not treated as a mismatch. This verifier
  // replays the calls its sample scopes to; a full-attempt recording can
  // legitimately carry other stages' rows. The sample's expected shape,
  // not the recording's row count, is the contract being checked.
  return {
    sample: sampleDir,
    model_text_sha256: sha256(result.text),
    posted_sha256: postedDigest,
    expected_posted_sha256: expected.posted_sha256,
    matches: differences.length === 0,
    differences,
    unused_recorded_rows:
      report.unused_model_calls.length + report.unused_tool_calls.length,
  };
}

async function main(): Promise<void> {
  const sampleDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_SAMPLE;
  const result = await verifyReplaySample(sampleDir);
  console.log(`[replay] sample:        ${result.sample}`);
  console.log(`[replay] model text:    ${result.model_text_sha256}`);
  console.log(`[replay] posted output: ${result.posted_sha256}`);
  console.log(`[replay] expected:      ${result.expected_posted_sha256}`);
  console.log(
    `[replay] unused rows:   ${result.unused_recorded_rows} (not a mismatch; a full-attempt recording may contain stages this verifier does not replay)`,
  );
  if (!result.matches) {
    for (const difference of result.differences) console.error(`[replay] DIFF ${difference}`);
    process.exit(1);
  }
  console.log("[replay] byte-identical posted output");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(`[replay] verify failed: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}