import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { writeArtifact, type ArtifactMeta } from "./artifact-writer.ts";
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