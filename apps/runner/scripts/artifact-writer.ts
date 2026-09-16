// Artifact writer for `bun run review`.
//
// Writes the artifact bundle to disk under the operator-specified
// output directory (or a default path under cwd). The bundle
// contains:
//   manifest.json                 — run metadata + totals
//   summary.md                    — the rendered summary body
//   summary.body.html             — full PR-comment body for diff/inspection
//   inlines.json                  — array of inline comments (path, line, body)
//   findings.json                 — posted + rejected (with rejected_reason)
//   kill-filter.json              — emitted vs kept per tier
//   prior-findings.json           — only on re-review
//   coverage.json                 — coverage gaps list
//   telemetry.json                — orchestrator + per-lens cost rows
//   status-thread.md              — the rendered status thread body
//   run.jsonl                     — every JSON log line the runner emitted
//   timing.json                   — per-stage wall-time rows
//   expert-failures.json          — failed experts (partial-dispatch only)
//   reasoning.md                  — model reasoning content (BOOP_DEBUG=1 only)
//   diff/files-changed.json       — list of changed paths
//   diff/snippets/<path>          — post-diff file content (only for files ≤ cap)
//   prometheus-snapshot.txt       — boop_* metrics plain-text dump
//   streams/<runId>/<stage>/      — per-stage SDK event streams
//                                   (<stage>.jsonl raw events,
//                                   <stage>.summary.md digest,
//                                   meta.json) written by the
//                                   runner when BOOP_STREAMS_DIR
//                                   is set (BOOP-315)
//   artifact.manifest.json        — file index of the artifact
//                                   (carries a `streams` block
//                                   when any stage streamed)
//
// What is NOT captured: the codebase itself. Only changed
// surface (per-file post-diff content for small files) plus the
// runner's review artifacts. This keeps the artifact size
// bounded and avoids shipping unrelated source files.

import fs from "node:fs/promises";
import path from "node:path";

import { serializeExpertFailure } from "../src/lib/openrouter/sdk.ts";
import type {
  ArtifactRecorder,
  ArtifactSummary,
  ArtifactInline,
} from "./artifact-octokit.ts";

export type ArtifactMeta = {
  // Inputs
  prOwner: string;
  prRepo: string;
  prNumber: number;
  prHeadSha: string;
  prBaseRef: string;
  prBaseSha?: string;
  prUrl: string;
  // Run
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  model: string;
  toolsEnabled: boolean;
  // BOOP_DEBUG=1 was set on the runner. Gates the materialisation
  // of reasoning.md from the reasoning-content array; without
  // this flag the artifact stays at the standard 11 files.
  debug: boolean;
  // Totals (filled in by the caller)
  inlineCount: number;
  findingPosted: number;
  findingEmitted: number;
  findingRejected: number;
  confidence: string | null;
  parseFailed: boolean;
  // Reasoning content emitted by the narrator. Empty when
  // the model did not produce reasoning (most non-thinking
  // models today) or when BOOP_DEBUG=1 was not set.
  reasoning?: string[];
  // Full run log (one JSON-encoded line per deps.log call).
  // The local-run wrapper accumulates every line into a []
  // and passes it here; production runs leave this unset —
  // stdout is the audit trail. The artifact writer emits
  // it to run.jsonl.
  runLog?: string[];
  // Per-stage wall-time rows. The runner's runStages
  // onStart/onEnd hooks populate this; the artifact writer
  // emits it to timing.json.
  stageTiming?: Array<{
    stage: string;
    startedAt: string;
    endedAt: string | null;
    durationMs: number | null;
    ok: boolean | null;
    error?: string;
  }>;
  // Dispatch-stage failures (the expert was tried and
  // threw). Surfaced as expert-failures.json so an
  // operator chasing "why didn't the experts run?" has the
  // exact error string on disk. The placeholder summary
  // already surfaces these in the body; the artifact gives
  // the same data without re-running.
  expertFailures?: Array<{ name: string; err: unknown }>;
   // Q3 2026 in-flight dispatch snapshot path. When set,
   // the artifact writer copies the snapshot file to
   // <outDir>/expert-progress.json so an operator can
   // inspect which experts completed mid-dispatch.
   dispatchSnapshotPath?: string;
  // BOOP-PR-META provenance: the head SHA the grounding
  // narrative the run was grounded against was authored/amended at.
  // Recorded in manifest.json so an artifact is auditable against
  // the narrative base it used.
  narrativeSha?: string | null;
  // Local-review mode (`bun run review`): the "GitHub" side
  // effects landed in the recorder, not on github.com.
  // Recorded in manifest.json as run.mode + totals.deliveredToGithub
  // so the artifact can't be misread as "summaryPosted: true → the
  // PR has a comment" (2026-09-16 retro, action item 5: four local
  // runs all carried summaryPosted: true while the PR itself had
  // none of them).
  localMode?: boolean;
  // Canonical findings the narrator folded away (see
  // State.dedupeRecord). Emitted into findings.json as `folded`
  // and counted in the manifest as totals.findingFolded so the
  // ledger reconciles against the comment the author actually
  // reads (2026-09-16 retro, action item 4).
  dedupeRecord?: import("../src/types.ts").DedupeRecordEntry[];
  // Output dir (so the manifest is self-describing)
  outDir: string;
  // Run id (randomUUID from run())
  reviewId: string | null;
};

