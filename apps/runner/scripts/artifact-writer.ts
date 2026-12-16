// Artifact writer for `bun run review`.
//
// Writes the artifact bundle to disk under the operator-specified
// output directory (or a default path under cwd). The bundle
// contains:
//   artifact.manifest.json         — THE manifest (BOOP-74):
//                                    file index + streams block +
//                                    run metadata + pr + totals,
//                                    schema boop-artifact/v2
//   manifest.json                  — one-release pointer to
//                                    artifact.manifest.json
//                                    ({"moved_to": ...}), then
//                                    deleted
//   summary.md                    — the rendered summary body
//   summary.body.html             — full PR-comment body for diff/inspection
//   inlines.json                  — array of inline comments (path, line, body)
//   findings.json                 — posted + rejected (with rejected_reason)
//                                   + non_issues (BOOP-360: verified
//                                   non-issues that survived the
//                                   kill filter's no-anchor rule)
//                                   + unanchored (BOOP-356: the rows
//                                   folded into the summary's
//                                   "Findings without a resolved
//                                   anchor" section, each with the
//                                   path-in-diff marker)
//   kill-filter.json              — emitted vs kept per tier, with
//                                   non_issues counted apart (BOOP-360)
//   fix-prompt.md                 — the agent fix prompt (local mode
//                                   only; scripts/fix-prompt.ts renders
//                                   it from the findings ledger)
//   prior-findings.json           — only on re-review
//   coverage.json                 — coverage gaps + walkthrough
//                                   sha256 + 400-char excerpt
//                                   (BOOP-74: the full text lives
//                                   in raw-llm-output.txt + streams)
//   telemetry.json                — orchestrator + per-lens cost rows
//   status-thread.md              — the rendered status thread body
//   run.jsonl                     — every JSON log line the runner emitted
//   timing.json                   — per-stage wall-time rows
//   expert-failures.json          — failed experts (partial-dispatch only)
//   reasoning.md                  — model reasoning content (BOOP_DEBUG=1 only)
//   diff/files-changed.json       — list of changed paths (complete)
//   diff/snippets/<path>          — post-diff file content (review-relevant
//                                   files only — BOOP-74 scopes fixtures,
//                                   testdata, node_modules, lockfiles,
//                                   generated files, docs/tickets, and caps
//                                   the total at SNIPPET_CAP)
//   prometheus-snapshot.txt       — boop_* metrics plain-text dump
//   streams/<runId>/<stage>/      — per-stage SDK event streams
//                                   (<stage>.jsonl raw events,
//                                   <stage>.summary.md digest,
//                                   meta.json) written by the
//                                   runner when BOOP_STREAMS_DIR
//                                   is set (BOOP-65)
//
// What is NOT captured: the codebase itself. Only changed
// surface (per-file post-diff content for small, review-relevant
// files) plus the runner's review artifacts. This keeps the artifact size
// bounded and avoids shipping unrelated source files.

import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import { serializeExpertFailure } from "../src/lib/llm/errors.ts";
import type { SummaryLintReport } from "../src/lib/summary_lint.ts";
import type { Finding, LensTelemetry, UnanchoredInline } from "../src/types.ts";
import { summarizeUsage, sumRunLogUsage } from "../src/local-cli/usage.ts";
import type {
  ArtifactRecorder,
  ArtifactSummary,
  ArtifactInline,
} from "./artifact-octokit.ts";
import {
  FIX_PROMPT_FILENAME,
  asFindings,
  renderLocalFixPrompt,
  reviewWasIncomplete,
  tldrFromSummary,
  verdictFromRunLog,
} from "./fix-prompt.ts";

/**
 * The finding ledger's totals, derived inside writeArtifact from the
 * same arrays the files carry (BOOP-360, PR #729 F7):
 *
 *   emitted == posted + nonIssue + rejected
 *
 * A caller-supplied count cannot drift these — the manifest and the
 * prometheus snapshot read the derivation, never a second copy.
 */
export type FindingTotals = {
  posted: number;
  nonIssue: number;
  rejected: number;
  emitted: number;
};

/**
 * An explicit empty ledger. Exported so a direct `renderPrometheusSnapshot`
 * caller (a test) states its zero totals instead of an omitted argument
 * silently publishing zeros (PR #729 F10).
 */
