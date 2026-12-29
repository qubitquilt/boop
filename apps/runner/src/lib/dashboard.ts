// dashboard: best-effort POST helpers that the runner uses to
// report lifecycle + telemetry to the receiver's data-layer
// endpoints. The receiver is in-cluster and reachable via
// BOOP_DASHBOARD_URL (the receiver Service's ClusterIP).
//
// Every call is best-effort: failures are logged but never
// raised. The runner's job is to review the PR; if the dashboard
// can't be reached, the review still completes. The next stage
// transition retries the POST, so a transient blip is
// self-healing.
//
// Auth: the receiver's data-layer POSTs require
// X-BOOP-Runner-Token. The secret is set once via the receiver
// deployment's Secret and propagated to the runner through
// BOOP_DASHBOARD_TOKEN in the Job template. We use constant-time
// compare in the receiver; on the runner side we just send the
// header.

import { setTimeout as sleep } from "node:timers/promises";
import type { Ctx, Deps, FetchLike, Telemetry } from "../types.ts";
import type { RunStatsReport } from "./run-stats.ts";
import type { TwoDimensionVerdict } from "./review_verdict.ts";

const POST_TIMEOUT_MS = 5000;
const POST_RETRIES = 1;
// #1129: bound what a failed POST's response body contributes to the
// log line. Receiver http.Error bodies are short, and a proxy HTML
// error page must not flood the run log.
const MAX_LOGGED_RESPONSE_BODY_CHARS = 2048;
// Read one byte past the cap so an over-long body is detectable
// without pulling the rest of the stream.
const MAX_LOGGED_RESPONSE_BODY_BYTES = MAX_LOGGED_RESPONSE_BODY_CHARS + 1;
// BOOP-299: the same bound for the learnings GET. The document can
// be 2000 lines; it still must not hang the review past its budget,
// and an unbounded read is how a knowledge feature becomes the
// reason a review times out.
export const READ_TIMEOUT_MS = 5000;
// BOOP-299: mirrors the receiver's repoLearningsMaxBytes (1 MiB).
// The two are a contract — a runner-side bound stricter than the
// receiver's rejects documents the receiver would have accepted, and
// a looser one lets the receiver's 413 be the only feedback.
export const REPO_LEARNINGS_MAX_BYTES = 1 << 20;

/**
 * LearningsWriteOutcome is the learnings write's three-way result.
 *
 * A plain boolean cannot carry it. Collapsing "no receiver is
 * configured" into `false` once made the reflection stage log that a
 * stored document had been left unchanged on deployments that have no
 * store at all. Naming the outcomes means a caller cannot re-create
 * that by reading the return as a boolean.
 *
 *   "written"      the receiver accepted the write
 *   "failed"       the document did not land: either the receiver
 *                  refused it, or the runner refused it before
 *                  sending (over the byte cap, or not a string)
 *   "unconfigured" there is no receiver to write to; nothing was sent
 */
export type LearningsWriteOutcome = "written" | "failed" | "unconfigured";

type DashboardDeps = Pick<Deps, "fetchImpl" | "log" | "errlog">;

// runUrl builds the per-endpoint URL for a run. The run id is
// `ctx.jobName` (the BOOP_JOB_NAME the receiver wires in) or
// the derived fallback when the env var is unset. Five callers
// (postStatus, postTelemetry, postStage, startHeartbeat,
// postLensTelemetry) used to inline this template; the helper
// centralises the URL pattern so a future endpoint is one line
// and the encodeURIComponent + fallback can't drift (O1 on
// PR #198).
//
// A read that inlines `ctx.jobName || ""` addresses
// `/api/runs//...` when BOOP_JOB_NAME is unset — a different row than
// every write in the same run, which is why the read helpers route
// through it too (via fetchRunJson). Not exported: nothing outside
// this module needs it.
export function runUrl(ctx: Ctx, suffix: string): string {
  const name = ctx.jobName || jobNameFromCtx(ctx);
  return `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(name)}/${suffix}`;
}