export type DiffFileEntry = {
  path: string;
  size: number;
  binary: boolean;
  captureStatus: "captured" | "skipped-too-large" | "skipped-not-in-walk";
};

const SNIPPET_BYTE_CAP = 64 * 1024;

export async function writeArtifact(
  meta: ArtifactMeta,
  recorder: ArtifactRecorder,
  walkthrough: string,
  walkthroughCoverageGaps: string[],
  findingsPosted: Array<{
    id: string;
    expert: string;
    severity: string;
    title: string;
    body: string;
    path?: string;
    line?: number;
  }>,
  findingsRejected: Array<{
    id: string;
    expert: string;
    severity: string;
    title: string;
    body: string;
    path?: string;
    line?: number;
    rejected_reason: string;
  }>,
  priorFindingsSummary:
    | {
        total: number;
        fixed: number;
        stillOpen: number;
        notVerifiable: number;
        block: string;
        findings: Array<{
          id: string;
          expert: string;
          severity: string;
          title: string;
          body: string;
          path?: string;
          line?: number;
          status: string;
          rationale: string;
        }>;
      }
    | null,
  orchestratorTelemetry: {
    lens: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    stepCount: number;
  } | null,
  perLensCost: Array<{
    lens: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    stepCount: number;
  }>,
  repoDir: string,
  prHeadSha: string,
  changedPaths: string[],
  parseContext: {
    parseError: string | null;
    rawLlmOutput: string | null;
  },
): Promise<void> {
  const outDir = meta.outDir;
  await fs.mkdir(outDir, { recursive: true });
  await fs.mkdir(path.join(outDir, "diff", "snippets"), { recursive: true });

  // manifest.json first — it's the operator's first read.
  await writeJson(path.join(outDir, "manifest.json"), buildManifest(meta, recorder));

  // Summary. The runner's Review may carry parseError (the
  // LLM produced a structured block but the SUMMARY was empty
  // or echoed a garbage pattern) — when that happens, save
  // the raw LLM output to raw-llm-output.txt so the operator
  // can see what the model actually returned, and replace
  // summary.md with a failure-context page rather than an
  // empty placeholder.
  const rawLlmOutput = parseContext.rawLlmOutput;
  const parseError = parseContext.parseError;

  if (recorder.summary) {
    await writeText(path.join(outDir, "summary.body.html"), recorder.summary.body);
    await writeText(
      path.join(outDir, "summary.md"),
      stripMarkdownForMd(recorder.summary.body),
    );
  } else if (parseError) {
    // The recorder didn't catch a summary (because the runner
    // short-circuited before the post). Write a failure context
    // page summarising what we know plus the raw LLM output.
    const header =
      `# Review failed\n\n` +
      `The runner rejected the LLM's response: \`${parseError}\`.\n\n` +
      `Outputs below — the executor's structured fields came back empty\n` +
      `or invalid, so nothing was posted to GitHub. The raw LLM output\n` +
      `is preserved verbatim in \`raw-llm-output.txt\` so you can see\n` +
      `exactly what the model emitted. Re-run with\n` +
      `\`--model <different-id>\` if this looks like a model output bug.\n`;
    await writeText(path.join(outDir, "summary.md"), header);
  } else {
    await writeText(
      path.join(outDir, "summary.md"),
      "_no summary was produced — runner exited before posting_\n",
    );
  }

  if (parseError && rawLlmOutput != null) {
    await writeText(
      path.join(outDir, "raw-llm-output.txt"),
      `parseError: ${parseError}\n\n---\n\n${rawLlmOutput}\n`,
    );
  } else if (rawLlmOutput != null) {
    await writeText(
      path.join(outDir, "raw-llm-output.txt"),
      rawLlmOutput + "\n",
    );
  }

  // Reasoning content. The narrator emits reasoning deltas as
  // separate output items (deepseek-v4-flash-0731 with
  // reasoning_effort>0, o1/o3, claude extended thinking, etc.).
  // Local-run materialises them to `reasoning.md` so an
  // operator can audit why the model chose the path it did;
  // production keeps the count in manifest.json but never
  // posts the content to the dashboard (reasoning text is
  // operator audit material, not telemetry). Gated on
  // BOOP_DEBUG=1 (passed via meta.debug) so a default local
  // run doesn't ship reasoning.md unless the operator asked
  // for it.
  if (
    meta.debug &&
    Array.isArray(meta.reasoning) &&
    meta.reasoning.length > 0
  ) {
    const header =
      `# Reasoning content\n\n` +
      `Model: \`${meta.model}\` on \`${meta.prHeadSha.slice(0, 12)}\`.\n` +
      `Chunks: ${meta.reasoning.length}; total chars: ${meta.reasoning.reduce((n, s) => n + s.length, 0)}.\n\n` +
      `---\n\n`;
    await writeText(
      path.join(outDir, "reasoning.md"),
      header + meta.reasoning.join("\n\n"),
    );
  }

  // Status thread
  if (recorder.statusThread) {
    await writeText(
      path.join(outDir, "status-thread.md"),
      stripMarkdownForMd(recorder.statusThread.body),
    );
  }

  // Inlines
  await writeJson(path.join(outDir, "inlines.json"), {
    count: recorder.inlines.length,
    inlines: recorder.inlines,
  });

  // Findings + kill-filter. `folded` is the dedupe record:
  // canonical findings the summary table doesn't show because
  // the narrator merged them into another row / prose. posted +
  // rejected + folded == what the comment surfaces + what it
  // merged, with no unexplained gap between ledger and comment.
  await writeJson(path.join(outDir, "findings.json"), {
    posted: findingsPosted,
    rejected: findingsRejected,
    ...(Array.isArray(meta.dedupeRecord) && meta.dedupeRecord.length > 0
      ? { folded: meta.dedupeRecord }
      : {}),
  });
  await writeJson(path.join(outDir, "kill-filter.json"), {
    emitted: findingsPosted.length + findingsRejected.length,
    kept: findingsPosted.length,
    rejected: findingsRejected.length,
    byRejectedReason: countBy(findingsRejected, (f) => f.rejected_reason || "(unknown)"),
    byKeptSeverity: countBy(findingsPosted, (f) => f.severity),
    byRejectedSeverity: countBy(findingsRejected, (f) => f.severity),
  });

  // Prior findings (re-review only)
  if (priorFindingsSummary) {
    await writeJson(path.join(outDir, "prior-findings.json"), priorFindingsSummary);
  }

  // Full run log (one JSON line per deps.log call). The
  // runner accumulates every log call into meta.runLog; we
  // serialize it as run.jsonl so the artifact carries the
  // same call sequence the operator would have seen on
  // stdout. Skipped when runLog is empty / unset (production
  // runs do not pass runLog — stdout is the audit trail).
  if (Array.isArray(meta.runLog) && meta.runLog.length > 0) {
    await writeText(
      path.join(outDir, "run.jsonl"),
      meta.runLog.join("\n") + "\n",
    );
  }

  // Per-stage wall-time rows. The runner's runStages
  // onStart/onEnd hooks populate meta.stageTiming; we emit
  // it as timing.json so an operator chasing "which stage
  // hung?" has a wall-time breakdown without correlating
  // stdout timestamps by hand. The boop-210-5 incident
  // (expert dispatch hung on 5-min timeout): the artifact
  // had no per-stage timing, so the operator had to
  // cross-reference log timestamps by hand to see which
  // stage stalled.
  if (Array.isArray(meta.stageTiming) && meta.stageTiming.length > 0) {
    await writeJson(path.join(outDir, "timing.json"), meta.stageTiming);
  }

  // Expert failures (the dispatch stage populated
  // state.failedExperts). Materialised to expert-failures.json
  // so a partial-failure run's on-disk artifact names every
  // expert that failed, the model it used, and the error
  // string the SDK returned. The placeholder summary
  // already surfaces these in the body; the artifact gives
  // the same data without re-running.
  //
  // BOOP-313: two-file split. `expert-failures.json` stays
  // the lightweight dashboard-facing summary (additive
  // fields only — backward compatible with the pre-BOOP-313
  // shape). `expert-failures-detail.json` carries the full
  // structured payload from serializeExpertFailure:
  // statusCode, contentType, body (≤2 KB), raw (≤4 KB),
  // durationMs, stackDetail, retryAfterMs. The dashboard
  // reads the summary file; an operator chasing a failure
  // opens the detail file.
  if (
    Array.isArray(meta.expertFailures) &&
    meta.expertFailures.length > 0
  ) {
    const summaries = meta.expertFailures.map((f) => ({
      name: f?.name || "(unnamed)",
      error:
        f?.err instanceof Error
          ? { message: f.err.message, name: f.err.name }
          : String(f?.err ?? "(unknown)"),
    }));
    await writeJson(
      path.join(outDir, "expert-failures.json"),
      summaries,
    );
    const details = meta.expertFailures.map((f) =>
      serializeExpertFailure(f?.name || "(unnamed)", f?.err),
    );
    await writeJson(
      path.join(outDir, "expert-failures-detail.json"),
      details,
    );
  }

  // Q3 2026 in-flight dispatch snapshot. The runner
  // maintains <workdir>/expert-progress.json as it goes;
  // copy it into the artifact under the same name so an
  // operator can inspect what was completed / failed mid-
  // dispatch without poking around the runner's workdir.
  // Missing snapshot = feature not enabled = no-op.
  if (meta.dispatchSnapshotPath) {
    try {
      const raw = await fs.readFile(meta.dispatchSnapshotPath, "utf8");
      const parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      await writeJson(path.join(outDir, "expert-progress.json"), parsed);
    } catch {
      // Snapshot missing / corrupt / mid-write. Not worth
      // failing the artifact write — the snapshot is
      // best-effort. Write an empty placeholder so the
      // file's existence matches its name's promise.
      await writeJson(path.join(outDir, "expert-progress.json"), {
        completed: [],
        findings: [],
        lensTelemetry: [],
        failed: [],
        note: "snapshot not found at end of run",
      });
    }
  }

  // Coverage gaps
  await writeJson(path.join(outDir, "coverage.json"), {
    gaps: walkthroughCoverageGaps,
    walkthrough: walkthrough,
  });

  // Telemetry
  await writeJson(path.join(outDir, "telemetry.json"), {
    orchestrator: orchestratorTelemetry,
    perLens: perLensCost,
  });

// Diff metadata + snippets
  const diffEntries: DiffFileEntry[] = [];
  for (const p of changedPaths) {
    const entry = await captureDiffSnippet(outDir, p, repoDir, prHeadSha);
    diffEntries.push(entry);
  }
  await writeJson(path.join(outDir, "diff", "files-changed.json"), {
    count: diffEntries.length,
    entries: diffEntries,
  });

  // Prometheus snapshot (plain text — operators copy/paste into
  // text-based monitoring tools or share on Slack).
  await writeText(
    path.join(outDir, "prometheus-snapshot.txt"),
    renderPrometheusSnapshot(meta, recorder, orchestratorTelemetry, perLensCost),
  );

  // artifact.manifest.json — index of every file we wrote.
  const files = await listArtifactFiles(outDir);
  // BOOP-315: the streams block. Walked from disk (not threaded
  // through meta) so it is accurate even when the runner crashed
  // mid-stage: whatever stream files landed is what gets
  // reported. Omitted entirely when no stage streamed.
  const streams = await buildStreamsManifest(outDir);
  await writeJson(path.join(outDir, "artifact.manifest.json"), {
    schema: "boop-artifact/v1",
    generatedAt: new Date().toISOString(),
    rootPath: path.relative(process.cwd(), outDir) || ".",
    fileCount: files.length,
    files: files.map((f) => path.relative(outDir, f)),
    ...(streams ? { streams } : {}),
  });
}

