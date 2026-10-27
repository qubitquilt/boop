// Round-trip composition (BOOP-381 review F4, PR #722): the artifact
// writer persists a posted finding's `snippet` verbatim into
// findings.json; the prior-findings reader threads it into the
// classifier; the classifier re-anchors the finding at its new
// position. Each half is tested in isolation elsewhere; this pins the
// chain — a rename of the field on the write side fails here instead
// of silently degrading re-anchoring to the line-only path.
//
// It also carries the source pin for the local review script's
// previous-head derivation (BOOP-381 review O3): review.ts is
// tsc-invisible (tsconfig excludes scripts/**) and unimportable in a
// test (main() runs at module load), so its use of the shared
// readable-ledger picker is pinned by source text, the same pattern
// the BOOP-356 tests use.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { writeArtifact, type ArtifactMeta } from "./artifact-writer.ts";
import { makeArtifactRecorder } from "./artifact-octokit.ts";
import {
  classifyPriorFindings,
  readPriorFindingsFromMetaDir,
} from "../src/lib/prior_findings.ts";
import type { Finding } from "../src/types.ts";

const PRIOR_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CURRENT_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const noopLog = () => {};

const fixtureMeta = (outDir: string): ArtifactMeta => ({
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 722,
  prHeadSha: PRIOR_SHA,
  prBaseRef: "main",
  prUrl: "https://github.com/qubitquilt/boop/pull/722",
  startedAt: "2026-10-26T19:00:00.000Z",
  finishedAt: "2026-10-26T19:01:00.000Z",
  durationMs: 60_000,
  model: "test-model",
  toolsEnabled: true,
  debug: false,
  inlineCount: 1,
  confidence: "medium",
  parseFailed: false,
  outDir,
  reviewId: "prior-run-uuid",
});

// The same git fake shape the classifier tests use: `git show`
// keyed by ref:path, an empty diff.
function gitDeps(files: Record<string, { prev?: string; head: string }>) {
  return {
    currentCtx: () => ({ repoDir: "/work/repo", previousHeadSha: PRIOR_SHA }),
    execFile: async (_bin: string, args: string[]) => {
      const spec = args[0] === "show" ? args[1] : "";
      const [ref, ...rest] = spec.split(":");
      const f = rest.join(":");
      if (args[0] === "diff") return { stdout: "", stderr: "" };
      if (args[0] !== "show") throw new Error(`unexpected git call: ${args.join(" ")}`);
      const entry = files[f];
      if (!entry) throw new Error(`no fixture for ${f}`);
      if (ref === "HEAD") return { stdout: entry.head, stderr: "" };
      if (ref === PRIOR_SHA) {
        if (entry.prev === undefined) throw new Error("absent at prior sha");
        return { stdout: entry.prev, stderr: "" };
      }
      throw new Error(`unexpected ref ${ref}`);
    },
    log: noopLog,
  } as unknown as Parameters<typeof classifyPriorFindings>[2];
}

test("round trip: a posted finding's snippet survives the artifact and re-anchors (BOOP-381 F4)", async () => {
  const prDir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-roundtrip-"));
  try {
    // The writer runs in the real layout: <prDir>/<sha>/output.
    const outDir = path.join(prDir, PRIOR_SHA, "output");
    await fs.mkdir(outDir, { recursive: true });
    const posted: Finding[] = [
      {
        id: "coupling-1s-deadline",
        expert: "cross-module-coupling",
        severity: "follow-up",
        title: "1s deadline is an implicit contract",
        body: "the deadline only holds while ceilings stay low",
        path: "src/lib/thing.ts",
        line: 3,
        snippet: "const deadline = 1000; // used",
      },
    ];
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough text",
      [],
      posted,
      [],
      null,
      null,
      [],
      "/tmp/repo",
      PRIOR_SHA,
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const metaDir = path.join(prDir, "meta");
    await fs.mkdir(metaDir, { recursive: true });
    await fs.writeFile(
      path.join(metaDir, "runs.jsonl"),
      [
        JSON.stringify({
          reviewId: "current-run-uuid",
          headSha: CURRENT_SHA,
          startedAt: "2026-10-26T20:00:00.000Z",
          finishedAt: "",
          model: "test-model",
          parseFailed: false,
        }),
        JSON.stringify({
          reviewId: "prior-run-uuid",
          headSha: PRIOR_SHA,
          startedAt: "2026-10-26T19:00:00.000Z",
          finishedAt: "2026-10-26T19:01:00.000Z",
          model: "test-model",
          parseFailed: false,
          status: "completed",
        }),
      ].join("\n") + "\n",
    );

    // Reader: the seeded row carries the snippet the writer stored.
    const seeded = await readPriorFindingsFromMetaDir(
      metaDir,
      "current-run-uuid",
      CURRENT_SHA,
      fs,
      noopLog,
    );
    assert.equal(seeded.findings.length, 1);
    assert.equal(seeded.findings[0].snippet, "const deadline = 1000; // used");
    assert.equal(seeded.nonIssues.length, 0);

    // Classifier: the snippet locates the finding at its new
    // position — the moved-but-unchanged shape classifies
    // still-open, which the line-only path would have misread as a
    // fix at the stale line.
    const classified = await classifyPriorFindings(
      seeded.findings,
      { repoDir: "/work/repo" } as Parameters<typeof classifyPriorFindings>[1],
      gitDeps({
        "src/lib/thing.ts": {
          prev: ["a", "b", "const deadline = 1000; // used", "c", "d"].join("\n"),
          head: ["a", "b", "x", "y", "z", "const deadline = 1000; // used", "c", "d"].join("\n"),
        },
      }),
    );
    assert.equal(classified.findings[0].status, "still-open");
    assert.match(classified.findings[0].rationale, /moved from line 3 to line 6/);
  } finally {
    await fs.rm(prDir, { recursive: true, force: true });
  }
});

test("review.ts derives the previous head through the readable-ledger picker (BOOP-381 O3)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const review = readFileSync(path.join(here, "review.ts"), "utf8");
  assert.match(
    review,
    /import \{[^}]*\bpickPreviousHeadSha\b[^}]*\} from "\.\.\/src\/lib\/prior_findings\.ts";/,
    "review.ts must import the shared readable-ledger picker",
  );
  assert.match(
    review,
    /const previousHeadSha = await pickPreviousHeadSha\(/,
    "the previous-head derivation must go through pickPreviousHeadSha — the same readable-ledger walk the classifier's reader applies",
  );
});