export async function postStatus(
  stage: string,
  ctx: Ctx,
  deps: DashboardDeps,
  reason?: string,
  latestHeadSha?: string,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  const url = runUrl(ctx, "status");
  const payload: { stage: string; error?: string; latest_head_sha?: string } = { stage };
  if (reason) payload.error = reason;
  // BOOP-303: a terminal POST names the PR's head at the end of the
  // run when it moved after checkout. The receiver turns it into one
  // coalesced follow-up. Omitted on every non-terminal stage and when
  // the head did not move, so the common payload is unchanged.
  if (latestHeadSha && latestHeadSha !== ctx.prHeadSha) {
    payload.latest_head_sha = latestHeadSha;
  }
  const body = JSON.stringify(payload);
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

/**
 * BOOP-534 (#1044): persist the two-dimension PR review verdict
 * (ticket-completion, code-correctness) keyed by (run_id, attempt).
 * Best-effort like every other dashboard POST: never aborts the review.
 */
export async function postRunVerdict(
  verdict: TwoDimensionVerdict,
  attempt: number,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return false;
  const url = runUrl(ctx, "verdict");
  const body = JSON.stringify({
    attempt: attempt >= 1 ? attempt : 1,
    outcome: verdict.outcome,
    ticket_completion: {
      met: verdict.ticketCompletion.met,
      score: verdict.ticketCompletion.score,
      threshold: verdict.ticketCompletion.threshold,
      source: verdict.ticketCompletion.source,
      reason: verdict.ticketCompletion.reason,
    },
    code_correctness: {
      met: verdict.codeCorrectness.met,
      score: verdict.codeCorrectness.score,
      threshold: verdict.codeCorrectness.threshold,
      source: verdict.codeCorrectness.source,
      reason: verdict.codeCorrectness.reason,
    },
    missing: verdict.missing,
    linked_issue_ref: verdict.linkedIssueRef,
    linked_issue_digest: verdict.linkedIssueDigest,
  });
  return postWithRetry(url, body, ctx.dashboardToken, deps, "verdict");
}

/**
 * BOOP-571 (#1081): persist the machine-readable triage verdict for a run
 * and transition the linked ticket's state (`triaged` or `not_run`).
 */
export async function postTriageVerdict(
  verdict: import("./triage.ts").TriageVerdict,
  ticketId: string,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!ticketId) return false;
  const url = runUrl(ctx, "triage-verdict");
  const body = JSON.stringify({
    ticket_id: ticketId,
    outcome: verdict.outcome,
    reproducible: verdict.reproducible,
    is_bug: verdict.is_bug,
    is_actionable: verdict.is_actionable,
    reason: verdict.reason,
    evidence: verdict.evidence,
    ...(verdict.next_profile ? { next_profile: verdict.next_profile } : {}),
  });
  return postWithRetry(url, body, ctx.dashboardToken, deps, "triage-verdict", {
    requiresCommittedWrite: true,
  });
}

/**
 * BOOP-572 (#1082): persist the durable development plan for a planning (or
 * coding-foreman) run to POST /api/runs/{id}/plan.
 */
export async function postDevelopmentPlan(
  plan: import("./planning.ts").DevelopmentPlanPayload,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!plan.goal_id) return false;
  const url = runUrl(ctx, "plan");
  const body = JSON.stringify(plan);
  return postWithRetry(url, body, ctx.dashboardToken, deps, "plan", {
    requiresCommittedWrite: true,
  });
}

// BOOP-573 (#1083): record one coding run's outcome against its plan
// (accumulated coding cost, plus the opened pull request when there is
// one) at POST /api/runs/{id}/coding-result.
export async function postCodingResult(
  result: import("./coding.ts").CodingResultPayload,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!result.plan_id || !result.plan_item_id) return false;
  const url = runUrl(ctx, "coding-result");
  const body = JSON.stringify(result);
  return postWithRetry(url, body, ctx.dashboardToken, deps, "coding-result", {
    requiresCommittedWrite: true,
  });
}

// BOOP-575 (#1085): record one knowledge entry a learning run
// learned under a confirmed theme at POST /api/runs/{id}/knowledge.
export async function postKnowledgeEntry(
  entry: import("./learning.ts").KnowledgeEntryPayload,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!entry.theme_id || !entry.body) return false;
  const url = runUrl(ctx, "knowledge");
  const body = JSON.stringify(entry);
  return postWithRetry(url, body, ctx.dashboardToken, deps, "knowledge", {
    requiresCommittedWrite: true,
  });
}
// BOOP-574 (#1084): record one foreman merge attempt (the BOOP-556
// receiver record) at POST /api/runs/{id}/merge-record.
export async function postMergeRecord(
  result: import("./foreman.ts").MergeRecordPayload,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!result.plan_id || !result.plan_item_id) return false;
  const url = runUrl(ctx, "merge-record");
  const body = JSON.stringify(result);
  return postWithRetry(url, body, ctx.dashboardToken, deps, "merge-record", {
    requiresCommittedWrite: true,
  });
}

