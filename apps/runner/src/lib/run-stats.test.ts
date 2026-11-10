// run-stats tests (BOOP-135): the collection execs parse real
// command output shapes, the wire body maps the collected draft
// field-by-field, and a run with no structural index reports
// codegraph_initialized:false with NULL index fields — not zeros.
// The body validates against the mirrored zod schema, which pins
// the runner's side of the BOOP-134 struct.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectRepoShape,
  collectDiffShape,
  buildRunStatsBody,
  runStatsWireSchema,
  type RunStatsDraft,
} from "./run-stats.ts";
import type { ExecFileLike } from "../types.ts";

function execScript(script: Record<string, string>): ExecFileLike {
  return (async (cmd: string, args: string[]) => {
    const key = `${cmd} ${args.join(" ")}`;
    const out = script[key];
    if (out === undefined) {
      return { stdout: "", stderr: "not mocked", exitCode: 1 };
    }
    return { stdout: out, stderr: "", exitCode: 0 };
  }) as ExecFileLike;
}

test("collectRepoShape parses ls-files line count and du -sk kilobytes", async () => {
  const execFile = execScript({
    "git ls-files": "src/a.ts\nsrc/b.ts\nREADME.md\n",
    "du -sk /work/repo": "12\t/work/repo\n",
  });
  const draft = await collectRepoShape(execFile, "/work/repo");
  assert.equal(draft.fileCount, 3);
  // du -sk reports kilobytes; the wire shape is bytes.
  assert.equal(draft.repoSizeBytes, 12 * 1024);
});

test("collectRepoShape leaves fields unset when the execs fail", async () => {
  const execFile = execScript({});
  const draft = await collectRepoShape(execFile, "/work/repo");
  assert.equal(draft.fileCount, undefined);
  assert.equal(draft.repoSizeBytes, undefined);
});

test("collectDiffShape sums numstat and skips binary rows", async () => {
  const execFile = execScript({
    "git diff --numstat main...HEAD": [
      "12\t3\tsrc/a.ts",
      "0\t0\tbinary.png",
      "-\t-\tassets/logo.png",
      "",
    ].join("\n"),
  });
  const draft = await collectDiffShape(execFile, "/work/repo", "main...HEAD");
  assert.equal(draft.diffFiles, 3);
  assert.equal(draft.diffInsertions, 12);
  assert.equal(draft.diffDeletions, 3);
});

test("collectDiffShape reports a measured empty diff as zeros", async () => {
  // A successful read over a range that touches nothing is a fact.
  // It must be told apart from the failed read below, so the numbers
  // are present and zero — not absent.
  const execFile = execScript({ "git diff --numstat main...HEAD": "" });
  const draft = await collectDiffShape(execFile, "/work/repo", "main...HEAD");
  assert.equal(draft.diffFiles, 0);
  assert.equal(draft.diffInsertions, 0);
  assert.equal(draft.diffDeletions, 0);
  assert.equal(draft.measuredRange, "main...HEAD");
});

test("collectDiffShape leaves fields unset when the range fails", async () => {
  const execFile = execScript({});
  const draft = await collectDiffShape(execFile, "/work/repo", "main...HEAD");
  assert.equal(draft.diffFiles, undefined);
  assert.equal(draft.measuredRange, undefined);
});

test("buildRunStatsBody maps fields and omits graph counts when disabled", () => {
  const draft: RunStatsDraft = {
    repoSizeBytes: 12_288,
    fileCount: 495,
    diffFiles: 3,
    diffInsertions: 120,
    diffDeletions: 7,
  };
  const body = buildRunStatsBody(draft, null);
  assert.deepEqual(body, {
    codegraph_initialized: false,
    repo_size_bytes: 12_288,
    file_count: 495,
    diff_files: 3,
    diff_insertions: 120,
    diff_deletions: 7,
  });
  // The disabled-graph body must parse against the wire schema
  // with no graph fields at all — not zero-filled ones.
  assert.ok(runStatsWireSchema.safeParse(body).success);
});

test("buildRunStatsBody maps the structural index field-by-field", () => {
  const body = buildRunStatsBody(
    { fileCount: 495, tokenadeIndexError: undefined },
    {
      fileCount: 495,
      symbolCount: 8497,
      dbSizeBytes: 33_030_144,
      indexMs: 4600,
    },
  );
  assert.equal(body.codegraph_initialized, true);
  assert.equal(body.codegraph_files, 495);
  assert.equal(body.codegraph_nodes, 8497);
  assert.equal(body.codegraph_db_bytes, 33_030_144);
  assert.equal(body.codegraph_index_ms, 4600);
  // The Tokenade index reports no edge count: absent, never a made-up 0.
  assert.equal(body.codegraph_edges, undefined);
  assert.ok(runStatsWireSchema.safeParse(body).success);
});

