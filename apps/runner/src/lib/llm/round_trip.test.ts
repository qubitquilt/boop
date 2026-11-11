// End-to-end round trip through the production pieces, minus the network.
//
// A real repository on disk, the production read_file tool, the
// embedded OpenCode host, a scripted upstream that behaves like a model
// (it reads the PR's file, then answers in the review format), and the
// real review parser on the answer. The stage tests stub this chain at
// the seams; this one does not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { callAgent } from "./call.ts";
import { closeEngine } from "./host.ts";
import { buildAgentTools } from "../tools.ts";
import { parseReviewOutput } from "../openrouter/parser.ts";
import { startUpstream, type ModelRequest } from "../opencode/loop_upstream_test_helpers.ts";
import type { ExecFileLike, FsLike } from "../../types.ts";

const run = promisify(execFile);

const SUMMARY = [
  "## TL;DR",
  "The change adds a helper that is never checked for a missing argument. One follow-up is worth making before the next change.",
  "",
  "## Findings",
  "",
  "| ID | Tier | File : Line | Summary |",
  "|----|------|-------------|---------|",
  "| F1 | 🟡 Follow-up | `src/add.ts:2` | no guard for a missing argument |",
].join("\n");

test("a read-then-answer review round trips through the real tools and parser", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "boop-rt-repo-"));
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "boop-rt-loc-"));
  await fs.mkdir(path.join(repo, "src"));
  await fs.writeFile(path.join(repo, "src", "add.ts"), "export function add(a, b) {\n  return a + b;\n}\n");

  const upstream = await startUpstream((body: ModelRequest, i: number) => {
    if (i === 0) return { kind: "tool", name: "read_file", args: { path: "src/add.ts" } };
    return {
      kind: "text",
      text: ["=== SUMMARY ===", SUMMARY, "=== INLINE COMMENTS ===", "src/add.ts:2: guard the arguments", "=== CONFIDENCE ===", "high", "=== END ==="].join("\n"),
    };
  });

  const realFs: FsLike = {
    readFile: (p, enc) => fs.readFile(p, enc as "utf8") as Promise<string>,
    writeFile: (p, body, opts) => fs.writeFile(p, body, opts),
    unlink: (p) => fs.unlink(p),
    rm: (p, opts) => fs.rm(p, opts),
    mkdir: (p, opts) => fs.mkdir(p, opts).then(() => undefined),
    stat: async (p) => {
      const s = await fs.stat(p);
      return { mtimeMs: s.mtimeMs, size: s.size };
    },
    realpath: (p) => fs.realpath(p),
  } as FsLike;
  const realExec: ExecFileLike = async (cmd, args, opts) => {
    const r = await run(cmd, args, { cwd: (opts as { cwd?: string } | undefined)?.cwd, maxBuffer: 1 << 20 });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: 0 };
  };

  try {
    const tools = buildAgentTools({ toolsEnabled: true } as never, {
      paths: { repoDir: repo },
      fs: realFs,
      execFile: realExec,
      diffRange: "HEAD",
    } as never);
    const result = await callAgent("review the change", {
      model: "openrouter/auto",
      env: {
        OPENROUTER_API_KEY: "k",
        BOOP_LLM_BASE_URL: upstream.baseURL,
        BOOP_OPENCODE_LOCATION: scratch,
        BOOP_OPENCODE_DB: path.join(scratch, "db.sqlite"),
      },
      tools: tools as never,
      timeoutMs: 20_000,
      log: () => undefined,
      errlog: () => undefined,
    } as never);

    // The tool ran against the real file: the second request carries its content.
    const toolResult = (upstream.requests[1]?.messages ?? [])
      .filter((m) => m.role === "tool")
      .map((m) => String(m.content))
      .join("\n");
    assert.match(toolResult, /return a \+ b/, "read_file returned the file's contents to the model");

    const review = parseReviewOutput(result.text);
    assert.equal(review.parseError, null, `parser rejected: ${review.parseError}`);
    assert.match(review.summary, /## TL;DR/);
    assert.equal(review.confidence, "high");
    assert.deepEqual(review.inlineComments, [{ path: "src/add.ts", line: 2, body: "guard the arguments" }]);
  } finally {
    await upstream.close();
    await closeEngine();
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