// BOOP-574 (#1084): report one foreman stage slice's outcome at
// POST /api/runs/{id}/foreman-slice-result so the durable foreman
// workflow advances.
export async function postForemanSliceResult(
  result: import("./foreman.ts").ForemanSliceResultPayload,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return false;
  if (!result.plan_id || !result.slice || !result.outcome) return false;
  const url = runUrl(ctx, "foreman-slice-result");
  const body = JSON.stringify(result);
  return postWithRetry(url, body, ctx.dashboardToken, deps, "foreman-slice-result", {
    requiresCommittedWrite: true,
  });
}

/**
 * BOOP-574 (#1084): read back the plan this run persisted, returning
 * its durable id ("" when unavailable). The planning runner carries
 * the id into its downstream foreman dispatch payload so the foreman
 * workflow keys on the plan directly.
 */
export async function fetchPostedPlanID(
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<string> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) return "";
  const url = runUrl(ctx, "plan");
  try {
    const res = await deps.fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-BOOP-Runner-Token": ctx.dashboardToken,
      },
    });
    if (res.status !== 200) return "";
    const parsed = JSON.parse(await res.text()) as {
      id?: unknown;
      plan?: { id?: unknown };
    };
    if (typeof parsed.id === "string" && parsed.id) return parsed.id;
    if (typeof parsed.plan?.id === "string" && parsed.plan.id) return parsed.plan.id;
    return "";
  } catch {
    return "";
  }
}

export async function postTelemetry(
  telemetry: Telemetry | null,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!telemetry) return;
  const url = runUrl(ctx, "telemetry");
  const body = JSON.stringify({
    model: telemetry.model,
    provider: telemetry.provider,
    input_tokens: telemetry.inputTokens,
    output_tokens: telemetry.outputTokens,
    total_tokens: telemetry.totalTokens,
    reasoning_tokens: telemetry.reasoningTokens,
    cache_read_tokens: telemetry.cacheReadTokens,
    cache_write_tokens: telemetry.cacheWriteTokens,
    cost_usd: telemetry.costUsd,
    cost_prompt_usd: telemetry.costPromptUsd,
    cost_completion_usd: telemetry.costCompletionUsd,
    cost_upstream_usd: telemetry.costUpstreamUsd,
    is_byok: telemetry.isByok === true,
    server_tool_calls_executed: telemetry.serverToolCallsExecuted,
    server_tool_calls_requested: telemetry.serverToolCallsRequested,
    request_id: telemetry.requestId,
    duration_ms: telemetry.durationMs,
    step_count: telemetry.stepCount,
    error: telemetry.error,
    error_status_code: telemetry.errorStatusCode,
    error_content_type: telemetry.errorContentType,
    error_body: telemetry.errorBody,
  });
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

/**
 * The stage outcome vocabulary. It is the same list the receiver's
 * CHECK constraint enforces, so a typo is a TypeScript error rather
 * than a 500 the runner retries.
 */
export type StageStatus = "unknown" | "running" | "passed" | "failed" | "retrying";

export function postStage(
  stageName: string,
  ctx: Ctx,
  deps: DashboardDeps,
  opts: {
    ended?: boolean;
    meta?: Record<string, unknown>;
    // BOOP-372: the stage's scope (empty for a macro stage, the
    // macro stage's id for a sub-stage) and its outcome.
    scope?: string;
    status?: StageStatus;
    attempts?: number;
  } = {},
): Promise<void> | undefined {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  const url = runUrl(ctx, "stages");
  const body = JSON.stringify({
    stage: stageName,
    ended: !!opts.ended,
    meta: opts.meta || undefined,
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.status ? { status: opts.status } : {}),
    ...(typeof opts.attempts === "number" ? { attempts: opts.attempts } : {}),
  });
  // postWithRetry reports whether the write landed (BOOP-299), but
  // the stage rows are fire-and-forget; keep the void contract.
  return postWithRetry(url, body, ctx.dashboardToken, deps).then(() => {});
}