export const ZERO_FINDING_TOTALS: Readonly<FindingTotals> = Object.freeze({
  posted: 0,
  nonIssue: 0,
  rejected: 0,
  emitted: 0,
});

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
  // BOOP-360 (PR #729 F7): the finding ledger's totals are NOT caller
  // fields. The writer derives them from the same arrays it writes to
  // findings.json — the BOOP-69 rule (the copies can't disagree) — so
  // the manifest and the metric snapshot cannot contradict the files
  // beside them. See FindingTotals.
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
  // Decision-call telemetry rows (verdict, bundle assignment, ...). They
  // are not lens rows, so without this the artifact ledger omitted them
  // and under-reported the run's spend (#1406).
  decisionTelemetry?: LensTelemetry[];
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
  // Recorded in artifact.manifest.json (BOOP-74) so an artifact is
  // auditable against the narrative base it used.
  narrativeSha?: string | null;
  // Local-review mode (`bun run review`): the "GitHub" side
  // effects landed in the recorder, not on github.com.
  // Recorded in artifact.manifest.json as run.mode +
  // totals.deliveredToGithub so the artifact can't be misread as
  // "summaryPosted: true → the PR has a comment" (2026-09-16 retro,
  // action item 5: four local runs all carried summaryPosted: true
  // while the PR itself had none of them).
  localMode?: boolean;
  // Canonical findings the narrator folded away (see
  // State.dedupeRecord). Emitted into findings.json as `folded`
  // and counted in the manifest as totals.findingFolded so the
  // ledger reconciles against the comment the author actually
  // reads (2026-09-16 retro, action item 4).
  dedupeRecord?: import("../src/types.ts").DedupeRecordEntry[];
  // BOOP-356: the narrator inline comments the anchor resolver folded
  // into the summary's "Findings without a resolved anchor" section
  // (State.unanchoredInlines — the scripts read State, they never
  // re-resolve anchors). Emitted into findings.json as `unanchored`
  // and counted as totals.findingUnanchored, so a folded finding is
  // actionable from the artifact without parsing summary.md prose.
  // Conditional like `folded`: omitted when empty.
  unanchoredInlines?: UnanchoredInline[];
  // BOOP-82: the findings the posted summary renders in the
  // "Also flagged (not inlined)" section (State.overflowRows — the
  // scripts read State, they never re-derive the set). Emitted into
  // findings.json as `overflow` and counted as totals.findingOverflow:
  // the invariant's visible term, `folded`'s hidden one. Conditional
  // like `folded`: omitted when empty.
  overflowRows?: import("../src/types.ts").OverflowRow[];
  // BOOP-83: pre-post summary lint findings (hit count, samples).
  summaryLint?: SummaryLintReport;
  // Output dir (so the manifest is self-describing)
  outDir: string;
  // Run id (randomUUID from run())
  reviewId: string | null;
};

export type DiffFileEntry = {
  path: string;
  size: number;
  binary: boolean;
  captureStatus:
    | "captured"
    | "skipped-too-large"
    | "skipped-not-in-walk"
    | "skipped-binary"
    | "skipped-scoped"
    | "skipped-snippet-cap";
};

const SNIPPET_BYTE_CAP = 64 * 1024;

// BOOP-74: the diff/snippets budget. The canon#5 artifact
// shipped 129 files, 39 of them review-irrelevant materialized
// copies (15 evaluation fixtures + 24 ticket docs). Snippets are
// scoped to review-relevant files and capped; the changed-path
// accounting (diff/files-changed.json) stays complete either way
// — only the on-disk copies are scoped.
export const SNIPPET_CAP = 80;

// Lockfile basenames never inform the review; their diffs are
// noise lines.
const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  "go.sum",
  "go.work.sum",
]);

// isSnippetScoped reports whether a changed path is
// review-irrelevant for snippet materialization. Returns the
// scope reason (for the run log / manifest note) or null when
// the path is snippet-worthy. Path segments are checked so a
// top-level `fixtures/` dir and a nested `src/fixtures/` both
// scope.
export function isSnippetScoped(normPath: string): string | null {
  const p = normPath.startsWith("/") ? normPath.slice(1) : normPath;
  const segments = p.split("/");
  const base = segments[segments.length - 1] || "";
  const dirs = segments.slice(0, -1);
  if (dirs.some((s) => s === "fixtures" || s === "testdata" || s === "node_modules")) {
    return "review-irrelevant directory";
  }
  // docs/tickets/ — the segment pair, so a hypothetical
  // `src/tickets/` is not caught by accident.
  if (dirs.some((s, i) => s === "docs" && dirs[i + 1] === "tickets")) {
    return "ticket doc";
  }
  if (LOCKFILE_BASENAMES.has(base)) {
    return "lockfile";
  }
  // Generated files: *.gen.* (skill_index.gen.ts, *.gen.go, …)
  // and Go's *_gen.go convention.
  if (/\.gen\./.test(base) || /_gen\.go$/.test(base)) {
    return "generated file";
  }
  return null;
}