// buildStreamsManifest walks <outDir>/streams/<runId>/<stage>/
// and renders the manifest's streams block (BOOP-315):
//   { dir: "streams/<runId>/", stages: [{ stage, events, bytes,
//     summaryBytes, summaryTruncated?, overCap? }] }
//
// Per-stage stats come from the sink's meta.json when present
// (authoritative, includes the soft-warning flags); the fallback
// re-derives events/bytes from the files so a run killed between
// the last event and the sink close still reports the stage.
// Returns null when the streams root is absent or no stage has a
// JSONL file.
export type StreamsManifest = {
  dir: string;
  stages: Array<{
    stage: string;
    events: number;
    bytes: number;
    summaryBytes: number;
    summaryTruncated?: boolean;
    overCap?: boolean;
    error?: string;
  }>;
};

export async function buildStreamsManifest(
  outDir: string,
): Promise<StreamsManifest | null> {
  const streamsRoot = path.join(outDir, "streams");
  let runIds: string[] = [];
  try {
    const entries = await fs.readdir(streamsRoot, { withFileTypes: true });
    runIds = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }
  const stages: StreamsManifest["stages"] = [];
  for (const runId of runIds) {
    const runDir = path.join(streamsRoot, runId);
    let stageDirs: string[] = [];
    try {
      const entries = await fs.readdir(runDir, { withFileTypes: true });
      stageDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    for (const stage of stageDirs.sort()) {
      const stageDir = path.join(runDir, stage);
      const jsonl = path.join(stageDir, `${stage}.jsonl`);
      let stat: { size: number } | null = null;
      try {
        stat = await fs.stat(jsonl);
      } catch {
        continue;
      }
      // meta.json is the sink's own record — prefer it.
      try {
        const raw = await fs.readFile(path.join(stageDir, "meta.json"), "utf8");
        const meta = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Partial<StreamsManifest["stages"][number]>;
        if (
          typeof meta.events === "number" &&
          typeof meta.bytes === "number" &&
          typeof meta.summaryBytes === "number"
        ) {
          stages.push({
            stage,
            events: meta.events,
            bytes: meta.bytes,
            summaryBytes: meta.summaryBytes,
            ...(meta.summaryTruncated ? { summaryTruncated: true } : {}),
            ...(meta.overCap ? { overCap: true } : {}),
            ...(typeof meta.error === "string" ? { error: meta.error } : {}),
          });
          continue;
        }
      } catch {
        // Missing/corrupt meta — fall through to the scan.
      }
      // Fallback: count JSONL lines + stat the summary. A torn
      // final line (hard kill mid-write) still counts as a line —
      // close enough for the manifest's purposes.
      let events = 0;
      try {
        const raw = await fs.readFile(jsonl, "utf8");
        events = raw.split("\n").filter((l) => l.trim().length > 0).length;
      } catch {
        events = 0;
      }
      let summaryBytes = 0;
      try {
        const st = await fs.stat(path.join(stageDir, `${stage}.summary.md`));
        summaryBytes = st.size;
      } catch {
        summaryBytes = 0;
      }
      stages.push({ stage, events, bytes: stat.size, summaryBytes });
    }
  }
  if (stages.length === 0) return null;
  return {
    dir: `streams/${runIds[0] ?? ""}/`,
    stages,
  };
}

function buildManifest(meta: ArtifactMeta, recorder: ArtifactRecorder): unknown {
  return {
    schema: "boop-artifact/v1",
    run: {
      startedAt: meta.startedAt,
      finishedAt: meta.finishedAt,
      durationMs: meta.durationMs,
      model: meta.model,
      toolsEnabled: meta.toolsEnabled,
      reviewId: meta.reviewId,
      // "local-recorder" (bun run review: posts landed in the
      // recorder, not GitHub) or "github" (production K8s run).
      mode: meta.localMode ? "local-recorder" : "github",
      // BOOP-PR-META provenance (null when the run was not
      // narrative-grounded).
      narrativeSha: meta.narrativeSha ?? null,
    },
    pr: {
      owner: meta.prOwner,
      repo: meta.prRepo,
      number: meta.prNumber,
      headSha: meta.prHeadSha,
      baseRef: meta.prBaseRef,
      baseSha: meta.prBaseSha,
      url: meta.prUrl,
    },
    totals: {
      summaryPosted: !!recorder.summary,
      // False for local-recorder runs: the comment body was
      // captured to disk (summary.body.html) but never reached
      // github.com. Read together with summaryPosted —
      // "posted: true, deliveredToGithub: false" means "in the
      // artifact only".
      deliveredToGithub: !meta.localMode,
      inlineCount: recorder.inlines.length,
      findingEmitted: meta.findingEmitted,
      findingPosted: meta.findingPosted,
      findingRejected: meta.findingRejected,
      // Findings the narrator folded into another row or prose
      // (the gap between the ledger and the comment's table).
      findingFolded: Array.isArray(meta.dedupeRecord)
        ? meta.dedupeRecord.length
        : 0,
      confidence: meta.confidence,
      parseFailed: meta.parseFailed,
      // Reasoning chunk count + total char count surface here
      // even when the content is not materialised to a file
      // (production, where reasoning stays in memory only).
      // Operators glancing at manifest.json can tell whether the
      // narrator produced reasoning without opening reasoning.md.
      reasoningChunks:
        Array.isArray(meta.reasoning) && meta.reasoning.length > 0
          ? meta.reasoning.length
          : 0,
      reasoningChars:
        Array.isArray(meta.reasoning) && meta.reasoning.length > 0
          ? meta.reasoning.reduce((n, s) => n + s.length, 0)
          : 0,
    },
    octokitCalls: recorder.calls,
  };
}

// captureDiffSnippet writes the post-diff file content to
// `${outDir}/diff/snippets/<path>`. Big files are skipped
// (>SNIPPET_BYTE_CAP) so the artifact doesn't balloon; missing
// files are recorded as "skipped-not-in-walk" so the operator
// knows the path changed but was not present at HEAD.
//
// Pre-fix bug: the outDir argument was missing and `path.join`
// produced a relative `diff/snippets/...` path that resolved
// against the runner's cwd. A `bun run review` from
// `apps/runner/` populated `apps/runner/diff/snippets/...`
// with copies of the PR files — which then tripped bun's
// `*.test.ts` glob on the next `bun test`, surfacing
// 5 unhandled module-resolution errors from files like
// `apps/runner/diff/snippets/apps/runner/src/lib/experts.test.ts`
// (`Cannot find module './openrouter.ts'`). The tests are
// pure noise (those files are not part of the runner) but
// they look like real failures. Pass outDir explicitly so
// snippets always land inside the artifact outDir.
async function captureDiffSnippet(
  outDir: string,
  p: string,
  repoDir: string,
  prHeadSha: string,
): Promise<DiffFileEntry> {
  // Normalize path: drop the leading slash if any.
  const norm = p.startsWith("/") ? p.slice(1) : p;
  let buf: Buffer;
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const res = await exec("git", ["show", `${prHeadSha}:${norm}`], {
      cwd: repoDir,
      maxBuffer: SNIPPET_BYTE_CAP * 2,
    });
    buf = Buffer.from(res.stdout || "", "utf8");
  } catch (_err) {
    return {
      path: norm,
      size: 0,
      binary: false,
      captureStatus: "skipped-not-in-walk",
    };
  }
  // Detect binary by checking for null bytes in the first
  // 4096 bytes. Cheap heuristic — git itself would do better,
  // but for a binary marker this is enough.
  const head = buf.slice(0, Math.min(4096, buf.length));
  const binary = head.includes("\u0000");
  if (buf.length > SNIPPET_BYTE_CAP) {
    return {
      path: norm,
      size: buf.length,
      binary,
      captureStatus: "skipped-too-large",
    };
  }
  const out = path.join(outDir, "diff", "snippets", norm);
  await fs.mkdir(path.dirname(out), { recursive: true });
  if (binary) {
    // Record the size + binary flag but skip the bytes so
    // the artifact stays text-only.
    await writeJson(out + ".meta.json", {
      path: norm,
      size: buf.length,
      binary: true,
      captureStatus: "skipped-binary",
    });
    return {
      path: norm,
      size: buf.length,
      binary: true,
      captureStatus: "skipped-binary",
    };
  }
  await fs.writeFile(out, buf);
  return {
    path: norm,
    size: buf.length,
    binary: false,
    captureStatus: "captured",
  };
}