export function startHeartbeat(
  ctx: Ctx,
  deps: DashboardDeps,
): () => void {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) {
    return () => {};
  }
  const url = runUrl(ctx, "heartbeat");
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    if (!ctx.dashboardToken) return;
    postWithRetry(url, "", ctx.dashboardToken, deps).catch(() => {});
  };
  const t = setInterval(tick, 30_000);
  if (typeof t.unref === "function") t.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(t);
  };
}

export async function postLensTelemetry(
  lenses: import("../types.ts").LensTelemetry[],
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!Array.isArray(lenses) || lenses.length === 0) return;
  const url = runUrl(ctx, "lens_telemetry");
  const body = JSON.stringify({
    lenses: lenses.map((l) => ({
      lens: l.lens,
      // BOOP-372: the stage the row belongs to.
      ...(l.stage ? { stage: l.stage } : {}),
      model: l.model,
      provider: l.provider,
      input_tokens: l.inputTokens || 0,
      output_tokens: l.outputTokens || 0,
      reasoning_tokens: l.reasoningTokens || 0,
      cache_read_tokens: l.cacheReadTokens || 0,
      cache_write_tokens: l.cacheWriteTokens || 0,
      cost_usd: l.costUsd || 0,
      step_count: l.stepCount || 0,
    })),
  });
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

// postFindings ships the per-finding batch at end-of-run.
// Each finding carries posted=true (published) or
// posted=false + rejected_reason (kill-filter rejected).
// The dashboard reads both groups to compute the
// emitted/kept ratio per lens.
export async function postFindings(
  findings: import("../types.ts").Finding[],
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!Array.isArray(findings) || findings.length === 0) return;
  const url = runUrl(ctx, "findings");
  const body = JSON.stringify({
    findings: findings.map((f) => ({
      id: f.id,
      lens: f.expert || "",
      severity: f.severity || "info",
      kind: f.kind,
      path: f.path,
      line: f.line,
      headline: f.title || "",
      rationale: f.body || "",
      posted: !f.rejected_reason,
      rejected_reason: f.rejected_reason,
      // BOOP-437: the GitHub review-comment id the inline landed as.
      // Undefined is omitted rather than sent as null — an absent field
      // reads as "no thread was posted for this finding", which is what
      // the receiver's thread map must skip on.
      posted_comment_id: f.postedCommentId,
      // BOOP-96: the machine-readable death stage. The receiver also
      // derives it from the reason prefix, so this is belt-and-braces —
      // sending it means the column is right even if a reason string ever
      // gains a new prefix.
      reject_stage: f.reject_stage,
      // BOOP-97: the validator's rationale and its verdict. Without these,
      // "the validator confirmed this" and "the validator was unavailable,
      // so everything was confirmed" are the same row in production.
      // Undefined is omitted rather than sent as null — an absent field
      // reads as "the runner did not say", which is what it means.
      validator_reason: f.validatorReason,
      validator_verdict: f.validatorVerdict,
      // BOOP-301: the verbatim anchored snippet, when the narrator
      // inlined this finding. The receiver keys pr_findings on
      // (lens, path, normalized snippet) when it is present, so a
      // finding that moved down the file still matches its row.
      snippet: f.snippet,
      // BOOP-317: the adversary pass's action and reason. Without
      // these, a downgrade exists only as prose in `rationale` and a
      // retrospective cannot filter on the second opinion.
      adversary_verdict: f.adversaryVerdict,
      adversary_reason: f.adversaryReason,
    })),
  });
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

// postPriorFindings (BOOP-96) ships the classifier's verdict so a
// retrospective can answer "did the author act on what Boop flagged?".
//
// Until this existed the classification reached prior-findings.json in the
// local bundle ONLY, so the signal was invisible in production — it
// reached the narrator's comment and the checklist row, and then died.
//
// Fire-and-forget by construction (postWithRetry swallows its own errors and
// this never throws): a missing endpoint or an unreachable receiver must
// degrade to a log line, never fail a review that already happened.
//
// The endpoint is the UNDERSCORED prior_findings. The hyphenated
// prior-findings is the read that seeds this classification.
export async function postPriorFindings(
  findings: import("./prior_findings.ts").PriorFinding[],
  summary: import("./prior_findings.ts").PriorFindingsSummary | null,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!Array.isArray(findings) || findings.length === 0) return;
  const url = runUrl(ctx, "prior_findings");
  const body = JSON.stringify({
    findings: findings.map((f) => ({
      finding_id: f.id,
      status: f.status,
      rationale: f.rationale,
      // BOOP-123: the pr_findings fingerprint, when the row came
      // from the open set. The receiver applies the state
      // transition in the same transaction as the row, gated on
      // the row being new — a retried POST re-transitions
      // nothing.
      ...(f.fingerprint ? { fingerprint: f.fingerprint } : {}),
    })),
    ...(summary
      ? {
          summary: {
            total: summary.total,
            fixed: summary.fixed,
            still_open: summary.stillOpen,
            not_verifiable: summary.notVerifiable,
          },
        }
      : {}),
  });
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