export async function writeArtifact(
  meta: ArtifactMeta,
  recorder: ArtifactRecorder,
  walkthrough: string,
  walkthroughCoverageGaps: string[],
  // BOOP-97: reject_stage and validatorReason travel with each finding —
  // both were once dropped by a hand-copied projection declared here,
  // which is exactly the drift BOOP-429 closed. The two finding parameters
  // below are the runtime Finding type itself, not a redeclared shape
  // (BOOP-429 review round 1, F1): findings.json serializes these objects
  // verbatim, so a hand-copied projection could only ever under-declare
  // the fields that ride along anyway. scripts/ sits outside tsc (tsconfig
  // excludes it), so artifact-writer.test.ts pins this annotation.
  //
  // priorFindingsSummary below is deliberately still a hand-copied shape:
  // it merges the runtime PriorFindingSummary with a projection of the
  // runtime prior findings, and serializing those verbatim would widen the
  // persisted prior-findings.json beyond what any consumer reads — against
  // BOOP-74's artifact diet and without a ticket asking for it (BOOP-429
  // review round 2, O2).
  findingsPosted: Finding[],
  findingsRejected: Finding[],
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
    /** True when the row records a failed attempt's spend. */
    failed?: boolean;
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

  // BOOP-74: one manifest. manifest.json is a pointer for one
  // release; artifact.manifest.json (written last, so its file
  // index is complete) carries run/pr/totals + the file list
  // under schema boop-artifact/v2. resume.ts's readers switch to
  // artifact.manifest.json in the same commit.
  await writeJson(path.join(outDir, "manifest.json"), {
    moved_to: "artifact.manifest.json",
  });

  // Summary. The runner's Review may carry parseError (the
  // LLM produced a structured block but the SUMMARY was empty
  // or echoed a garbage pattern) — when that happens, save
  // the raw LLM output to raw-llm-output.txt so the operator
  // can see what the model actually returned, and replace
  // summary.md with a failure-context page rather than an
  // empty placeholder.
  const rawLlmOutput = parseContext.rawLlmOutput;
  const parseError = parseContext.parseError;

  let summaryMarkdown: string;
  if (recorder.summary) {
    await writeText(path.join(outDir, "summary.body.html"), recorder.summary.body);
    summaryMarkdown = stripMarkdownForMd(recorder.summary.body);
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
    summaryMarkdown = header;
  } else {
    summaryMarkdown = "_no summary was produced — runner exited before posting_\n";
  }
  await writeText(path.join(outDir, "summary.md"), summaryMarkdown);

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
  // production keeps the count in artifact.manifest.json but
  // never posts the content to the dashboard (reasoning text is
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
  // the narrator merged them into another row / prose. `unanchored`
  // (BOOP-356) is the narrator inline comments the anchor resolver
  // folded into the summary's "Findings without a resolved anchor"
  // section. `non_issues` (BOOP-360 / ADR-RETRO-C-04) is verified
  // non-issues that survived the kill filter's no-anchor rule;
  // they render in the Non-Issues section and are counted separately
  // so the ratio panels stay honest.
  // posted + rejected + folded + unanchored + non_issues + overflow ==
  // what the comment surfaces + what it merged or demoted to prose,
  // with no unexplained gap between ledger and comment.
  const nonIssues = findingsPosted.filter((f) => f.kind === "non-issue");
  // The posted ledger this artifact reports is findings-only: the
  // non-issues ride in the caller's list but carry their own count,
  // so kept cannot silently absorb them (BOOP-360).
  const postedFindingCount = findingsPosted.length - nonIssues.length;
  // PR #729 F7: the totals derive from the arrays, not from a caller
  // copy — a manifest that contradicts findings.json cannot be built.
  const findingTotals: FindingTotals = {
    posted: postedFindingCount,
    nonIssue: nonIssues.length,
    rejected: findingsRejected.length,
    emitted: findingsPosted.length + findingsRejected.length,
  };
  await writeJson(path.join(outDir, "findings.json"), {
    posted: findingsPosted.filter((f) => f.kind !== "non-issue"),
    rejected: findingsRejected,
    ...(nonIssues.length > 0 ? { non_issues: nonIssues } : {}),
    ...(Array.isArray(meta.dedupeRecord) && meta.dedupeRecord.length > 0
      ? { folded: meta.dedupeRecord }
      : {}),
    ...(Array.isArray(meta.unanchoredInlines) && meta.unanchoredInlines.length > 0
      ? { unanchored: meta.unanchoredInlines }
      : {}),
    ...(Array.isArray(meta.overflowRows) && meta.overflowRows.length > 0
      ? { overflow: meta.overflowRows }
      : {}),
  });
  await writeJson(path.join(outDir, "kill-filter.json"), {
    emitted: findingsPosted.length + findingsRejected.length,
    kept: postedFindingCount,
    non_issues: nonIssues.length,
    rejected: findingsRejected.length,
    byRejectedReason: countBy(findingsRejected, (f) => f.rejected_reason || "(unknown)"),
    byKeptSeverity: countBy(findingsPosted.filter((f) => f.kind !== "non-issue"), (f) => f.severity),
    byRejectedSeverity: countBy(findingsRejected, (f) => f.severity),
  });

  // The local agent fix prompt (`boop-local prompt`). Rendered from
  // the same rows findings.json carries, so the prompt and the ledger
  // cannot disagree, and written before the manifest so the file index
  // lists it. Local mode only: the production artifact's prompt is the
  // receiver's BOOP-481 endpoint, which owns the posted/store state
  // this artifact does not have.
  if (meta.localMode) {
    const { prompt } = renderLocalFixPrompt({
      owner: meta.prOwner,
      repo: meta.prRepo,
      prNumber: meta.prNumber,
      headSha: meta.prHeadSha,
      runId: meta.reviewId ?? "",
      include: "actionable",
      verdict: verdictFromRunLog(meta.runLog ?? []),
      narrative: tldrFromSummary(summaryMarkdown),
      incomplete: reviewWasIncomplete(meta.parseFailed, !!recorder.summary),
      findings: [
        ...asFindings(findingsPosted, "posted"),
        ...asFindings(findingsRejected, "rejected"),
      ],
    });
    await writeText(path.join(outDir, FIX_PROMPT_FILENAME), prompt);
  }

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
  // BOOP-63: two-file split. `expert-failures.json` stays
  // the lightweight dashboard-facing summary (additive
  // fields only — backward compatible with the pre-BOOP-63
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

  // Coverage gaps. BOOP-74: the full walkthrough text is NOT
  // embedded here — it already lives in raw-llm-output.txt and
  // streams/<runId>/walkthrough/. coverage.json keeps the real
  // data (gaps) plus a sha256 pointer + a 400-char excerpt so
  // the copies can't disagree (the BOOP-69 totals skew is the
  // same class of failure).
  await writeJson(path.join(outDir, "coverage.json"), {
    gaps: walkthroughCoverageGaps,
    walkthrough_sha256: createHash("sha256").update(walkthrough || "").digest("hex"),
    walkthrough_excerpt: (walkthrough || "").slice(0, 400),
    ...(meta.summaryLint ? { summary_lint: meta.summaryLint } : {}),
  });

  // Telemetry
  // #1406: totals = lenses + decisions + orchestrator, the same sum the
  // panel's Usage row and the run index row use. runLog is the run log's
  // own sum; "excludes" names the gap when it is larger than the ledger.
  const decisionRows = meta.decisionTelemetry ?? [];
  const ledgerTotals = summarizeUsage({
    lens: perLensCost as LensTelemetry[],
    decisions: decisionRows,
    orchestrator: orchestratorTelemetry as LensTelemetry | null,
  });
  const runLogTotals = sumRunLogUsage(meta.runLog ?? []);
  // Compare integer tokens rather than costUsd: floating-point cost
  // sums can drift by ~1e-12 across identical call sets, while any
  // unledgered model call adds tokens.
  const unledgered =
    runLogTotals.calls > 0 &&
    (runLogTotals.outputTokens > ledgerTotals.outputTokens ||
      runLogTotals.inputTokens > ledgerTotals.inputTokens);
  await writeJson(path.join(outDir, "telemetry.json"), {
    orchestrator: orchestratorTelemetry,
    perLens: perLensCost,
    decisions: decisionRows,
    totals: ledgerTotals,
    ...(runLogTotals.calls > 0
      ? {
          runLog: runLogTotals,
          ...(unledgered
            ? {
                excludes:
                  "totals omit model calls logged in run.jsonl that no ledger row carries (retried or fallback attempts and calls outside the lens, decision and orchestrator rows); run.jsonl is the full per-call record",
              }
            : {}),
        }
      : {}),
  });

// Diff metadata + snippets. BOOP-74: the materialized copies
  // are scoped (fixtures, testdata, node_modules, lockfiles,
  // generated files, docs/tickets) and capped at SNIPPET_CAP;
  // files-changed.json stays COMPLETE — every changed path gets
  // an entry, skipped ones carry their captureStatus.
  const diffEntries: DiffFileEntry[] = [];
  let snippetsWritten = 0;
  let scopedSkipped = 0;
  let capSkipped = 0;
  for (const p of changedPaths) {
    const scopeReason = isSnippetScoped(p);
    if (scopeReason) {
      diffEntries.push({
        path: p.startsWith("/") ? p.slice(1) : p,
        size: 0,
        binary: false,
        captureStatus: "skipped-scoped",
      });
      scopedSkipped += 1;
      continue;
    }
    if (snippetsWritten >= SNIPPET_CAP) {
      diffEntries.push({
        path: p.startsWith("/") ? p.slice(1) : p,
        size: 0,
        binary: false,
        captureStatus: "skipped-snippet-cap",
      });
      capSkipped += 1;
      continue;
    }
    const entry = await captureDiffSnippet(outDir, p, repoDir, prHeadSha);
    // Both captured files and binary .meta.json sidecars count
    // against the on-disk budget.
    if (entry.captureStatus === "captured" || entry.captureStatus === "skipped-binary") {
      snippetsWritten += 1;
    }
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
    renderPrometheusSnapshot(meta, recorder, orchestratorTelemetry, perLensCost, findingTotals),
  );

  // artifact.manifest.json — THE single manifest (BOOP-74):
  // run/pr/totals moved here from manifest.json (schema
  // boop-artifact/v2, additive — the v1 file-index keys stay at
  // the top level). Written last so the file index reflects
  // everything on disk, including this file's final size class.
  const files = await listArtifactFiles(outDir);
  // BOOP-65: the streams block. Walked from disk (not threaded
  // through meta) so it is accurate even when the runner crashed
  // mid-stage: whatever stream files landed is what gets
  // reported. Omitted entirely when no stage streamed.
  const streams = await buildStreamsManifest(outDir);
  await writeJson(path.join(outDir, "artifact.manifest.json"), {
    schema: "boop-artifact/v2",
    ...buildManifest(meta, recorder, findingTotals),
    generatedAt: new Date().toISOString(),
    rootPath: path.relative(process.cwd(), outDir) || ".",
    fileCount: files.length,
    files: files.map((f) => path.relative(outDir, f)),
    ...(streams ? { streams } : {}),
    ...(meta.summaryLint ? { summaryLint: meta.summaryLint } : {}),
    snippets: {
      cap: SNIPPET_CAP,
      written: snippetsWritten,
      skippedScoped: scopedSkipped,
      skippedCap: capSkipped,
      ...(capSkipped > 0
        ? {
            note: `diff/snippets truncated at the ${SNIPPET_CAP}-file cap; ${capSkipped} changed paths have no on-disk snippet (see diff/files-changed.json)`,
          }
        : {}),
    },
  });
}

