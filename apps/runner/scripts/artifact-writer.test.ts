import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import {
  writeArtifact,
  verifyArtifact,
  renderPrometheusSnapshot,
  stripMarkdownForMd,
  isSnippetScoped,
  SNIPPET_CAP,
  ZERO_FINDING_TOTALS,
  type ArtifactMeta,
} from "./artifact-writer.ts";
import { createHash } from "node:crypto";
import { makeArtifactRecorder } from "./artifact-octokit.ts";
import { summarizeUsage } from "../src/local-cli/usage.ts";
import { loadLocalFixPrompt } from "./fix-prompt.ts";

const fixtureMeta = (
  outDir: string,
  overrides: Partial<ArtifactMeta> = {},
): ArtifactMeta => ({
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 214,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  prUrl: "https://github.com/qubitquilt/boop/pull/214",
  startedAt: "2026-08-29T20:00:00.000Z",
  finishedAt: "2026-08-29T20:01:00.000Z",
  durationMs: 60_000,
  model: "deepseek/deepseek-v4-flash-0731",
  toolsEnabled: true,
  debug: false,
  inlineCount: 0,
  confidence: "low",
  parseFailed: false,
  outDir,
  reviewId: "test-review-id",
  ...overrides,
});

async function freshOutDir(): Promise<string> {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "boop-artifact-test-"),
  );
  return dir;
}

// The finding parameters are annotated as the runtime Finding type, not a
// hand-copied projection. tsc does not see this file — tsconfig excludes
// scripts/** — so nothing compile-time enforces the annotation; this pin
// keeps a redeclared shape from returning (the drift class behind BOOP-97
// and BOOP-429: a projection can only under-declare the fields that
// serialize verbatim anyway). The reader-side half — evidence.ts may only
// read keys Finding actually carries — is pinned in
// src/lib/retro/analyze.test.ts.
test("writeArtifact's finding parameters are the runtime Finding type (BOOP-429)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const writer = readFileSync(path.join(here, "artifact-writer.ts"), "utf8");
  // The import may name other runtime types beside Finding (BOOP-356
  // adds UnanchoredInline); what the pin guards is that Finding itself
  // comes from the runtime types, never a redeclared shape.
  assert.match(
    writer,
    /import type \{[^}]*\bFinding\b[^}]*\} from "\.\.\/src\/types\.ts";/,
    "the writer must import Finding from the runtime types",
  );
  assert.match(writer, /findingsPosted: Finding\[\],/);
  assert.match(writer, /findingsRejected: Finding\[\],/);
});