function countBy<T>(arr: T[], keyFn: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of arr) {
    const k = keyFn(t);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function writeText(filePath: string, body: string): Promise<void> {
  await fs.writeFile(filePath, body, "utf8");
}

// stripMarkdownForMd strips the HTML-comment markers
// and post-footer divider so a Markdown viewer renders
// the summary nicely. The full body still lives in
// summary.body.html for byte-perfect re-publication.
function stripMarkdownForMd(body: string): string {
  // Drop HTML comments (boop-head-sha, boop-review-id).
  let out = body.replace(/<!--\s*boop-[a-z-]+:[^>]*-->\s*/g, "");
  // Drop the trailing "<sub>Posted by BoopPr ...</sub>" footer.
  out = out.replace(/\n*<sub>Posted by BoopPr[\s\S]*?<\/sub>\s*$/, "");
  // Trim trailing whitespace.
  return out.trimEnd() + "\n";
}

// renderPrometheusSnapshot is a plain-text dump of the
// boop_* metric families. Operators copy/paste this into
// or paste alongside a real /metrics scrape; the values
// won't match exactly because the dump is reconstructed
// from the recorded counters.
function renderPrometheusSnapshot(
  meta: ArtifactMeta,
  recorder: ArtifactRecorder,
  orchestrator:
    | {
        lens: string;
        model: string;
        provider: string;
        inputTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        costUsd: number;
        stepCount: number;
      }
    | null,
  perLens: Array<{
    lens: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    stepCount: number;
  }>,
): string {
  const lines: string[] = [];
  lines.push("# HELP boop_artifact_info 1");
  lines.push("# TYPE boop_artifact_info gauge");
  lines.push("boop_artifact_info{run_id=\"" + (meta.reviewId || "") + "\",pr_sha=\"" + meta.prHeadSha + "\"} 1");
  lines.push("# HELP boop_artifact_cost_usd_total Total cost (USD) by lens");
  lines.push("# TYPE boop_artifact_cost_usd_total counter");
  if (orchestrator) {
    lines.push(`boop_artifact_cost_usd_total{lens="orchestrator"} ${orchestrator.costUsd.toFixed(6)}`);
  }
  for (const l of perLens) {
    lines.push(`boop_artifact_cost_usd_total{lens="${l.lens}"} ${l.costUsd.toFixed(6)}`);
  }
  lines.push("# HELP boop_artifact_findings_total Findings by lens and severity");
  lines.push("# TYPE boop_artifact_findings_total gauge");
  lines.push(`boop_artifact_findings_total{outcome="posted"} ${meta.findingPosted}`);
  lines.push(`boop_artifact_findings_total{outcome="rejected"} ${meta.findingRejected}`);
  lines.push(`boop_artifact_findings_total{outcome="emitted"} ${meta.findingEmitted}`);
  lines.push("# HELP boop_artifact_inlines_posted Total inline comments recorded");
  lines.push("# TYPE boop_artifact_inlines_posted gauge");
  lines.push(`boop_artifact_inlines_posted ${recorder.inlines.length}`);
  return lines.join("\n") + "\n";
}

async function listArtifactFiles(outDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = prefix ? path.join(prefix, e.name) : e.name;
      if (e.isDirectory()) {
        await walk(full, rel);
      } else {
        out.push(full);
      }
    }
  }
  await walk(outDir, "");
  out.sort();
  return out;
}