test("a failed index build reports its reason and no index fields", () => {
  const body = buildRunStatsBody(
    { tokenadeIndexError: "tokenade index did not reach the index store (stored: false)" },
    null,
  );
  assert.equal(body.codegraph_initialized, false);
  assert.equal(body.codegraph_error, "tokenade index did not reach the index store (stored: false)");
  assert.equal(body.codegraph_files, undefined);
  assert.equal(body.codegraph_index_ms, undefined);
  assert.ok(runStatsWireSchema.safeParse(body).success);
});

test("an unreadable database size is absent, not zero", () => {
  const body = buildRunStatsBody(
    {},
    { fileCount: 1, symbolCount: 2, dbSizeBytes: null, indexMs: 3 },
  );
  assert.equal("codegraph_db_bytes" in body, false);
  assert.ok(runStatsWireSchema.safeParse(body).success);
});

test("buildRunStatsBody parses against the mirrored BOOP-134 schema", () => {
  const body = buildRunStatsBody(
    { repoSizeBytes: 12_288, fileCount: 495 },
    {
      fileCount: 495,
      symbolCount: 8497,
      dbSizeBytes: 33_030_144,
      indexMs: 4600,
    },
  );
  const parsed = runStatsWireSchema.parse(body);
  assert.equal(parsed.codegraph_initialized, true);
});

// --- BOOP-329: the review depth on the run's stats -------------------

test("the review depth rides the run's stats (BOOP-329)", () => {
  const body = buildRunStatsBody({ reviewDepth: "plus" }, null);
  assert.equal(body.review_depth, "plus");
  // The body must parse against the receiver's schema: the runner
  // half of the handoff is verified here, not only on the receiver
  // side.
  assert.equal(runStatsWireSchema.safeParse(body).success, true);
});

test("a run with no depth reports no depth (BOOP-329)", () => {
  const body = buildRunStatsBody({}, null);
  assert.equal("review_depth" in body, false);
});

test("the stats schema accepts only the three depth tiers (BOOP-329)", () => {
  for (const tier of ["base", "plus", "apex"]) {
    const parsed = runStatsWireSchema.safeParse({
      codegraph_initialized: false,
      review_depth: tier,
    });
    assert.equal(parsed.success, true, `${tier} must be a valid depth`);
  }
  const bad = runStatsWireSchema.safeParse({
    codegraph_initialized: false,
    review_depth: "apexx",
  });
  assert.equal(bad.success, false, "an unknown depth must not pass the schema");
});

test("collectRepoShape gives ls-files room for a monorepo's file list", async () => {
  // `git ls-files` prints one line per tracked file, and a monorepo
  // carries well over 10,000 of them. Node's default 1 MB buffer
  // overflows on those repos, and the overflow arrives as
  // "stdout maxBuffer length exceeded" — the file count is then
  // simply absent, with no hint that the repo was too big rather
  // than the count broken. On 2026-10-21 a 10,801-file repo lost
  // its file count this way.
  //
  // The fake models node's maxBuffer semantics — stdout longer than
  // the `maxBuffer` the caller passed rejects with exactly that
  // error — so this test exercises the failure mode, not the option
  // value: a caller that dropped the option, or shrank it below the
  // payload, fails here the way production failed the run.
  const lines = Array.from({ length: 60_000 }, (_, i) => `pkg/src/module-${i}.ts`);
  const bigStdout = `${lines.join("\n")}\n`;
  // The payload must overflow node's 1 MB default for this test to
  // say anything; if the fixture drifts under it, fail loudly here.
  assert.ok(
    bigStdout.length > 1 << 20,
    `fixture drifted: ${bigStdout.length} bytes no longer overflow node's default buffer`,
  );
  const execFile = (async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
    if (cmd === "git" && args[0] === "ls-files") {
      const maxBuffer = Number(opts?.maxBuffer ?? 1 << 20);
      if (bigStdout.length > maxBuffer) {
        throw new Error("stdout maxBuffer length exceeded");
      }
      return { stdout: bigStdout, stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  const draft = await collectRepoShape(execFile, "/work/repo");
  assert.equal(
    draft.fileCount,
    lines.length,
    "the file count must survive a stdout larger than node's default buffer",
  );
});