// buildStreamsManifest walks <outDir>/streams/<runId>/<stage>/
// and renders the manifest's streams block (BOOP-65):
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
    for (const stage of stageDirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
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

// buildManifest renders the run/pr/totals blocks. Since
// BOOP-74 it feeds artifact.manifest.json (schema
// boop-artifact/v2) — the schema key itself is owned by the
// caller. The finding totals arrive derived from the arrays
// (PR #729 F7), never read off meta, so the manifest cannot
// contradict findings.json or kill-filter.json.
function buildManifest(
  meta: ArtifactMeta,
  recorder: ArtifactRecorder,
  findingTotals: Readonly<FindingTotals>,
): unknown {
  return {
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
      // PR #729 F7: the finding ledger reads the derived totals, never
      // a caller copy — posted + nonIssues + rejected == emitted, and
      // the numbers cannot disagree with the files beside them.
      findingEmitted: findingTotals.emitted,
      findingPosted: findingTotals.posted,
      // BOOP-360: verified non-issues, counted apart from the posted
      // findings so the totals reconcile with findings.json's arrays.
      findingNonIssue: findingTotals.nonIssue,
      findingRejected: findingTotals.rejected,
      // Findings the narrator folded into another row or prose
      // (the gap between the ledger and the comment's table).
      findingFolded: Array.isArray(meta.dedupeRecord)
        ? meta.dedupeRecord.length
        : 0,
      // BOOP-356: findings demoted to the summary's "Findings
      // without a resolved anchor" section — the gap the unanchored
      // array in findings.json details row by row.
      findingUnanchored: Array.isArray(meta.unanchoredInlines)
        ? meta.unanchoredInlines.length
        : 0,
      // BOOP-82: findings rendered in the "Also flagged (not inlined)"
      // section — the overflow term of the posted-vs-comment invariant
      // (posted − unanchored == comment rows + folded + overflow).
      findingOverflow: Array.isArray(meta.overflowRows)
        ? meta.overflowRows.length
        : 0,
      confidence: meta.confidence,
      parseFailed: meta.parseFailed,
      // Reasoning chunk count + total char count surface here
      // even when the content is not materialised to a file
      // (production, where reasoning stays in memory only).
      // Operators glancing at the manifest (artifact.manifest.json)
      // can tell whether the narrator produced reasoning without
      // opening reasoning.md.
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
export function stripMarkdownForMd(body: string): string {
  // Drop HTML comments (boop-head-sha, boop-review-id).
  let out = body.replace(/<!--\s*boop-[a-z-]+:[^>]*-->\s*/g, "");
  // Drop the trailing "<sub>Posted by BoopPr ...</sub>" footer.
  out = stripPostedByFooter(out);
  // Trim trailing whitespace.
  return out.trimEnd() + "\n";
}

// stripPostedByFooter removes a trailing "<sub>Posted by BoopPr …</sub>"
// footer plus the newlines before it. Hand-scanned: the old
// `\n*<sub>Posted by BoopPr[\s\S]*?</sub>\s*$` backtracked
// super-linearly when the body carried several `</sub>` fragments
// (SonarQube typescript:S8786). The footer is the last `</sub>` in the
// body, and only when nothing follows it but whitespace.
function stripPostedByFooter(body: string): string {
  let end = body.length;
  while (end > 0 && /\s/.test(body[end - 1]!)) end -= 1;
  const close = body.lastIndexOf("</sub>", end);
  if (close < 0 || close + "</sub>".length !== end) return body;
  // The lazy capture could span intervening `</sub>` fragments — the
  // only requirement is that the LAST one ends the body — so the
  // leftmost footer opener is the one that matched.
  const open = body.indexOf("<sub>Posted by BoopPr");
  if (open < 0 || open >= close) return body;
  let start = open;
  while (start > 0 && body[start - 1] === "\n") start -= 1;
  return body.slice(0, start);
}

// renderPrometheusSnapshot is a plain-text dump of the
// boop_* metric families. Operators copy/paste this into
// or paste alongside a real /metrics scrape; the values
// won't match exactly because the dump is reconstructed
// from the recorded counters.
//
// BOOP-71: Prometheus's text format defines ONE time series
// per metric name + label set; a second occurrence with the
// same labels is rejected or silently overwritten depending
// on the scraper. The canon#5 artifact shipped duplicate
// cost rows (the BOOP-69 telemetry duplication) and broke
// every scraper that read the file. Rows are now aggregated
// by their full label set before rendering — counters and
// gauges SUM (a duplicated cost row means the run genuinely
// saw the lens twice; summing matches the operator's mental
// model and the telemetry.json totals) — and the file itself
// reports the fix firing via boop_artifact_export_deduped_total.
// A clean input renders byte-identical to the pre-BOOP-71
// output (the dedupe counter only appears when a collision
// was actually collapsed).

// A rendered metric row: metric name, the exact label string
// (`{k="v",...}` or "" for no labels), and the numeric value.
// The label string is the aggregation key — the caller renders
// labels in a fixed order, so byte-equal label sets collapse.
type MetricRow = { name: string; labels: string; value: number };

// aggregateMetricRows sums rows that share (name, labels).
// First-occurrence order is preserved so a clean input keeps
// its row order; `collapsed` reports how many duplicate rows
// were folded away.
function aggregateMetricRows(
  rows: MetricRow[],
): { series: MetricRow[]; collapsed: number } {
  const byKey = new Map<string, MetricRow>();
  let collapsed = 0;
  for (const row of rows) {
    const key = `${row.name}${row.labels}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.value += row.value;
      collapsed += 1;
    } else {
      byKey.set(key, { ...row });
    }
  }
  return { series: [...byKey.values()], collapsed };
}

// renderMetricFamily appends one metric family's HELP/TYPE
// header + aggregated rows to `lines` and returns the number
// of duplicate rows it collapsed (0 for a clean input —
// byte-identical rendering).
function renderMetricFamily(
  name: string,
  type: "counter" | "gauge",
  help: string,
  rows: MetricRow[],
  formatValue: (v: number) => string,
  lines: string[],
): number {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} ${type}`);
  const { series, collapsed } = aggregateMetricRows(rows);
  for (const s of series) {
    lines.push(`${name}${s.labels} ${formatValue(s.value)}`);
  }
  return collapsed;
}

export function renderPrometheusSnapshot(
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
    /** True when the row records a failed attempt's spend. */
    failed?: boolean;
  }>,
  // PR #729 F7 / F10: the finding ledger totals are REQUIRED and
  // arrive derived from the arrays writeArtifact writes, never from
  // meta. There is no default: a caller that cannot say what its
  // ledger held must not publish a valid-looking zero row. Direct
  // render callers (tests) pass the exported, frozen
  // ZERO_FINDING_TOTALS to make the empty ledger explicit.
  findingTotals: Readonly<FindingTotals>,
): string {
  const lines: string[] = [];
  let collapsedTotal = 0;
  // Counters and gauges format differently: the cost counter
  // keeps the six-decimal USD formatting (also after a sum —
  // the canon#5 acceptance expects 0.024230, not 0.02423);
  // integer gauges render as plain integers.
  const usd = (v: number): string => v.toFixed(6);
  const plain = (v: number): string => String(v);
  collapsedTotal += renderMetricFamily(
    "boop_artifact_info",
    "gauge",
    "1",
    [{ name: "boop_artifact_info", labels: `{run_id="${meta.reviewId || ""}",pr_sha="${meta.prHeadSha}"}`, value: 1 }],
    plain,
    lines,
  );
  const costRows: MetricRow[] = [];
  if (orchestrator) {
    costRows.push({
      name: "boop_artifact_cost_usd_total",
      labels: `{lens="orchestrator"}`,
      value: orchestrator.costUsd,
    });
  }
  for (const l of perLens) {
    costRows.push({
      name: "boop_artifact_cost_usd_total",
      labels: `{lens="${l.lens}"}`,
      value: l.costUsd,
    });
  }
  collapsedTotal += renderMetricFamily(
    "boop_artifact_cost_usd_total",
    "counter",
    "Total cost (USD) by lens",
    costRows,
    usd,
    lines,
  );
  collapsedTotal += renderMetricFamily(
    "boop_artifact_findings_total",
    "gauge",
    "Findings by lens and severity",
    [
      { name: "boop_artifact_findings_total", labels: `{outcome="posted"}`, value: findingTotals.posted },
      // BOOP-360: verified non-issues as their own outcome, so the
      // posted number stays findings-only on the metric panel too.
      { name: "boop_artifact_findings_total", labels: `{outcome="non_issue"}`, value: findingTotals.nonIssue },
      { name: "boop_artifact_findings_total", labels: `{outcome="rejected"}`, value: findingTotals.rejected },
      { name: "boop_artifact_findings_total", labels: `{outcome="emitted"}`, value: findingTotals.emitted },
    ],
    plain,
    lines,
  );
  collapsedTotal += renderMetricFamily(
    "boop_artifact_inlines_posted",
    "gauge",
    "Total inline comments recorded",
    [{ name: "boop_artifact_inlines_posted", labels: "", value: recorder.inlines.length }],
    plain,
    lines,
  );
  // BOOP-71: report the fix firing. Only emitted when a
  // collision was actually collapsed, so a clean telemetry
  // array renders byte-identical to the pre-BOOP-71 file.
  if (collapsedTotal > 0) {
    lines.push("# HELP boop_artifact_export_deduped_total Duplicate metric rows collapsed during export (BOOP-71)");
    lines.push("# TYPE boop_artifact_export_deduped_total counter");
    lines.push(`boop_artifact_export_deduped_total ${collapsedTotal}`);
  }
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
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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