// The files every completed writeArtifact call must leave on
// disk. run.jsonl / timing.json / expert-failures.json are
// conditional (empty runLog / stage list / no failures skip
// them), so they stay out of the core set. The 2026-09-04
// artifact audit: 6 of 18 review runs left an empty output
// dir — the run died (timeout SIGKILL, or a throw between dir
// creation and the first write) with no on-disk trace of the
// review, and "[review] artifact written to ..." printed on a
// dir that held nothing. writeArtifact now verifies after the
// second pass so an incomplete artifact is named, not silent.
export const CORE_ARTIFACT_FILES = [
  "manifest.json",
  "summary.md",
  "inlines.json",
  "findings.json",
  "kill-filter.json",
  "coverage.json",
  "telemetry.json",
  "artifact.manifest.json",
] as const;

export type ArtifactVerification = {
  missing: string[];
  empty: string[];
};

// verifyArtifact stats every core artifact file in outDir and
// reports the ones that are missing or zero bytes. Read-only —
// never repairs, never throws for a missing file (a fully
// absent outDir yields every file in `missing`).
export async function verifyArtifact(
  outDir: string,
): Promise<ArtifactVerification> {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const name of CORE_ARTIFACT_FILES) {
    try {
      const st = await fs.stat(path.join(outDir, name));
      if (!st.isFile() || st.size === 0) empty.push(name);
    } catch {
      missing.push(name);
    }
  }
  return { missing, empty };
}