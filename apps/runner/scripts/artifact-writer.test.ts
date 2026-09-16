import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { writeArtifact, verifyArtifact, type ArtifactMeta } from "./artifact-writer.ts";
import { makeArtifactRecorder } from "./artifact-octokit.ts";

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
  findingPosted: 0,
  findingEmitted: 0,
  findingRejected: 0,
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

// BOOP-313: expert-failures.json is the lightweight dashboard
// view (kept backward-compatible). The full structured payload
// — statusCode, body, contentType, raw, durationMs, retryAfterMs,
// stackDetail — lands in expert-failures-detail.json so an
// operator chasing a 402/5xx failure can see the upstream
// provider's actual error string.
test("writeArtifact: emits expert-failures-detail.json with full SDK structured detail (BOOP-313)", async () => {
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

test("writeArtifact: expert-failures-detail.json handles non-Error throws (BOOP-313)", async () => {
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
    // pre-BOOP-313).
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

test("writeArtifact: omits expert-failures-detail.json when meta.expertFailures is empty (BOOP-313)", async () => {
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
// --- BOOP-315: streams block in artifact.manifest.json -------------------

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
      await fs.readFile(path.join(outDir, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.run.mode, "local-recorder");
    assert.equal(manifest.totals.deliveredToGithub, false);
    assert.equal(manifest.totals.findingFolded, 0);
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
      await fs.readFile(path.join(outDir, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.run.mode, "github");
    assert.equal(manifest.totals.deliveredToGithub, true);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("writeArtifact: findings.json carries the folded record + manifest counts it", async () => {
  const outDir = await freshOutDir();
  try {
    await writeArtifact(
      fixtureMeta(outDir, {
        findingPosted: 2,
        findingEmitted: 3,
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
      await fs.readFile(path.join(outDir, "manifest.json"), "utf8"),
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