/**
 * BOOP-299: the runner's single receiver-GET client.
 *
 * Four call sites used to hand-roll this — `fetchPriorFindings`,
 * `fetchPriorSummary`, and `fetchRepoLearnings` each inlined the URL
 * and their own header set, and they had already drifted: only one
 * went through `runUrl` (so the others addressed
 * `/api/runs//…` when BOOP_JOB_NAME was unset) and none of them
 * bounded the call. The drift is the reason this exists; a copy is
 * not.
 *
 * Every result is a null/fallback rather than a throw — prior
 * context and repository knowledge are both optimizations, never
 * gates, and a read that can fail a review is a bug in its caller.
 */
export async function fetchRunJson<T>(
  ctx: Ctx,
  suffix: string,
  fallback: T,
  deps: DashboardDeps,
  label: string = suffix,
  queryParams?: Record<string, string>,
): Promise<T> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return fallback;
  let url = runUrl(ctx, suffix);
  if (queryParams && Object.keys(queryParams).length > 0) {
    const params = new URLSearchParams(queryParams);
    url += `?${params.toString()}`;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
    let res: { status: number; text: () => Promise<string> };
    try {
      res = await (deps.fetchImpl as FetchLike)(url, {
        method: "GET",
        headers: {
          "X-BOOP-Runner-Token": ctx.dashboardToken,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    // 404 is the normal state of "not there yet" for every one of
    // these endpoints, so it is the quiet path rather than a log.
    if (res.status === 404) return fallback;
    if (res.status < 200 || res.status >= 300) {
      deps.errlog?.(label, "fetch rejected", { url, status: res.status });
      return fallback;
    }
    const text = await res.text();
    if (!text) return fallback;
    // A body of literal `null` (or any non-object) parses
    // successfully and would hand the caller a value whose property
    // access throws — breaking the never-throws contract every
    // reader here documents. Fall back instead.
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return fallback;
    return parsed as T;
  } catch (err) {
    deps.errlog?.(label, "fetch error", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return fallback;
  }
}
// postRepoLearnings (BOOP-299) writes the repository's learnings
// document back after the reflection turn edited it.
//
// Unlike every other POST here, this one carries a concurrency
// token. `baseRevision` is the revision the run read at the top of
// the review; the receiver rejects a write derived from a body that
// is no longer current with a 409, which postWithRetry logs and
// drops. That is the right outcome rather than a retry: the stored
// document is the one a sibling run curated from a newer read, and
// this run's version was derived from a body that no longer
// exists.
//
// The "nothing changed" case never reaches here — the reflection
// sub-stage compares the bytes first — so a 204 means the document
// really did move.
//
// An EMPTY body is a legitimate write and must go through. A
// reflection turn that prunes every section leaves an empty
// document, and refusing to send it means the stale content survives
// forever while every future run keeps paying to render its TOC.
export async function postRepoLearnings(
  body: string,
  baseRevision: number,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<LearningsWriteOutcome> {
  // An unconfigured dashboard is a NO-OP, not a failed write — the
  // same contract every other POST helper here has. Returning "failed"
  // made the reflection stage log that "the stored document is
  // unchanged" on a deployment with no receiver at all, naming a
  // document that does not exist.
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return "unconfigured";
  if (typeof body !== "string") return "failed";
  const url = runUrl(ctx, "learnings");
  const payload = JSON.stringify({ body, base_revision: baseRevision });
  // Bytes, not lines. LEARNINGS_MAX_LINES bounds how much the TOC
  // can advertise, not how large the payload is, and the receiver
  // caps the body at 1 MiB — so a document of long lines would be
  // rejected there while this side reported success. Checked here so
  // the caller learns about it, and so the failure is named rather
  // than arriving as a 413.
  // Buffer.byteLength, not .length: a string's length counts UTF-16
  // code units, and a document full of multibyte characters can be
  // under the cap in units while over it on the wire. The receiver's
  // 413 would back that up today, but the constant and the log field
  // below both promise bytes.
  const payloadBytes = Buffer.byteLength(payload);
  if (payloadBytes > REPO_LEARNINGS_MAX_BYTES) {
    // `deps.errlog || deps.log`, matching the sibling branches in
    // postWithRetry: the bag is typed with errlog required, but a
    // partial bag must degrade to a log line rather than throw on the
    // very path that reports a failure.
    (deps.errlog || deps.log)("learnings", "document exceeds the receiver's byte cap; not sending", {
      bytes: payloadBytes,
      cap: REPO_LEARNINGS_MAX_BYTES,
    });
    return "failed";
  }
  const landed = await postWithRetry(url, payload, ctx.dashboardToken, deps, "learnings");
  return landed ? "written" : "failed";
}

// fetchPriorSummary (BOOP-124) reads the PR's latest structured
// summary back from the receiver — the narrate stage's prior
// context, and the production replacement for the local
// prMetaDir narrative loop. Null when the PR has no summary yet
// (first review) or the receiver is unreachable: prior context
// is an optimization, never a gate.
export async function fetchPriorSummary(
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<import("./summary_artifact.ts").SummaryArtifact | null> {
  const parsed = await fetchRunJson<{
    summary?: import("./summary_artifact.ts").SummaryArtifact | null;
  }>(ctx, "prior_summary", {}, deps, "prior-summary");
  return parsed.summary ?? null;
}

// postRunStats (BOOP-135) ships the end-of-run
// analysis-conditions report (repo size, diff shape, structural
// index shape) to POST /api/runs/{id}/stats. The run row
// pre-exists the Job, so there is no 202 retry contract here —
// a failure is a lost measurement for one run, not a stuck
// state. Best-effort like every dashboard POST.
export async function postRunStats(
  report: RunStatsReport | null | undefined,
  ctx: Ctx,
  deps: DashboardDeps,
): Promise<void> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!report) return;
  const url = runUrl(ctx, "stats");
  const body = JSON.stringify(report);
  await postWithRetry(url, body, ctx.dashboardToken, deps);
}

function jobNameFromCtx(ctx: Ctx): string {
  return ctx.jobName || `${ctx.prOwner}-${ctx.prRepo}-${ctx.prNumber}-${(ctx.prHeadSha || "").slice(0, 7)}`;
}

/**
 * postRunJson is the run-scoped write counterpart to fetchRunJson.
 *
 * It owns the two things every runner -> receiver write needs and
 * that a call site must not get wrong: the URL (built from the run
 * id via runUrl, so an unset BOOP_JOB_NAME cannot address
 * `/api/runs//...`) and the job token.
 *
 * The response body comes back as a parsed object so a caller that
 * needs the created row's id (the mined-rules POST answers 201 with
 * the rule) can read it.
 *
 * The return value has exactly two shapes, and the difference
 * between them is the whole point:
 *
 *   null  the write did NOT land. No credentials, a non-2xx, or
 *         an exhausted retry. The caller must not report otherwise.
 *   {}    the write DID land, and there is no answer to read. An
 *         empty body, a body that is not JSON, a 2xx that is not
 *         an object, or a 2xx whose id the caller did not need.
 *
 * A caller that reads an id off the result must treat a missing
 * id as "the write landed, the id is unknown" — not as a failed
 * write. Conflating the two makes a create endpoint's row look
 * lost when it was written.
 *
 * It is its own retry loop rather than a wrapper over
 * postWithRetry because postWithRetry reports success WITHOUT
 * reading the body. Wrapping it would mean a second request to
 * fetch what the first response already carried — and for a POST
 * that second request would be a different method against a
 * write-shaped URL.
 *
 * READING THE 2xx BODY IS OUTSIDE THE RETRY LOOP. A 2xx means the
 * write LANDED; a body that then turns out to be unparseable must
 * not be retried, because the mined-rules POST is a create and a
 * retry would write a second rule. An unusable body resolves to an
 * empty object — "the write landed, there is no answer to read".
 */
export async function postRunJson(
  ctx: Ctx,
  suffix: string,
  body: unknown,
  deps: DashboardDeps,
  label: string = suffix,
): Promise<Record<string, unknown> | null> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
  const url = runUrl(ctx, suffix);
  const payload = JSON.stringify(body);
  let lastStatus = 0;
  let lastResponseBody = "";
  for (let attempt = 0; attempt <= POST_RETRIES; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), POST_TIMEOUT_MS);
      let res: { status: number; text: () => Promise<string>; body?: ReadableStream<Uint8Array> | null };
      try {
        res = await (deps.fetchImpl as FetchLike)(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-BOOP-Runner-Token": ctx.dashboardToken,
          },
          body: payload,
          signal: ac.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      lastStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        // A 2xx with no body is still a landed write. The mined
        // rules POST answers 201 with the rule; the provenance POST
        // answers 200 with the record. Either way, "no body" means
        // "nothing to read", not "nothing written" — so the caller
        // gets an empty object rather than null.
        //
        // READING THE BODY IS OUTSIDE THE RETRY LOOP ON PURPOSE.
        // A 2xx means the write LANDED. If the body then turns out
        // to be unparseable, the write still landed and must not be
        // retried: the mined-rules POST is a create, so a retry
        // would write a second rule. A body that cannot be read is
        // "the write landed, there is no answer to read", so the
        // helper returns an empty object and the caller learns the
        // row exists without learning its id.
        return readPostedBody(res, deps, label, url);
      }
      // #1129: the receiver's rejection reason rides the response
      // body. Discarding it left the runner logging only
      // `{url, status}` — e.g. `400` on an empty-model telemetry
      // POST — with no way to name the cause from the run log.
      const responseBody = await readResponseSnippet(res);
      lastResponseBody = responseBody;
      if (res.status === 401) {
        (deps.errlog || deps.log)(label, "auth rejected: check BOOP_DASHBOARD_TOKEN matches the receiver's secret", {
          url,
          status: 401,
          response_body: responseBody,
        });
        return null;
      }
      if (res.status === 413) {
        (deps.errlog || deps.log)(label, "post rejected: payload exceeds the receiver's cap", {
          url,
          bytes: Buffer.byteLength(payload),
          response_body: responseBody,
        });
        return null;
      }
      if (res.status < 500 && res.status !== 202) {
        deps.log(label, "post rejected", { url, status: res.status, response_body: responseBody });
        return null;
      }
      deps.log(label, "post failed", { url, status: res.status, attempt, response_body: responseBody });
    } catch (err) {
      deps.log(label, "post error", { url, err: String(err instanceof Error ? err.message : err), attempt });
    }
    if (attempt < POST_RETRIES) {
      await sleep(200 * (attempt + 1));
    }
  }
  (deps.errlog || deps.log)(label, "post exhausted retries", { url, status: lastStatus, response_body: lastResponseBody });
  return null;
}