test("review.ts threads unanchoredInlines and decisionTelemetry into both writeArtifact passes (BOOP-356, PR #719 F2, #1406)", () => {
  // review.ts is tsc-invisible (tsconfig excludes scripts/**) and
  // unimportable in a test (main() runs at module load), so nothing
  // compile-time or runtime pins its meta construction — dropping a
  // passthrough would keep both suites green while findings.json or
  // telemetry.json silently lost its rows. Same rationale as the
  // BOOP-429 guard above: read the source, assert the threading.
  //
  // Per pass, not by count (PR #719 O2): each match must sit inside
  // its own call's meta object (the span from `await writeArtifact(`
  // to the recorder argument on its own line), so a third pass that
  // OMITS the passthrough fails the count assert instead of hiding
  // behind it.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const review = readFileSync(path.join(here, "review.ts"), "utf8");
  const callSites = [...review.matchAll(/await writeArtifact\(/g)].map(
    (m) => m.index ?? -1,
  );
  assert.equal(
    callSites.length,
    2,
    "expected two writeArtifact passes; a new pass must thread State.unanchoredInlines and decisionTelemetry too",
  );
  for (const at of callSites) {
    // The delimiter is the newline-indented recorder argument, not
    // the bare word: the second pass's meta carries a comment that
    // ends in "…landed in the recorder,".
    const end = review.indexOf("\n    recorder,", at);
    assert.ok(end > at, "writeArtifact call shape changed; update this guard");
    const metaBlock = review.slice(at, end);
    assert.match(
      metaBlock,
      /unanchoredInlines: finalState\?\.unanchoredInlines,/,
      "each writeArtifact pass must thread unanchoredInlines inside its meta — the first pass must not write an artifact that quietly drops the rows",
    );
    assert.match(
      metaBlock,
      /^\s*decisionTelemetry(?:\s*:\s*[^,\n]+)?,$/m,
      "each writeArtifact pass must thread decisionTelemetry inside its meta — dropping it silently under-reports spend in telemetry.json (#1406)",
    );
  }
});

test("writeArtifact: emits run.jsonl when meta.runLog is non-empty", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        runLog: [
          JSON.stringify({ level: "INFO", stage: "openrouter", msg: "sending completion" }),
          JSON.stringify({ level: "INFO", stage: "openrouter", msg: "received response" }),
        ],
      }),
      makeArtifactRecorder(),
      "walkthrough text",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const log = await fs.readFile(path.join(outDir, "run.jsonl"), "utf8");
    assert.match(log, /sending completion/);
    assert.match(log, /received response/);
    // Exactly two lines.
    assert.equal(log.trim().split("\n").length, 2);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: omits run.jsonl when meta.runLog is empty", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, { runLog: [] }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    await assert.rejects(
      fs.readFile(path.join(outDir, "run.jsonl"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: emits timing.json with one row per stage", async () => {
  const outDir = await freshOutDir();
  try {
    const stageTiming = [
      {
        stage: "handshake",
        startedAt: "2026-08-29T20:00:00.000Z",
        endedAt: "2026-08-29T20:00:01.000Z",
        durationMs: 1000,
        ok: true,
      },
      {
        stage: "fetch",
        startedAt: "2026-08-29T20:00:01.000Z",
        endedAt: "2026-08-29T20:00:02.000Z",
        durationMs: 1000,
        ok: true,
      },
      {
        stage: "sniff",
        startedAt: "2026-08-29T20:00:02.000Z",
        endedAt: null, // hung
        durationMs: null,
        ok: null,
      },
    ];
    await writeArtifact(
      fixtureMeta(outDir, { stageTiming }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const timing = JSON.parse(
      await fs.readFile(path.join(outDir, "timing.json"), "utf8"),
    );
    assert.equal(timing.length, 3);
    assert.equal(timing[0].stage, "handshake");
    assert.equal(timing[0].durationMs, 1000);
    assert.equal(timing[0].ok, true);
    // Hung stage: endedAt null, durationMs null, ok null
    assert.equal(timing[2].stage, "sniff");
    assert.equal(timing[2].endedAt, null);
    assert.equal(timing[2].durationMs, null);
    assert.equal(timing[2].ok, null);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: emits expert-failures.json when meta.expertFailures is non-empty", async () => {
  const outDir = await freshOutDir();
  try {
    const expertFailures = [
      { name: "error-handling", err: new Error("The operation was aborted.") },
      { name: "test-quality", err: "upstream 5xx" },
    ];
    await writeArtifact(
      fixtureMeta(outDir, { expertFailures }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const failures = JSON.parse(
      await fs.readFile(path.join(outDir, "expert-failures.json"), "utf8"),
    );
    assert.equal(failures.length, 2);
    assert.equal(failures[0].name, "error-handling");
    assert.equal(failures[0].error.message, "The operation was aborted.");
    assert.equal(failures[1].name, "test-quality");
    assert.equal(failures[1].error, "upstream 5xx");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// BOOP-63: expert-failures.json is the lightweight dashboard
// view (kept backward-compatible). The full structured payload
// — statusCode, body, contentType, raw, durationMs, retryAfterMs,
// stackDetail — lands in expert-failures-detail.json so an
// operator chasing a 402/5xx failure can see the upstream
// provider's actual error string.
test("writeArtifact: emits expert-failures-detail.json with full SDK structured detail (BOOP-63)", async () => {
  const outDir = await freshOutDir();
  try {
    const wrapped = Object.assign(
      new Error("OpenRouter completion failed (402): in_flight_budget_exhausted"),
      {
        statusCode: 402,
        errorContentType: "application/json",
        errorBody: '{"error":{"message":"in_flight_budget_exhausted"},"retryAfterMs":120000}',
        durationMs: 30_123,
        raw: '{"id":"req-abc","error":{"code":"in_flight_budget_exhausted"}}',
        stackDetail:
          "Error: OpenRouter completion failed (402)\n    at sdk.ts:443\n    at orchestrator.ts:84",
      },
    );
    wrapped.name = "PaymentRequiredResponseError";
    const headers = new Headers();
    headers.set("retry-after", "120");
    (wrapped as { headers?: Headers }).headers = headers;
    const expertFailures = [
      { name: "scenario-walk", err: wrapped },
    ];
    await writeArtifact(
      fixtureMeta(outDir, { expertFailures }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const detail = JSON.parse(
      await fs.readFile(path.join(outDir, "expert-failures-detail.json"), "utf8"),
    );
    assert.equal(detail.length, 1);
    assert.equal(detail[0].schema, "boop-expert-failure/v1");
    assert.equal(detail[0].name, "scenario-walk");
    assert.equal(detail[0].error.statusCode, 402);
    assert.equal(detail[0].error.contentType, "application/json");
    assert.equal(
      detail[0].error.body,
      '{"error":{"message":"in_flight_budget_exhausted"},"retryAfterMs":120000}',
    );
    assert.equal(detail[0].error.durationMs, 30_123);
    assert.match(detail[0].error.raw, /in_flight_budget_exhausted/);
    assert.equal(detail[0].error.retryAfterMs, 120_000);
    assert.equal(detail[0].error.name, "PaymentRequiredResponseError");
    assert.match(detail[0].error.stackDetail, /sdk\.ts:443/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: expert-failures-detail.json handles non-Error throws (BOOP-63)", async () => {
  // The dispatch code uses `instanceof Error` checks on thrown
  // values, but JS allows `throw "string"` and `throw { ... }`.
  // serializeExpertFailure must not throw on these — it
  // coerces to {message: String(x), name: "Error"}.
  const outDir = await freshOutDir();
  try {
    const expertFailures = [
      { name: "string-thrower", err: "just a string" },
      { name: "obj-thrower", err: { reason: "no error class here" } },
      { name: "num-thrower", err: 42 },
      { name: "null-thrower", err: null },
    ];
    await writeArtifact(
      fixtureMeta(outDir, { expertFailures }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const detail = JSON.parse(
      await fs.readFile(path.join(outDir, "expert-failures-detail.json"), "utf8"),
    );
    assert.equal(detail.length, 4);
    assert.equal(detail[0].error.message, "just a string");
    // Non-Error objects serialize via JSON.stringify so the
    // shape survives into the artifact (was "[object Object]"
    // pre-BOOP-63).
    assert.equal(detail[1].error.message, '{"reason":"no error class here"}');
    assert.equal(detail[2].error.message, "42");
    assert.equal(detail[3].error.message, "(unknown error)");
    // No SDK fields on a non-Error throw.
    for (const d of detail) {
      assert.equal(d.error.statusCode, undefined);
      assert.equal(d.error.body, undefined);
    }
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: omits expert-failures-detail.json when meta.expertFailures is empty (BOOP-63)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, { expertFailures: [] }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    await assert.rejects(
      fs.readFile(path.join(outDir, "expert-failures-detail.json"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: omits expert-failures.json when meta.expertFailures is empty", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, { expertFailures: [] }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    await assert.rejects(
      fs.readFile(path.join(outDir, "expert-failures.json"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- Q1 2026: captureDiffSnippet must write inside outDir ---------------

// Regression test for the bun test-glob noise that surfaced in
// 5 unhandled module-resolution errors. captureDiffSnippet
// previously produced a relative `diff/snippets/...` path
// that resolved against the runner's cwd. A `bun run review`
// from apps/runner/ populated apps/runner/diff/snippets/
// with copies of the PR's test files; bun's `*.test.ts` glob
// then picked them up and failed with
// `Cannot find module './openrouter.ts'` and friends. The fix
// is to thread outDir through captureDiffSnippet so snippets
// always land inside the artifact outDir; the test below
// verifies the path is constructed with outDir as a prefix.
test("writeArtifact: diff snippets write inside outDir (cwd-invariant)", async () => {
  const outDir = await freshOutDir();
  try {
    // Pick a path that survives normalisation (no leading slash).
    const filePath = "apps/runner/src/lib/agents_config.ts";
    // Mock git show by shelling out to a fake repo. Easier:
    // write a fake repo under a tempdir, populate it, point
    // the runner at it. The runner shells out to `git show`
    // for snippet capture.
    const fakeRepo = await fs.mkdtemp(
      path.join(os.tmpdir(), "boop-snippet-repo-"),
    );
    try {
      // Initialise a git repo with one commit so `git show`
      // returns the file content.
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const exec = promisify(execFile);
      await exec("git", ["init", "-q"], { cwd: fakeRepo });
      await exec("git", ["config", "user.email", "test@x"], { cwd: fakeRepo });
      await exec("git", ["config", "user.name", "t"], { cwd: fakeRepo });
      // mkdir parent dirs (filePath is nested under fakeRepo)
      // before the writeFile call — writeFile does not auto-
      // create parents.
      await fs.mkdir(path.dirname(path.join(fakeRepo, filePath)), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(fakeRepo, filePath),
        "// fake snippet\n",
        "utf8",
      );
      await exec("git", ["add", filePath], { cwd: fakeRepo });
      await exec("git", ["commit", "-q", "-m", "init"], { cwd: fakeRepo });
      const headSha = (
        await exec("git", ["rev-parse", "HEAD"], { cwd: fakeRepo })
      ).stdout.trim();

      await writeArtifact(
        fixtureMeta(outDir, { runLog: [] }),
        makeArtifactRecorder(),
        "walkthrough",
        [],
        [],
        [],
        null,
        null,
        [],
        fakeRepo,
        headSha,
        [filePath],
        { parseError: null, rawLlmOutput: null },
      );
      // The snippet must land under outDir/diff/snippets/, not
      // under cwd/diff/snippets/.
      const expectedPath = path.join(
        outDir,
        "diff",
        "snippets",
        filePath,
      );
      const content = await fs.readFile(expectedPath, "utf8");
      assert.match(content, /fake snippet/);
      // And the cwd must not have a `diff/snippets/...` leak.
      // (We can't reliably test "cwd doesn't have it" without
      // snapshotting cwd state, so this assertion is implicit
      // in the outDir-relative path above.)
    } finally {
      await fs.rm(fakeRepo, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- Q3 2026 in-flight dispatch snapshot (expert-progress.json) -------
//
// The runner maintains <workdir>/expert-progress.json as it
// dispatches experts. The artifact writer copies it under
// the same name so an operator can inspect what was completed
// mid-dispatch without poking around the runner's workdir.

test("writeArtifact: copies dispatch snapshot to expert-progress.json when meta.dispatchSnapshotPath is set", async () => {
  const outDir = await freshOutDir();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-snap-art-"));
  try {
    const snapshotPath = path.join(tmpDir, "expert-progress.json");
    const snapshot = {
      completed: ["error-handling"],
      findings: [
        { id: "f1", expert: "error-handling", severity: "info", title: "x", body: "y" },
      ],
      lensTelemetry: [
        { lens: "error-handling", model: "test", provider: "openrouter",
          inputTokens: 100, outputTokens: 50, reasoningTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001, stepCount: 1 },
      ],
      failed: [],
    };
    await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
    await writeArtifact(
      fixtureMeta(outDir, { dispatchSnapshotPath: snapshotPath }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const copied = JSON.parse(
      await fs.readFile(path.join(outDir, "expert-progress.json"), "utf8"),
    );
    assert.deepEqual(copied.completed, ["error-handling"]);
    assert.equal(copied.findings.length, 1);
    assert.equal(copied.findings[0].expert, "error-handling");
    assert.equal(copied.lensTelemetry.length, 1);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeArtifact: writes a placeholder expert-progress.json when snapshot is missing", async () => {
  // The snapshot path is set but the file is gone (e.g. the
  // runner crashed before writing any state). The artifact
  // writer falls back to an empty placeholder so the file's
  // existence matches its name's promise.
  const outDir = await freshOutDir();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-snap-art-"));
  try {
    const snapshotPath = path.join(tmpDir, "expert-progress.json");
    // Do not create the file — the writer should fall back.
    await writeArtifact(
      fixtureMeta(outDir, { dispatchSnapshotPath: snapshotPath }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const placeholder = JSON.parse(
      await fs.readFile(path.join(outDir, "expert-progress.json"), "utf8"),
    );
    assert.deepEqual(placeholder.completed, []);
    assert.match(placeholder.note, /snapshot not found/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeArtifact: omits expert-progress.json when meta.dispatchSnapshotPath is unset", async () => {
  // The feature is opt-in via the meta field. A run that
  // doesn't set dispatchSnapshotPath must not create a
  // placeholder file.
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    await assert.rejects(
      () => fs.readFile(path.join(outDir, "expert-progress.json"), "utf8"),
      /ENOENT/,
      "expert-progress.json should not exist without dispatchSnapshotPath",
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("verifyArtifact: reports every core file present after a writeArtifact pass", async () => {
  // The happy path: writeArtifact runs, verification is clean.
  // This is the check that backs the "[review] artifact
  // written to ..." line — the 2026-09-04 artifact audit found
  // 6 of 18 runs printing (or deserving) a warning on an empty
  // dir instead.
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const v = await verifyArtifact(outDir);
    assert.deepEqual(v.missing, [], "no core file missing");
    assert.deepEqual(v.empty, [], "no core file empty");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("verifyArtifact: names missing and empty core files", async () => {
  // An empty outDir (the killed-run signature from the audit)
  // must report every core file as missing. A zero-byte file
  // (truncated write) must report as empty, not missing.
  const outDir = await freshOutDir();
  try {
    await fs.writeFile(path.join(outDir, "summary.md"), "", "utf8");
    const v = await verifyArtifact(outDir);
    assert.equal(v.empty.includes("summary.md"), true, "zero-byte file reported as empty");
    assert.equal(v.missing.includes("manifest.json"), true, "absent file reported as missing");
    assert.equal(v.missing.length, 7, "every other core file missing from the empty dir");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
// --- BOOP-65: streams block in artifact.manifest.json -------------------

test("writeArtifact: manifest carries a streams block when stages streamed", async () => {
  const outDir = await freshOutDir();
  try {
    // A stage that streamed to completion (meta.json present) and
    // one that was killed before the sink closed (no meta.json —
    // the manifest scanner must fall back to counting lines).
    const stageDir = path.join(outDir, "streams", "run-abc", "walkthrough");
    await fs.mkdir(stageDir, { recursive: true });
    await fs.writeFile(
      path.join(stageDir, "walkthrough.jsonl"),
      [
        JSON.stringify({ t: 0, event: { type: "response.created", sequenceNumber: 0 } }),
        JSON.stringify({ t: 4, event: { type: "response.output_text.delta", delta: "hello" } }),
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(stageDir, "walkthrough.summary.md"),
      "# walkthrough — stream summary\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(stageDir, "meta.json"),
      JSON.stringify({
        schema: "boop-stream-meta/v1",
        runId: "run-abc",
        startedAt: "2026-09-09T20:00:00.000Z",
        finishedAt: "2026-09-09T20:00:04.000Z",
        stage: "walkthrough",
        events: 2,
        bytes: 150,
        summaryBytes: 32,
      }),
      "utf8",
    );
    const killedDir = path.join(outDir, "streams", "run-abc", "scenario-walk");
    await fs.mkdir(killedDir, { recursive: true });
    await fs.writeFile(
      path.join(killedDir, "scenario-walk.jsonl"),
      [
        JSON.stringify({ t: 0, event: { type: "response.created" } }),
        JSON.stringify({ t: 2, event: { type: "response.output_text.delta", delta: "partial" } }),
        "", // torn trailing line from a hard kill
      ].join("\n"),
      "utf8",
    );
    await writeArtifact(
      fixtureMeta(outDir, { reviewId: "run-abc" }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    ) as { streams?: { dir: string; stages: Array<{ stage: string; events: number; bytes: number; summaryBytes: number }> } };
    assert.ok(manifest.streams, "streams block present when stages emitted");
    assert.equal(manifest.streams.dir, "streams/run-abc/");
    const walkthrough = manifest.streams.stages.find((s) => s.stage === "walkthrough");
    assert.deepEqual(walkthrough, {
      stage: "walkthrough",
      events: 2,
      bytes: 150,
      summaryBytes: 32,
    });
    const killed = manifest.streams.stages.find((s) => s.stage === "scenario-walk");
    assert.ok(killed, "killed stage still reported via the scan fallback");
    assert.equal(killed.events, 2, "line-count fallback counts non-empty lines");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: manifest omits the streams block when nothing streamed", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    ) as { streams?: unknown };
    assert.equal(manifest.streams, undefined, "no streams block when no stage streamed");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// Write-side pin: writeArtifact serializes the Finding objects it is
// handed verbatim, so a projection that drops or renames a runtime field
// (the BOOP-97 class) shows up here as a missing key in findings.json.
// It deliberately does NOT cover the reader half — evidence.ts mapping the
// serialized keys into the retro packet — which stays green even with that
// fix reverted; that side is pinned by the fixtures and the source guard
// in src/lib/retro/analyze.test.ts (BOOP-429 review O1).
test("writeArtifact: findings.json carries the runtime validator field names (BOOP-429)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        {
          id: "posted-1",
          expert: "correctness",
          severity: "blocking",
          title: "posted",
          body: "body",
          validatorReason: "confirmed by the caller",
          validatorVerdict: "confirmed",
        },
      ],
      [
        {
          id: "rejected-1",
          expert: "correctness",
          severity: "follow-up",
          title: "rejected",
          body: "body",
          rejected_reason: "path not in diff",
          validatorReason: "the anchor is absent",
          reject_stage: "validator.not_in_diff",
        },
      ],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal(findings.posted[0].validatorReason, "confirmed by the caller");
    assert.equal(findings.posted[0].validatorVerdict, "confirmed");
    assert.equal(findings.posted[0].validator_reason, undefined);
    assert.equal(findings.rejected[0].validatorReason, "the anchor is absent");
    assert.equal(findings.rejected[0].reject_stage, "validator.not_in_diff");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- local-mode manifest honesty + folded record (2026-09-16 retro) ----

test("writeArtifact: local-mode manifest records mode + deliveredToGithub=false", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, { localMode: true }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.schema, "boop-artifact/v2");
    assert.equal(manifest.run.mode, "local-recorder");
    assert.equal(manifest.totals.deliveredToGithub, false);
    assert.equal(manifest.totals.findingFolded, 0);
    const prompt = await fs.readFile(path.join(outDir, "fix-prompt.md"), "utf8");
    assert.match(prompt, /Review status: incomplete/);
    assert.equal(prompt, (await loadLocalFixPrompt(outDir)).prompt);
    assert.ok(manifest.files.includes("fix-prompt.md"));
    // manifest.json is the one-release pointer (BOOP-74).
    const pointer = JSON.parse(
      await fs.readFile(path.join(outDir, "manifest.json"), "utf8"),
    );
    assert.deepEqual(pointer, { moved_to: "artifact.manifest.json" });
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("local prompt matches the loader for a populated artifact", async () => {
  const outDir = await freshOutDir();
  try {
    const recorder = makeArtifactRecorder();
    recorder.summary = {
      body: "<!-- boop-head-sha: abc -->\n## TL;DR\n\nReview summary.\n\n## Findings\nDetails",
      postedCommentId: 1,
      createdAt: "2026-08-29T20:01:00Z",
    };
    const kept = { id: "kept", expert: "lens", severity: "blocking" as const, title: "Fix this", body: "Rationale", path: "src/a.ts", line: 1 };
    const nonIssue = { ...kept, id: "nonissue", kind: "non-issue" as const };
    const rejected = { ...kept, id: "rejected", rejected_reason: "not in diff" };
    await writeArtifact(
      fixtureMeta(outDir, { localMode: true, runLog: [JSON.stringify({ msg: "merge signal derived", verdict: "approved" })] }),
      recorder, "walkthrough", [], [kept, nonIssue], [rejected], null, null, [],
      "/tmp/repo", "0123456789abcdef0123456789abcdef01234567", [],
      { parseError: null, rawLlmOutput: null },
    );
    const written = await fs.readFile(path.join(outDir, "fix-prompt.md"), "utf8");
    assert.equal(written, (await loadLocalFixPrompt(outDir)).prompt);
    assert.match(written, /Verdict: approved/);
    assert.match(written, /Review summary\./);
    assert.match(written, /ID: kept/);
    assert.match(written, /Coverage: 1 of 2 findings \(1 filtered\)/);
    assert.doesNotMatch(written, /ID: nonissue|ID: rejected|Review status: incomplete/);
    const all = (await loadLocalFixPrompt(outDir, "all")).prompt;
    assert.match(all, /ID: rejected/);
    assert.match(all, /Drop reason: not in diff/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: production manifest records mode=github + deliveredToGithub=true", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.run.mode, "github");
    assert.equal(manifest.totals.deliveredToGithub, true);
    assert.ok(!manifest.files.includes("fix-prompt.md"));
    await assert.rejects(fs.stat(path.join(outDir, "fix-prompt.md")), { code: "ENOENT" });
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json carries the folded record + manifest counts it", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        dedupeRecord: [
          {
            id: "api-1s-deadline",
            path: "apps/runner/src/lib/openrouter.test.ts",
            line: 95,
            foldedInto: "F1",
            method: "narrator-fold",
          },
        ],
      }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        { id: "coupling-1s-deadline", expert: "cross-module-coupling", severity: "follow-up", title: "t", body: "b" },
        { id: "api-doc", expert: "api-surface", severity: "optional", title: "t", body: "b" },
      ],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal(findings.posted.length, 2);
    assert.deepEqual(findings.folded, [
      {
        id: "api-1s-deadline",
        path: "apps/runner/src/lib/openrouter.test.ts",
        line: 95,
        foldedInto: "F1",
        method: "narrator-fold",
      },
    ]);
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingFolded, 1);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json omits `folded` when nothing was folded", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal("folded" in findings, false);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("review.ts hands the writer the full, unfiltered finding ledger (BOOP-360)", () => {
  // review.ts is tsc-invisible and unimportable in a test, so nothing
  // compile-time or runtime pins its writeArtifact arguments — the
  // same rationale as the BOOP-356 guard above. The writer derives the
  // finding totals from the arrays it is handed (PR #729 F7), so a
  // pass that pre-filters the non-issues out of the ledger would make
  // the artifact report zero non-issues while the posted summary
  // renders them. The binding is pinned at initialization (a filter
  // there drains the ledger before any call site sees it) and both
  // passes must hand over finalState's list verbatim; the split is the
  // writer's job.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const review = readFileSync(path.join(here, "review.ts"), "utf8");
  assert.match(
    review,
    /const findingsPosted = finalState\?\.findings \?\? \[\];/,
    "the ledger binding must be finalState?.findings verbatim — a filter at initialization drains the non-issues before any call",
  );
  assert.doesNotMatch(
    review,
    /findingsPosted[^;\n]*\.filter\(/,
    "the ledger binding must never be re-filtered anywhere in review.ts",
  );
  const callSites = [...review.matchAll(/await writeArtifact\(/g)].map(
    (m) => m.index ?? -1,
  );
  assert.equal(callSites.length, 2);
  for (const at of callSites) {
    const recorderAt = review.indexOf("\n    recorder,", at);
    assert.ok(recorderAt > at, "writeArtifact call shape changed; update this guard");
    // The finding ledger rides as a positional argument after the
    // recorder; the inspected span must reach it.
    const ledgerAt = review.indexOf("\n    findingsPosted,", recorderAt);
    assert.ok(
      ledgerAt > recorderAt,
      "the findings ledger must still ride as the writeArtifact argument",
    );
    const span = review.slice(at, ledgerAt + "\n    findingsPosted,".length);
    assert.doesNotMatch(
      span,
      /findingsPosted[^,]*\.filter\(/,
      "the writer owns the non-issue split; review.ts must not pre-filter the ledger",
    );
  }
});

// --- BOOP-360 / ADR-RETRO-C-04: the verified non-issues -------------------

test("writeArtifact: findings.json routes non-issues into non_issues and kill-filter.json counts them apart (BOOP-360)", async () => {
  // The #25551 shape: the k6 non-issue survived the kill filter and
  // must never read as a kept finding. The artifact's posted array
  // excludes it, the non_issues array carries it, and kill-filter.json
  // reconciles: emitted == kept + non_issues + rejected.
  const outDir = await freshOutDir();
  try {
    const nonIssue = {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info" as const,
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop, so nothing is filed here.",
      kind: "non-issue" as const,
    };
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        nonIssue,
        { id: "kept-1", expert: "stub-expert", severity: "follow-up", title: "t", body: "b" },
      ],
      [
        {
          id: "orphan",
          expert: "stub-expert",
          severity: "info",
          title: "t",
          body: "b",
          rejected_reason: "no path:line",
          reject_stage: "kill_filter.no_anchor",
        },
      ],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    // posted is findings-only; the non-issue lives in non_issues.
    assert.equal(findings.posted.length, 1);
    assert.equal(findings.posted[0].id, "kept-1");
    assert.deepEqual(findings.non_issues, [nonIssue]);
    const killFilter = JSON.parse(
      await fs.readFile(path.join(outDir, "kill-filter.json"), "utf8"),
    );
    assert.equal(killFilter.emitted, 3);
    assert.equal(killFilter.kept, 1);
    assert.equal(killFilter.non_issues, 1);
    assert.equal(killFilter.rejected, 1);
    assert.equal(killFilter.byKeptSeverity["follow-up"], 1);
    // The severity tally must not include the non-issue.
    assert.equal(killFilter.byKeptSeverity["info"], undefined);
    // The manifest totals reconcile: posted + non_issues + rejected.
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingPosted, 1);
    assert.equal(manifest.totals.findingNonIssue, 1);
    assert.equal(manifest.totals.findingRejected, 1);
    assert.equal(manifest.totals.findingEmitted, 3);
    // The prometheus snapshot carries the non-issue outcome row.
    const prom = await fs.readFile(path.join(outDir, "prometheus-snapshot.txt"), "utf8");
    assert.match(prom, /boop_artifact_findings_total\{outcome="non_issue"\} 1/);
    assert.match(prom, /boop_artifact_findings_total\{outcome="posted"\} 1/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: a non-issue-free ledger omits `non_issues` and zeroes the derived totals (BOOP-360)", async () => {
  // The ledger reconciliation's zero case: the writer derives every
  // finding total from the arrays, so posted + non_issues + rejected
  // == emitted must hold with the non-issue count at zero too.
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        { id: "kept-1", expert: "stub-expert", severity: "follow-up", title: "t", body: "b" },
      ],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal("non_issues" in findings, false);
    const killFilter = JSON.parse(
      await fs.readFile(path.join(outDir, "kill-filter.json"), "utf8"),
    );
    assert.equal(killFilter.non_issues, 0);
    assert.equal(killFilter.kept, 1);
    assert.equal(killFilter.emitted, 1);
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingNonIssue, 0);
    assert.equal(manifest.totals.findingPosted, 1);
    assert.equal(manifest.totals.findingEmitted, 1);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- BOOP-356: the unanchored rows ---------------------------------------

test("writeArtifact: findings.json carries the unanchored rows with the path-in-diff marker (BOOP-356)", async () => {
  // The rows are the narrator inline comments the anchor resolver
  // folded into the summary's "Findings without a resolved anchor"
  // section (State.unanchoredInlines). Each carries the finding id the
  // summary bullet shows and the resolved path-in-diff marker, so the
  // #25551-style consumer can act on a folded finding from the
  // artifact instead of parsing summary.md prose.
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        unanchoredInlines: [
          {
            path: "src/deleted.ts",
            narratorId: "B2",
            body: "The deletion drops the only guard on this invariant.",
            pathInDiff: true,
          },
          {
            path: "src/hallucinated.ts",
            body: "This path is not in the diff.",
            pathInDiff: false,
          },
        ],
      }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        { id: "kept-1", expert: "stub-expert", severity: "follow-up", title: "t", body: "b" },
      ],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.deepEqual(findings.unanchored, [
      {
        path: "src/deleted.ts",
        narratorId: "B2",
        body: "The deletion drops the only guard on this invariant.",
        pathInDiff: true,
      },
      {
        path: "src/hallucinated.ts",
        body: "This path is not in the diff.",
        pathInDiff: false,
      },
    ]);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: an unanchored row without a resolved marker omits the key (BOOP-356)", async () => {
  // The no-checkout / failed-scope folds happen without a resolvable
  // scope, so those rows carry no marker. Omitted — unknown — never
  // misread as "out of diff".
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        unanchoredInlines: [{ path: "src/x.ts", body: "b" }],
      }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal(findings.unanchored.length, 1);
    assert.equal("pathInDiff" in findings.unanchored[0], false);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: manifest totals count the unanchored rows (BOOP-356)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        unanchoredInlines: [
          { path: "src/deleted.ts", narratorId: "B2", body: "b", pathInDiff: true },
        ],
      }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingUnanchored, 1);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json omits `unanchored` and reports count 0 when there are none (BOOP-356)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal("unanchored" in findings, false);
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingUnanchored, 0);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- BOOP-71: prometheus export aggregates by label set -----------------

const perLensCostRow = (lens: string, costUsd: number) => ({
  lens,
  model: "m",
  provider: "p",
  inputTokens: 1,
  outputTokens: 1,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd,
  stepCount: 1,
});

test("renderPrometheusSnapshot sums duplicated lens rows into one series (canon#5 replay)", () => {
  // The canon#5 artifact carried duplicate cost rows (the
  // BOOP-69 telemetry duplication): scenario-walk and
  // cross-module-coupling each appeared twice. Prometheus's
  // text format defines one series per metric name + label
  // set; the export must aggregate (SUM) and report the fix.
  const snapshot = renderPrometheusSnapshot(
    fixtureMeta("/tmp/unused"),
    makeArtifactRecorder(),
    null,
    [
      perLensCostRow("scenario-walk", 0.012115),
      perLensCostRow("cross-module-coupling", 0.009),
      perLensCostRow("scenario-walk", 0.012115),
      perLensCostRow("cross-module-coupling", 0.009),
    ],
    // The totals argument is required (PR #729 F10): this render never
    // publishes a finding ledger, so the empty ledger is explicit.
    ZERO_FINDING_TOTALS,
  );
  // One series per lens, value = sum, six-decimal formatting.
  assert.equal(
    (snapshot.match(/boop_artifact_cost_usd_total\{lens="scenario-walk"\}/g) || []).length,
    1,
    `expected exactly one scenario-walk series:\n${snapshot}`,
  );
  assert.equal(
    (snapshot.match(/boop_artifact_cost_usd_total\{lens="cross-module-coupling"\}/g) || []).length,
    1,
  );
  assert.match(snapshot, /boop_artifact_cost_usd_total\{lens="scenario-walk"\} 0\.024230/);
  assert.match(snapshot, /boop_artifact_cost_usd_total\{lens="cross-module-coupling"\} 0\.018000/);
  // The file itself reports the fix firing: 2 collapsed rows.
  assert.match(snapshot, /boop_artifact_export_deduped_total 2/);
});

test("renderPrometheusSnapshot renders a clean telemetry array byte-identical to today", () => {
  // No duplicates → no dedupe counter, and the output matches
  // the pre-BOOP-71 rendering exactly.
  const snapshot = renderPrometheusSnapshot(
    fixtureMeta("/tmp/unused"),
    makeArtifactRecorder(),
    perLensCostRow("orchestrator", 0.001),
    [perLensCostRow("scenario-walk", 0.012115)],
    // The totals argument is required (PR #729 F10): this render never
    // publishes a finding ledger, so the empty ledger is explicit.
    ZERO_FINDING_TOTALS,
  );
  assert.equal(
    snapshot,
    [
      `# HELP boop_artifact_info 1`,
      `# TYPE boop_artifact_info gauge`,
      `boop_artifact_info{run_id="test-review-id",pr_sha="0123456789abcdef0123456789abcdef01234567"} 1`,
      `# HELP boop_artifact_cost_usd_total Total cost (USD) by lens`,
      `# TYPE boop_artifact_cost_usd_total counter`,
      `boop_artifact_cost_usd_total{lens="orchestrator"} 0.001000`,
      `boop_artifact_cost_usd_total{lens="scenario-walk"} 0.012115`,
      `# HELP boop_artifact_findings_total Findings by lens and severity`,
      `# TYPE boop_artifact_findings_total gauge`,
      `boop_artifact_findings_total{outcome="posted"} 0`,
      // BOOP-360: the non-issue outcome row renders unconditionally so
      // the metric shape is stable run to run.
      `boop_artifact_findings_total{outcome="non_issue"} 0`,
      `boop_artifact_findings_total{outcome="rejected"} 0`,
      `boop_artifact_findings_total{outcome="emitted"} 0`,
      `# HELP boop_artifact_inlines_posted Total inline comments recorded`,
      `# TYPE boop_artifact_inlines_posted gauge`,
      `boop_artifact_inlines_posted 0`,
      "",
    ].join("\n"),
    "a clean export must be byte-identical to the pre-BOOP-71 file",
  );
});

test("renderPrometheusSnapshot refuses to render without the finding totals (PR #729 F10)", () => {
  // scripts/ sits outside tsc, so the totals parameter's requiredness
  // has no compile-time guard here — the runtime throw is the only
  // enforcement. Omitting the argument must fail loudly, never publish
  // a valid-looking zero ledger; the cast is how the omission is
  // expressed (the types are stripped, the arity is real).
  assert.throws(
    () =>
      (renderPrometheusSnapshot as unknown as (...args: unknown[]) => string)(
        fixtureMeta("/tmp/unused"),
        makeArtifactRecorder(),
        null,
        [],
      ),
    TypeError,
    "omitting the finding totals must throw, not render a zero ledger",
  );
});

// --- BOOP-74: artifact diet ----------------------------------------------

test("isSnippetScoped scopes review-irrelevant paths (BOOP-74)", () => {
  // The canon#5 artifact materialized 15 evaluation fixtures +
  // 24 ticket docs the review never reads.
  assert.ok(isSnippetScoped("diff/snippets/fixtures/validation/clean-1.json"));
  assert.ok(isSnippetScoped("test/data/testdata/golden.txt"));
  assert.ok(isSnippetScoped("apps/runner/node_modules/pkg/index.js"));
  assert.ok(isSnippetScoped("docs/tickets/CAN-1234.md"));
  assert.ok(isSnippetScoped("package-lock.json"));
  assert.ok(isSnippetScoped("bun.lock"));
  assert.ok(isSnippetScoped("src/types.gen.ts"));
  assert.ok(isSnippetScoped("internal/api/api_gen.go"));
  // A bare filename and top-level dirs: segments still check.
  assert.ok(isSnippetScoped("fixtures/clean.json"));
  // Review-relevant paths stay snippet-worthy.
  assert.equal(isSnippetScoped("internal/apiserver/server.go"), null);
  assert.equal(isSnippetScoped("apps/runner/src/lib/workflow.ts"), null);
  assert.equal(isSnippetScoped("docs/development.md"), null, "docs outside tickets stay");
});

// A fake git repo builder: init, one file at HEAD, returns the sha.
async function fakeRepoWith(filePath: string, content: string): Promise<{ dir: string; headSha: string }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-324-repo-"));
  await exec("git", ["init", "-q"], { cwd: dir });
  await exec("git", ["config", "user.email", "test@x"], { cwd: dir });
  await exec("git", ["config", "user.name", "t"], { cwd: dir });
  await fs.mkdir(path.dirname(path.join(dir, filePath)), { recursive: true });
  await fs.writeFile(path.join(dir, filePath), content, "utf8");
  await exec("git", ["add", filePath], { cwd: dir });
  await exec("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  const headSha = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  return { dir, headSha };
}

test("writeArtifact scopes fixtures and ticket docs out of diff/snippets but keeps files-changed complete (BOOP-74)", async () => {
  const outDir = await freshOutDir();
  const { dir: repoDir, headSha } = await fakeRepoWith("internal/apiserver/server.go", "package main\n");
  try {
    const changed = [
      "internal/apiserver/server.go",
      "diff/snippets/fixtures/validation/clean-1.json",
      "docs/tickets/CAN-319.md",
      "package-lock.json",
    ];
    // Every changed path must exist at HEAD for git show to
    // succeed — commit stub blobs for the scoped ones too.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    for (const p of ["diff/snippets/fixtures/validation/clean-1.json", "docs/tickets/CAN-319.md", "package-lock.json"]) {
      await fs.mkdir(path.dirname(path.join(repoDir, p)), { recursive: true });
      await fs.writeFile(path.join(repoDir, p), "{}\n", "utf8");
      await exec("git", ["add", p], { cwd: repoDir });
    }
    await exec("git", ["commit", "-q", "-m", "more", "--allow-empty"], { cwd: repoDir });
    const headSha2 = (await exec("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

    await writeArtifact(
      fixtureMeta(outDir, { runLog: [] }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      repoDir,
      headSha2 || headSha,
      changed,
      { parseError: null, rawLlmOutput: null },
    );
    // The review-relevant file is materialized.
    const snippet = await fs.readFile(
      path.join(outDir, "diff", "snippets", "internal/apiserver/server.go"),
      "utf8",
    );
    assert.match(snippet, /package main/);
    // The scoped ones are absent from disk…
    await assert.rejects(
      fs.readFile(path.join(outDir, "diff", "snippets", "diff/snippets/fixtures/validation/clean-1.json"), "utf8"),
      /ENOENT/,
    );
    await assert.rejects(
      fs.readFile(path.join(outDir, "diff", "snippets", "docs/tickets/CAN-319.md"), "utf8"),
      /ENOENT/,
    );
    await assert.rejects(
      fs.readFile(path.join(outDir, "diff", "snippets", "package-lock.json"), "utf8"),
      /ENOENT/,
    );
    // …but fully accounted in files-changed.json.
    const filesChanged = JSON.parse(
      await fs.readFile(path.join(outDir, "diff", "files-changed.json"), "utf8"),
    );
    assert.equal(filesChanged.count, 4);
    const byStatus: Record<string, number> = {};
    for (const e of filesChanged.entries) {
      byStatus[e.captureStatus] = (byStatus[e.captureStatus] || 0) + 1;
    }
    assert.equal(byStatus.captured, 1);
    assert.equal(byStatus["skipped-scoped"], 3);
    // The manifest reports the scoping.
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.snippets.written, 1);
    assert.equal(manifest.snippets.skippedScoped, 3);
    assert.equal(manifest.snippets.skippedCap, 0);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("writeArtifact caps diff/snippets at the cap and notes the truncation in the manifest (BOOP-74)", async () => {
  const outDir = await freshOutDir();
  // One real repo file so capture works; the rest are paths
  // git show will fail on (they record skipped-not-in-walk —
  // they do NOT count toward the on-disk budget).
  const { dir: repoDir, headSha } = await fakeRepoWith("src/a.ts", "export const a = 1;\n");
  try {
    // 82 snippet-worthy changed paths: 1 real + 81 real-shaped
    // paths that do not exist at HEAD. To exercise the CAP (not
    // the not-in-walk skip), point every path at the real file:
    // captureDiffSnippet resolves them against HEAD and each
    // write counts toward the budget.
    const changed: string[] = [];
    for (let i = 0; i < SNIPPET_CAP + 2; i++) {
      changed.push(`src/mod${i}.ts`);
    }
    // Materialize every requested path at HEAD.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    for (const p of changed) {
      await fs.mkdir(path.dirname(path.join(repoDir, p)), { recursive: true });
      await fs.writeFile(path.join(repoDir, p), "// mod\n", "utf8");
      await exec("git", ["add", p], { cwd: repoDir });
    }
    await exec("git", ["commit", "-q", "-m", "mods"], { cwd: repoDir });
    const sha = (await exec("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();

    await writeArtifact(
      fixtureMeta(outDir, { runLog: [] }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [],
      [],
      null,
      null,
      [],
      repoDir,
      sha,
      changed,
      { parseError: null, rawLlmOutput: null },
    );
    // files-changed.json is complete.
    const filesChanged = JSON.parse(
      await fs.readFile(path.join(outDir, "diff", "files-changed.json"), "utf8"),
    );
    assert.equal(filesChanged.count, SNIPPET_CAP + 2);
    const captured = filesChanged.entries.filter(
      (e: { captureStatus: string }) => e.captureStatus === "captured",
    ).length;
    const capped = filesChanged.entries.filter(
      (e: { captureStatus: string }) => e.captureStatus === "skipped-snippet-cap",
    ).length;
    assert.equal(captured, SNIPPET_CAP, "exactly SNIPPET_CAP snippets materialized");
    assert.equal(capped, 2, "the over-cap paths carry skipped-snippet-cap");
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.snippets.skippedCap, 2);
    assert.match(manifest.snippets.note, /truncated at the 80-file cap/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("writeArtifact's coverage.json carries the walkthrough sha + excerpt, not the full text (BOOP-74)", async () => {
  const outDir = await freshOutDir();
  try {
    const walkthrough = "x".repeat(2000) + "TAIL-MARKER";
    await writeArtifact(
      fixtureMeta(outDir),
      makeArtifactRecorder(),
      walkthrough,
      ["expert api-design skipped: no lens file mapped"],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const coverage = JSON.parse(
      await fs.readFile(path.join(outDir, "coverage.json"), "utf8"),
    );
    assert.deepEqual(coverage.gaps, ["expert api-design skipped: no lens file mapped"]);
    assert.equal(
      coverage.walkthrough_sha256,
      createHash("sha256").update(walkthrough).digest("hex"),
      "the sha must match the walkthrough text the run shipped",
    );
    assert.equal(coverage.walkthrough_excerpt, walkthrough.slice(0, 400));
    assert.equal("walkthrough" in coverage, false, "the full text must not be embedded");
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json carries the overflow rows + manifest counts them (BOOP-82)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        overflowRows: [
          {
            id: "api-1s-deadline",
            severity: "follow-up",
            path: "apps/runner/src/lib/openrouter.test.ts",
            line: 95,
            title: "The fake's 1s abort deadline is a hardcoded contract",
          },
        ],
      }),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [
        { id: "coupling-1s-deadline", expert: "cross-module-coupling", severity: "follow-up", title: "t", body: "b" },
        { id: "api-doc", expert: "api-surface", severity: "optional", title: "t", body: "b" },
      ],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.deepEqual(findings.overflow, [
      {
        id: "api-1s-deadline",
        severity: "follow-up",
        path: "apps/runner/src/lib/openrouter.test.ts",
        line: 95,
        title: "The fake's 1s abort deadline is a hardcoded contract",
      },
    ]);
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingOverflow, 1);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json omits `overflow` when nothing rendered (BOOP-82)", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {}),
      makeArtifactRecorder(),
      "walkthrough",
      [],
      [{ id: "a", expert: "e", severity: "info", title: "t", body: "b" }],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const findings = JSON.parse(
      await fs.readFile(path.join(outDir, "findings.json"), "utf8"),
    );
    assert.equal("overflow" in findings, false, "an empty overflow set emits no key");
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.findingOverflow, 0);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// --- stripMarkdownForMd footer ------------------------------------------
//
// The footer strip moved from `\n*<sub>Posted by BoopPr[\s\S]*?</sub>
// \s*$` into a lastIndexOf scan (SonarQube typescript:S8786). These
// pin what counts as the footer and the linear-time promise.

test("stripMarkdownForMd drops a trailing Posted-by footer", () => {
  const body = "## TL;DR\n\nbody text\n\n<sub>Posted by BoopPr · [run](x)</sub>\n";
  assert.equal(stripMarkdownForMd(body), "## TL;DR\n\nbody text\n");
});

test("stripMarkdownForMd keeps a footer-shaped line that is not trailing", () => {
  const body = "<sub>Posted by BoopPr</sub>\n\nafter\n";
  assert.equal(stripMarkdownForMd(body), "<sub>Posted by BoopPr</sub>\n\nafter\n");
});

test("stripMarkdownForMd strips a footer that spans many </sub> fragments", () => {
  // The lazy capture crossed every earlier `</sub>` until the body
  // ended; the scan reaches the last one directly.
  const body =
    "x".repeat(1_000_000) +
    "<sub>Posted by BoopPr " +
    "</sub>y".repeat(100_000) +
    "</sub>\n";
  const out = stripMarkdownForMd(body);
  assert.doesNotMatch(out, /Posted by BoopPr/);
});

test("stripMarkdownForMd answers an unterminated footer without backtracking", { timeout: 30_000 }, () => {
  // Revert tripwire: the old `\n*<sub>Posted by BoopPr[\s\S]*?</sub>\s*$`
  // re-ran its leading `\n*` from every start position when the footer
  // never closes, and measured 23 s on 128 KB of this shape
  // (quadratic). The scan returns after one lastIndexOf.
  const body = "\n".repeat(262_144) + "<sub>Posted by BoopPr";
  const start = process.hrtime.bigint();
  const out = stripMarkdownForMd(body);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.match(out, /Posted by BoopPr/);
  assert.ok(elapsedMs < 2_000, `strip took ${elapsedMs.toFixed(0)}ms`);
});

test("writeArtifact persists summaryLint in coverage.json and artifact.manifest.json (BOOP-83)", async () => {
  const outDir = await freshOutDir();
  const summaryLint = {
    hits: 1,
    repaired: 0,
    unrepairable: 1,
    samples: [
      { kind: "empty-parens" as const, repaired: false, line: 4, text: "()", detail: "could not disambiguate" },
    ],
    gaps: ["summary lint: unrepairable empty-parens at line 4 (())"],
  };
  try {
    await writeArtifact(
      fixtureMeta(outDir, { summaryLint }),
      makeArtifactRecorder(),
      "walkthrough",
      ["summary lint: unrepairable empty-parens at line 4 (())"],
      [],
      [],
      null,
      null,
      [],
      "/tmp/repo",
      "0123456789abcdef0123456789abcdef01234567",
      [],
      { parseError: null, rawLlmOutput: null },
    );
    const coverage = JSON.parse(
      await fs.readFile(path.join(outDir, "coverage.json"), "utf8"),
    );
    assert.deepEqual(coverage.summary_lint, summaryLint);
    const manifest = JSON.parse(
      await fs.readFile(path.join(outDir, "artifact.manifest.json"), "utf8"),
    );
    assert.deepEqual(manifest.summaryLint, summaryLint);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

// #1406: the artifact ledger, the panel's Usage row and the run log must
// agree on one run's usage.
test("writeArtifact: telemetry.json totals include decision calls and reconcile with the run log (#1406)", async () => {
  const outDir = await freshOutDir();
  const row = (lens: string, inputTokens: number, outputTokens: number, costUsd: number) => ({
    lens,
    model: "m",
    provider: "openrouter",
    inputTokens,
    outputTokens,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd,
    stepCount: 1,
  });
  const lens = [row("api", 100, 20, 0.01)];
  const decisions = [row("decisions:verdict", 50, 10, 0.005)];
  const orchestrator = row("orchestrator", 200, 40, 0.02);
  const completion = (r: ReturnType<typeof row>) =>
    JSON.stringify({
      level: "INFO",
      stage: "opencode",
      msg: "completion",
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
    });
  const runLog = [lens[0]!, decisions[0]!, orchestrator].map(completion);
  try {
    const write = (log: string[]) =>
      writeArtifact(
        fixtureMeta(outDir, { runLog: log, decisionTelemetry: decisions }),
        makeArtifactRecorder(),
        "walkthrough text",
        [],
        [],
        [],
        null,
        orchestrator,
        lens,
        "/tmp/repo",
        "0123456789abcdef0123456789abcdef01234567",
        [],
        { parseError: null, rawLlmOutput: null },
      );
    await write(runLog);
    const read = async () =>
      JSON.parse(await fs.readFile(path.join(outDir, "telemetry.json"), "utf8"));
    let t = await read();
    const panel = summarizeUsage({ lens, decisions, orchestrator });
    assert.deepEqual(t.totals, panel);
    assert.equal(t.decisions.length, 1);
    assert.equal(t.runLog.calls, 3);
    assert.equal(t.runLog.outputTokens, t.totals.outputTokens);
    assert.equal(t.runLog.inputTokens, t.totals.inputTokens);
    assert.ok(Math.abs(t.runLog.costUsd - t.totals.costUsd) < 1e-9);
    assert.equal(t.excludes, undefined);

    // Equal tokens with higher costUsd emit no excludes (predicate
    // compares integer tokens only to avoid float-sum drift).
    const costDriftedLog = [
      { ...lens[0]!, costUsd: lens[0]!.costUsd + 0.01 },
      decisions[0]!,
      orchestrator,
    ].map(completion);
    await write(costDriftedLog);
    t = await read();
    assert.deepEqual(t.totals, panel);
    assert.equal(t.runLog.calls, 3);
    assert.ok(t.runLog.costUsd > t.totals.costUsd);
    assert.equal(t.excludes, undefined);

    // A logged call no ledger row carries is named, not hidden.
    await write([...runLog, completion(row("extra", 10, 5, 0.001))]);
    t = await read();
    assert.deepEqual(t.totals, panel);
    assert.equal(t.runLog.calls, 4);
    assert.match(t.excludes, /no ledger row/);

    // A log with no completion lines omits runLog and excludes.
    await write([
      JSON.stringify({
        level: "INFO",
        stage: "logs",
        msg: "run.jsonl truncated, dropped first 5 lines",
      }),
    ]);
    t = await read();
    assert.deepEqual(t.totals, panel);
    assert.equal(t.runLog, undefined);
    assert.equal(t.excludes, undefined);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