/**
 * readResponseSnippet reads a bounded excerpt of a non-2xx response
 * body for a failed-post log line (#1129). The fetch's abort timer
 * was cleared once its headers arrived, so this starts a fresh timer
 * on POST_TIMEOUT_MS and pulls at most MAX_LOGGED_RESPONSE_BODY_BYTES
 * from the stream before cancelling it — a stalled or huge error
 * body cannot hold the end-of-run POST past the same budget.
 * Never throws: an unreadable body degrades to a short marker rather
 * than losing the status and URL that identify the failure.
 */
async function readResponseSnippet(res: {
  text?: () => Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
}): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), POST_TIMEOUT_MS);
  // Capture the method in the outer scope: property narrowing on
  // `res.text` is reset inside an async closure (TS2722).
  const readText = typeof res.text === "function" ? res.text : undefined;
  try {
    const text =
      res.body && typeof res.body.getReader === "function"
        ? await readBoundedBody(res.body, ac.signal)
        : readText
          ? await (async () => {
              // When text() is the only available read method (body is
              // absent), race it against the abort signal so the timeout
              // can cancel it rather than letting a stalled text() call
              // hold the end-of-run POST past POST_TIMEOUT_MS.
              // readBoundedBody handles the body-present case above.
              return await Promise.race([
                readText(),
                new Promise<never>((_, reject) =>
                  ac.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
                ),
              ]);
            })()
          : "";
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return "";
    return trimmed.length > MAX_LOGGED_RESPONSE_BODY_CHARS
      ? trimmed.slice(0, MAX_LOGGED_RESPONSE_BODY_CHARS) + "…"
      : trimmed;
  } catch (err) {
    return `<unreadable: ${String(err instanceof Error ? err.message : err)}>`;
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedBody(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = body.getReader();
  let timedOut = false;
  const onAbort = () => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < MAX_LOGGED_RESPONSE_BODY_BYTES && !signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value ?? new Uint8Array(0);
      const take = Math.min(chunk.byteLength, MAX_LOGGED_RESPONSE_BODY_BYTES - bytes);
      chunks.push(chunk.subarray(0, take));
      bytes += take;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
  }
  if (timedOut && bytes === 0) throw new Error("response body timed out");
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * readPostedBody reads the JSON answer of a landed POST.
 *
 * It NEVER throws and NEVER signals a retry. The caller has
 * already established that the write landed (a 2xx); a body that
 * cannot be read is "the write landed, there is no answer to
 * read", not "the write failed". The two are different, and
 * conflating them makes a create endpoint write a second row.
 *
 * An empty object is the answer for every unusable body: no body,
 * a body that is not JSON, a body that is JSON but not an object,
 * and a body that is a JSON array. The caller gets "the write
 * landed" either way.
 */
async function readPostedBody(
  res: { status: number; text: () => Promise<string> },
  deps: DashboardDeps,
  label: string,
  url: string,
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    (deps.errlog || deps.log)(label, "response body unreadable; the write landed", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return {};
  }
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    (deps.errlog || deps.log)(label, "response body is not JSON; the write landed", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

export type PostRetryOptions = {
  /**
   * The write has to be IN for the caller to be told it landed. The
   * receiver answers 202 when the run row is not persisted yet; most
   * callers accept that and let the next stage carry the same state,
   * and a caller that cannot sets this.
   */
  requiresCommittedWrite?: boolean;
};

export async function postWithRetry(
  url: string,
  body: string,
  token: string,
  deps: DashboardDeps,
  label: string = "dashboard",
  opts: PostRetryOptions = {},
): Promise<boolean> {
  let lastStatus = 0;
  let lastResponseBody = "";
  for (let attempt = 0; attempt <= POST_RETRIES; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), POST_TIMEOUT_MS);
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-BOOP-Runner-Token": token,
        },
        body,
        signal: ac.signal,
      });
      clearTimeout(timer);
      // A 202 is the receiver saying "the run row is not persisted
      // yet; try again on the next stage". Most callers accept it:
      // the next stage's post carries the same state. A caller that
      // needs the write to be IN says so, and the 202 is then
      // retried and, if it stays, reported as a failure.
      const committed =
        res.status >= 200 &&
        res.status < 300 &&
        !(res.status === 202 && opts.requiresCommittedWrite);
      if (committed) return true;
      lastStatus = res.status;
      // #1129: include the receiver's reason in every failure log
      // field, so a 400/500 is diagnosable from the runner log
      // alone. The snippet is bounded and never throws.
      const responseBody = await readResponseSnippet(res);
      lastResponseBody = responseBody;
      if (res.status === 401) {
        const emit = deps.errlog || deps.log;
        emit(label, "auth rejected: check BOOP_DASHBOARD_TOKEN matches the receiver's secret", {
          url,
          status: 401,
          response_body: responseBody,
        });
        return false;
      }
      // 413 is not retryable and deserves its own line: the payload
      // is over the receiver's cap, so every retry fails identically
      // while the caller reports success.
      if (res.status === 413) {
        (deps.errlog || deps.log)(
          label,
          "post rejected: payload exceeds the receiver's cap",
          { url, bytes: Buffer.byteLength(body), response_body: responseBody },
        );
        return false;
      }
      if (res.status < 500 && res.status !== 202) {
        deps.log(label, "post rejected", { url, status: res.status, response_body: responseBody });
        return false;
      }
      deps.log(label, "post failed", { url, status: res.status, attempt, response_body: responseBody });
    } catch (err) {
      deps.log(label, "post error", { url, err: String(err instanceof Error ? err.message : err), attempt });
    }
    if (attempt < POST_RETRIES) {
      await sleep(200 * (attempt + 1));
    }
  }
  // Out of retries: report it. A caller that logs its own success
  // unconditionally turns every one of these into a silent no-op.
  // `errlog` is optional on the deps bag (tests pass only log +
  // fetchImpl), so fall back the same way the 401 branch does.
  (deps.errlog || deps.log)(label, "post exhausted retries", { url, status: lastStatus, response_body: lastResponseBody });
  return false;
}
