// GitHub comments: status thread + summary + inline
// (RF-020 split).
//
// The "visible surface" of the runner. Every function
// here produces something the PR author sees: the
// 🐾 "Boop's on the case!" status comment, the final
// summary, and the line-specific review comments. The
// dedup markers (<!-- boop-state: -->, <!-- boop-review-id:
// -->, <!-- boop-head-sha: -->, <!-- boop-inline: -->)
// live in `./markers.ts`; the auth/lifecycle surface
// (token mint, Octokit factory, cleanup) lives in
// `./auth.ts`. The audit groups this file under
// "status/comments are the visible-surface concern."
//
// postStatus + ensureStatusComment
// are the status-comment lifecycle. postReview +
// postInlineComments are the review body. renderInitial
// StatusBody is the body template used by the first
// postStatus call (so the orchestrator can pre-render
// the comment text without doing the GitHub POST).
// findExistingSummaryCommentID is the dedup entry
// point; it lives here because the comment it finds is
// the summary (the visible surface), even though the
// marker parsing is in markers.ts.

import { shortSha } from "../security.ts";
import { reviewHeader } from "../../review-header.ts";
import { statusCommentKey, withCommentWrite } from "./comment_queue.ts";
import { confidenceBadge, inlineTierBadge, verdictBadge, type ReviewVerdict } from "../badges.ts";
import { stripEmojiFromProse } from "../summary_format.ts";
import { lintSummary, mergeLintReports, type SummaryLintReport } from "../summary_lint.ts";
import { ALSO_FLAGGED_HEADING, COVERAGE_HEADING, parseNarratorTag } from "../summary_reconcile.ts";
import {
  applyChecklistToBody,
  failureSweep,
  initialChecklistRows,
  mergeChecklist,
  parseChecklist,
  renderChecklist,
  type ChecklistUpdates,
} from "../checklist.ts";
import {
  appendInlineKeyMarker,
  findExistingSummaryCommentID,
  inlineKeyForComment,
  listAllIssueComments,
  listExistingInlineComments,
  renderDegradedMarker,
  renderHeadShaMarker,
  renderReviewIdMarker,
} from "./markers.ts";
import type { Ctx, Deps, Finding, LogFn, OctokitLike, Review } from "../../types.ts";

// ReviewArtifacts: the evidence pointers the summary comment
// surfaces above the git-hash footer (2026-09-16 retro, action
// item 2). The retro found that a 231-file artifact bundle
// (per-lens stream digests, findings ledger with rejections,
// coverage, timing) existed per run while the posted comment
// referenced none of it — its only run pointer was the footer
// short SHA. All fields optional; the block renders whatever is
// actually known and is omitted entirely when nothing is.
//
//   reviewId      — the run's id (BOOP_REVIEW_ID locally, the Job
//                   name in K8s); keys the streams dir and the
//                   review-id comment marker.
//   bundleDir     — the on-disk artifact bundle (local reviews
//                   only: $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<sha>/output).
//                   Pod-local in K8s mode → left null there.
//   streamsDir    — <bundleDir>/streams/<reviewId>; each stage's
//                   digest lives at <stage>/<stage>.summary.md.
//   lenses        — the expert panel that ran (state.lensTelemetry).
//   dashboardUrl  — the receiver dashboard, when the run has one.
export type ReviewArtifacts = {
  reviewId?: string | null;
  bundleDir?: string | null;
  streamsDir?: string | null;
  lenses?: string[];
  // dashboardUrl is accepted but deliberately never rendered: it is
  // the in-cluster Service DNS and must not surface in a comment
  // (2026-10-07: leaked in PR #335's review). The run link now lives
  // in the summary footer, not this block.
  dashboardUrl?: string | null;
};

// renderArtifactsBlock builds the `### Artifacts` markdown block
// that postReview inserts directly above the footer (so the git
// hash stays the last line of prose). Returns "" when there is
// nothing to surface — the block must never render as an empty
// heading. Paths render as inline code; no path:line pairs appear
// here, so the placement check (dropUnreferencedPathLineRefs)
// never has a reason to strip the block.
export function renderArtifactsBlock(
  a?: ReviewArtifacts | null,
): string {
  if (!a) return "";
  const lines: string[] = [];
  const bundle = (a.bundleDir || "").trim();
  const streams = (a.streamsDir || "").trim();
  const reviewId = (a.reviewId || "").trim();
  const lenses = (a.lenses || []).filter(Boolean);
  if (!bundle && !streams && !reviewId && lenses.length === 0) {
    return "";
  }
  lines.push("### Artifacts", "");
  const runBits: string[] = [];
  if (reviewId) runBits.push(`run \`${reviewId}\``);
  if (lenses.length > 0) {
    runBits.push(`lenses: ${lenses.map((l) => `\`${l}\``).join(", ")}`);
  }
  if (runBits.length > 0) lines.push(`- ${runBits.join(" · ")}`);
  if (bundle) {
    lines.push(
      `- Bundle: \`${bundle}\` — findings.json (posted + rejected, with reasons), coverage.json, timing.json, telemetry.json`,
    );
  }
  if (streams) {
    lines.push(
      `- Streams: \`${streams}/<stage>/<stage>.summary.md\` — per-lens digests of every model call`,
    );
  }
  return lines.join("\n");
}

// linkedLabel renders a Markdown link when the URL is https, and the
// plain label otherwise. The receiver leaves BOOP_PR_URL / BOOP_RUN_URL
// empty when PUBLIC_API_URL is unset, so the footer degrades to
// unlinked labels rather than broken links.
function linkedLabel(label: string, url?: string | null): string {
  const trimmed = (url || "").trim();
  return /^https:\/\//.test(trimmed) ? `[${label}](${trimmed})` : label;
}

// renderSummaryFooter builds the comment's closing line. The run link
// always renders (including review #1) so every review keeps a run
// pointer after the artifacts block lost its Run line; the PR link
// points at the tenant PR view.
export type SummaryFooterCtx = {
  prHeadSha: string;
  prUrl?: string | null;
  runUrl?: string | null;
};

export function renderSummaryFooter(ctx: SummaryFooterCtx, reviewNumber: number): string {
  const pr = linkedLabel(`PR \`${shortSha(ctx.prHeadSha)}\``, ctx.prUrl);
  const review = linkedLabel(`review #${reviewNumber}`, ctx.runUrl);
  return `<sub>Posted by [BoopPr](https://booppr.com) · ${pr} · ${review} · good boy powered</sub>`;
}

export async function postStatus(
  stage: string,
  detail: string | undefined,
  ctx: Ctx,
  deps: { octokit: OctokitLike | null; log: Deps["log"]; errlog: Deps["errlog"] },
): Promise<void> {
  const { octokit, log, errlog } = deps;
  if (ctx.localReview) {
    log("status", "skip (local review)", { stage });
    return;
  }
  if (!octokit || !ctx.statusCommentId) {
    log("status", "skip (no client or comment id)", { stage });
    return;
  }
  // The checklist is the status surface. Stage events are not
  // appended as a timeline; only the failure path needs a body
  // write here.
  if (stage !== "failed") {
    log("status", "no visible status change", { stage });
    return;
  }
  try {
    await withCommentWrite(statusCommentKey(ctx.statusCommentId), async () => {
      const { data: current } = await octokit.rest.issues.getComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
      });
      let body = current.body || "";
      const rows = parseChecklist(body);
      if (rows) {
        body = applyChecklistToBody(
          body,
          mergeChecklist(rows, failureSweep(rows)),
        );
      }
      // One failure block per comment: a later report REPLACES the
      // earlier one so the comment always shows the latest failure
      // (a resumed pod's abort reason must be visible, not buried
      // under pod 1's error).
      const failureMarker = "<!-- boop-failure -->";
      const reason = (detail || "the run failed").trim();
      const firstLine = reason.split("\n")[0] || "the run failed";
      const block = [
        failureMarker,
        "",
        `**Review failed.** ${firstLine}`,
        "",
        "<details><summary>Error details</summary>",
        "",
        "```",
        reason.slice(0, 8000),
        "```",
        "</details>",
      ].join("\n");
      const existingStart = body.indexOf(failureMarker);
      if (existingStart >= 0) {
        const closeIdx = body.indexOf("</details>", existingStart);
        const end = closeIdx >= 0 ? closeIdx + "</details>".length : body.length;
        body = body.slice(0, existingStart) + block + body.slice(end);
      } else {
        body = `${body.trimEnd()}\n\n${block}`;
      }
      if (body.length > 60000) {
        body = body.slice(0, 59950) + "\n\n…(truncated)";
      }
      await octokit.rest.issues.updateComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
        body,
      });
    });
    log("status", "failure surfaced", { stage, comment_id: ctx.statusCommentId });
  } catch (err) {
    errlog("status", "comment update failed", { stage, err: String(err instanceof Error ? err.message : err) });
  }
}

export function renderInitialStatusBody(ctx: Ctx, opts: { by?: string } = {}): string {
  const short = shortSha(ctx.prHeadSha);
  const label = ctx.reviewNumber > 1 ? `re-review #${ctx.reviewNumber}` : "review";
  const byLine = opts.by ? `Triggered by @${opts.by}\n\n` : "";
  // Copy contract: the header names the commit; the checklist below
  // is the only progress surface. No timeline, no mascot.
  const rows = initialChecklistRows();
  const first = rows[0];
  const checklist = renderChecklist(
    first ? [{ ...first, state: "in_progress" }, ...rows.slice(1)] : rows,
  );
  return `**Reviewing \`${short}\`** (${label})\n\n${byLine}Updates appear here as the run progresses.\n\n${checklist}`;
}

// updateStatusChecklist folds a stage's checklist updates into
// the status comment's checklist section and PATCHes the comment.
// Best-effort like postStatus: failures are logged, never thrown
// — a stuck checklist must not fail a review. Fire-and-forget
// from the stage hooks (the caller does not await it); the merge
// is monotonic, so a rare interleaved update can only move rows
// forward. The no-change case (all rows already in the target
// state with the same detail) skips the PATCH entirely.
export async function updateStatusChecklist(
  ctx: Ctx,
  deps: { octokit: OctokitLike | null; log: Deps["log"]; errlog: Deps["errlog"] },
  updates: ChecklistUpdates,
): Promise<void> {
  const { octokit, log, errlog } = deps;
  if (Object.keys(updates).length === 0) return;
  if (ctx.localReview) {
    log("status", "checklist skip (local review)", {});
    return;
  }
  if (!octokit || !ctx.statusCommentId) {
    log("status", "checklist skip (no client or comment id)", {});
    return;
  }
  try {
    await withCommentWrite(statusCommentKey(ctx.statusCommentId), async () => {
      const { data: current } = await octokit.rest.issues.getComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
      });
      const merged = mergeChecklist(parseChecklist(current.body), updates);
      const body = applyChecklistToBody(current.body, merged);
      if (body === current.body) return;
      await octokit.rest.issues.updateComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
        body,
      });
      log("status", "checklist updated", {
        comment_id: ctx.statusCommentId,
        rows: Object.keys(updates),
      });
    });
  } catch (err) {
    errlog("status", "checklist update failed", {
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

// findStatusCommentID returns this run's status comment id, matched on
// the header line renderInitialStatusBody writes AND verified as
// bot-authored. The header is a visible first line any participant can
// quote (BOOP-437 review #1), so authorship is the half that cannot be
// spoofed: without ctx.botLogin nothing is adopted. The header carries
// the run's head short-sha and review number, so another review's status
// comment cannot match; a PATCH keeps the header, so a retried call or
// a resumed pod still finds the comment it already posted. Latest match
// wins, mirroring findExistingSummaryCommentID.
async function findStatusCommentID(
  octokit: OctokitLike,
  ctx: Ctx,
  header: string,
): Promise<number | null> {
  // An empty header would prefix-match every comment; refuse rather
  // than adopt an arbitrary one.
  if (!header) return null;
  if (!ctx.botLogin) return null;
  const bot = ctx.botLogin.toLowerCase();
  const comments = await listAllIssueComments(octokit, ctx);
  let latest: number | null = null;
  for (const c of comments) {
    if (!c.author || c.author.toLowerCase() !== bot) continue;
    if (c.body.startsWith(header)) latest = c.id;
  }
  return latest;
}

export async function ensureStatusComment(
  octokit: OctokitLike | null,
  ctx: Ctx,
  deps: { log: Deps["log"]; errlog: Deps["errlog"] },
  slot: { value: number | null } | null,
  by: string | null,
): Promise<number | null> {
  if (ctx.localReview) return null;
  if (slot && slot.value) return slot.value;
  if (!octokit) return null;
  const { log, errlog } = deps;
  const body = renderInitialStatusBody(ctx, { by: by || undefined });
  const header = body.split("\n")[0] || "";
  // BOOP-437 review #8: a create that returns no usable id leaves the
  // slot empty, and the next postStatus would post a duplicate status
  // comment. The header is this run's stable identity, so look the
  // comment up before creating another: a retried call or a resumed pod
  // adopts what it already posted.
  try {
    const existing = await findStatusCommentID(octokit, ctx, header);
    if (existing !== null) {
      if (slot) slot.value = existing;
      log("status", "reused existing status comment", { comment_id: existing });
      return existing;
    }
  } catch (err) {
    // Fail closed (BOOP-437 review #9): the listing is the only way to
    // tell this run's status comment from a duplicate. With the result
    // uncertain, creating could double-post the header. Return without
    // creating — postStatus retries ensureStatusComment on the next
    // stage, and a healthy listing then adopts or creates exactly once.
    errlog("status", "status comment lookup failed; skipping create (fail closed)", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
  try {
    const { data: created } = await octokit.rest.issues.createComment({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      issue_number: Number(ctx.prNumber),
      body,
    });
    let id = created?.id ?? null;
    if (typeof created?.id !== "number") {
      // The POST landed but the response carried no usable id — the
      // widened boundary declares that shape. Adopt the comment we just
      // created (it is already visible in the listing) rather than
      // leave the slot empty: an empty slot is what turns the next call
      // into a duplicate.
      try {
        id = await findStatusCommentID(octokit, ctx, header);
      } catch (err) {
        log("status", "status comment adoption lookup failed", {
          err: String(err instanceof Error ? err.message : err),
        });
      }
    }
    if (slot) slot.value = id;
    log("status", "created initial status comment", {
      comment_id: id,
    });
    return id;
  } catch (err) {
    errlog("status", "create initial status comment failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

export type PostReviewOptions = {
  // The canonical findings ledger the lint repairs against. Absent (older
  // callers, a caller with no ledger) degrades to strip-only: husks are
  // removed and orphan ids dropped, but nothing is restored or rewritten
  // from a guess. The one production caller (summaryStage) passes
  // state.findings.
  findings?: Finding[] | null;
  // Receives the merged report (pre-strip + post-strip) after the lint
  // runs and before the GitHub call, so the stage can put the findings
  // and any unrepairable gaps on State and the run artifact.
  onLintReport?: (report: SummaryLintReport) => void;
  // BOOP-1128: why this run did not complete, when it did not. Stamps
  // `<!-- boop-review-degraded: <reason> -->` beside boop-head-sha so
  // the receiver never uses an incomplete summary as a delta anchor.
  // Only null/undefined omit the marker; an empty reason gets the
  // renderer's `incomplete` fallback.
  degradedReason?: string | null;
};

// postReview returns the comment id the summary landed on. The
// cleanup stage reads it so it can exclude the current summary from
// "prior" retirement.
export async function postReview(
  octokit: OctokitLike,
  body: string,
  reviewNumber: number,
  confidence: string,
  ctx: Ctx,
  deps: { log?: Deps["log"]; errlog?: Deps["errlog"] } = {},
  inlineKeys?: ReadonlySet<string>,
  artifacts?: ReviewArtifacts | null,
  // BOOP-301: the checkpoint marker the next re-review's gate reads.
  // Null (or absent) means this run could not establish the facts;
  // the next re-review then reviews full rather than trusting a gap.
  checkpointMarker?: string | null,
  // The merge-signal verdict, computed from the final findings tier
  // mix (summary_format.ts). Rendered as a badge beside confidence;
  // null keeps the confidence badge alone (older callers).
  verdict?: ReviewVerdict | null,
  options?: PostReviewOptions,
): Promise<number | null> {
  const max = 65000;
  // BOOP-83: pre-post summary lint runs before dropUnreferencedPathLineRefs
  // so repairable husks/ids restore against the ledger before stripping;
  // a post-strip husk pass catches any empty code span or empty parens
  // left behind when dropUnreferencedPathLineRefs stripped an unreferenced
  // path:line token from prose.
  const preLint = lintSummary(body, {
    findings: options?.findings,
    inlineKeys,
  });
  // QUB-146: enforce the inline-only rule mechanically.
  // The summary may reference inline findings, but it
  // must not introduce a path:line that has no matching
  // inline comment — that finding has no place to live,
  // can't be reacted to per-line, and won't auto-resolve
  // when the code changes. Drop unreferenced path:line
  // mentions from the summary; the LLM is still the
  // source of truth for which findings are posted, but
  // the runner is the gate for which findings survive.
  const sanitized = inlineKeys
    ? dropUnreferencedPathLineRefs(preLint.summary, inlineKeys)
    : preLint.summary;
  const postLint =
    sanitized !== preLint.summary
      ? lintSummary(sanitized, {
          findings: options?.findings,
          inlineKeys,
          husksOnly: true,
        })
      : null;
  const lintReport = mergeLintReports(preLint.report, postLint?.report);
  const linted = postLint ? postLint.summary : sanitized;
  if (lintReport.hits > 0) {
    deps.log?.("summary-lint", "summary lint inspected", {
      hits: lintReport.hits,
      repaired: lintReport.repaired,
      unrepairable: lintReport.unrepairable,
      samples: lintReport.samples.slice(0, 10),
    });
  }
  if (lintReport.unrepairable > 0) {
    (deps.errlog || deps.log)?.("summary-lint", "unrepairable summary lint hit(s)", {
      unrepairable: lintReport.unrepairable,
      gaps: lintReport.gaps,
      samples: lintReport.samples.filter((s) => !s.repaired).slice(0, 10),
    });
  }
  options?.onLintReport?.(lintReport);
  // Emoji never ships: the chrome is badges, and any emoji the
  // narrator (or an older path) carried is stripped here. Idempotent
  // with the summary formatter's scrub.
  const cleaned = stripEmojiFromProse(linted)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const trimmed = cleaned.length > max ? cleaned.slice(0, max - 50) + "\n\n…(truncated)" : cleaned;
  const badges = [
    confidenceBadge(confidence || "medium"),
    ...(verdict ? [verdictBadge(verdict)] : []),
  ].join(" ");
  const headMarker = renderHeadShaMarker(ctx.prHeadSha);
  // Gate on null/undefined only: an empty-string reason still means
  // "not complete" and must emit a marker (with the renderer's
  // `incomplete` fallback), never read as a complete summary.
  const degradedMarker =
    options?.degradedReason !== null && options?.degradedReason !== undefined
      ? `\n${renderDegradedMarker(options.degradedReason)}`
      : "";
  const reviewIdMarker = ctx.reviewId
    ? `\n${renderReviewIdMarker(ctx.reviewId)}`
    : "";
  // Artifacts block sits directly above the footer so the git
  // hash stays the last line of prose (2026-09-16 retro: the
  // comment's only run pointer was the hash; the evidence bundle
  // lived unlinked on disk).
  const artifactsBlock = renderArtifactsBlock(artifacts);
  const fullBody =
    `${reviewHeader(reviewNumber)}\n\n` +
    `${badges}\n\n` +
    trimmed +
    (artifactsBlock ? `\n\n${artifactsBlock}` : "") +
    `\n\n${renderSummaryFooter(ctx, reviewNumber)}` +
    `\n${headMarker}` +
    degradedMarker +
    (checkpointMarker ? `\n${checkpointMarker}` : "") +
    reviewIdMarker;

  let existingId: number | null = null;
  try {
    existingId = await findExistingSummaryCommentID(octokit, ctx);
  } catch (err) {
    deps.log?.("review", "list existing summary comments failed; falling back to create", {
      err: String(err instanceof Error ? err.message : err),
    });
  }
  // Bounded retry for TRANSIENT upstream failures: the summary
  // comment is the run's deliverable — a single GitHub 500 (seen on
  // run boop-qubitquilt-boop-339-d36401e: "POST /repos/…
  // /issues/339/comments - 500") must not kill the whole staged
  // workflow and leave the run's only visible surface a dead
  // checklist. 3 attempts, 2s backoff; non-retryables rethrow as
  // before. Create is idempotent under a lost 2xx (the dedup
  // marker + findExistingSummaryCommentID sweep-up on the next
  // re-review).
  // `data?` is the boundary BOOP-437 F1 asked the type to declare: the
  // extraction below tolerates an idless or absent payload, so the
  // shape it guards has to be possible, not a fiction.
  const post = async (): Promise<{ data?: { id?: number } }> => {
    if (existingId) {
      return octokit.rest.issues.updateComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: existingId,
        body: fullBody,
      });
    }
    return octokit.rest.issues.createComment({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      issue_number: Number(ctx.prNumber),
      body: fullBody,
    });
  };
  const posted = await withTransientRetry(post, deps.log, "post summary comment");
  if (existingId) {
    deps.log?.("review", "patched existing summary comment", {
      comment_id: existingId,
      review_id: ctx.reviewId || null,
    });
  } else {
    deps.log?.("review", "created summary comment", {
      review_id: ctx.reviewId || null,
    });
  }
  return existingId ?? (typeof posted?.data?.id === "number" ? posted.data.id : null);
}

// withTransientRetry runs fn up to 3 times, sleeping 2s between
// attempts, re-running only on transport/5xx failures (anything
// without a structured 4xx response — 500s, network errors DOM
// fetch failures). Retriable keeps the "status error" contract:
// Last error is rethrown so the caller's failure path is the same
// as the un-retrying shape.
// withTransientRetry runs fn up to 3 times, sleeping 2s between
// attempts, re-running only on transport/5xx failures (anything
// without a structured 4xx response — 500s, network errors like
// fetch failures). The last error is rethrown so the caller's
// failure path is the same as the un-retrying shape.
async function withTransientRetry<T>(
  fn: () => Promise<T>,
  log: LogFn | undefined,
  what: string,
): Promise<T> {
  const max = 3;
  const emit = (msg: string, extra?: Record<string, unknown>): void => {
    log?.("review", msg, extra);
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // 4xx-shaped API errors are never retried: a 404/422/403 is
      // an answer, not a hiccup (F3 discipline — does not fold an
      // authorization failure into "try again").
      const status = (err as { status?: unknown })?.status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        throw err;
      }
      if (attempt >= max) {
        emit(`${what}: retries exhausted`, { attempt });
        throw err;
      }
      emit(`${what}: transient failure, retrying`, {
        attempt,
        err: String(err instanceof Error ? err.message : err),
      });
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

async function postInlineComment(
  octokit: OctokitLike,
  c: { body: string; path: string; line: number; endLine?: number },
  ctx: Ctx,
): Promise<number | null> {
  // BOOP-438: a multi-line snippet (endLine > line) posts as GitHub's
  // `start_line..line` range. A single-line anchor keeps the one-line
  // shape. The range always comes from a hunk match, so both ends are
  // inside the diff.
  const multi =
    typeof c.endLine === "number" &&
    Number.isInteger(c.endLine) &&
    c.endLine > c.line;
  const created = await octokit.rest.pulls.createReviewComment({
    owner: ctx.prOwner,
    repo: ctx.prRepo,
    pull_number: Number(ctx.prNumber),
    body: c.body,
    commit_id: ctx.prHeadSha,
    path: c.path,
    ...(multi ? { start_line: c.line, start_side: "RIGHT" } : {}),
    line: multi ? c.endLine : c.line,
    side: "RIGHT",
  });
  // BOOP-437: the created REST comment id. The receiver joins it against
  // the GraphQL thread listing's `databaseId` (the same numeric id for
  // review comments) to cache the thread's node id on the pr_findings
  // row — the mapping a later run's fixed verdict resolves with. The
  // idless payload the boundary types (`id?: number`) answers null, and
  // an absent response or `data` does too — the join ships no id rather
  // than a wrong one or a thrown error.
  return typeof created?.data?.id === "number" ? created.data.id : null;
}

export type InlinePostResult = {
  // Keys of comments that already existed OR were just posted —
  // the placement-check input postReview's inline-only rule is
  // defined against.
  keys: ReadonlySet<string>;
  // BOOP-437: canonical narrator id (`B1`) → GitHub review-comment id,
  // for comments that landed — freshly posted ones carry the created
  // id, and dedup-skipped ones carry the EXISTING comment's id (the
  // thread a prior run posted is the one a later fixed verdict
  // resolves). Keys are normalized at this source, so a raw `b1` or
  // `B-1` tag lands under the same key attachFindingCommentIds reads.
  // Findings the batch could not correlate stay absent — an untagged
  // legacy inline included — and the receiver's thread map skips them
  // exactly as before.
  commentIds: ReadonlyMap<string, number>;
  // What actually landed. attempted counts the comments the
  // review carried; skipped counts duplicates detected via the
  // inline-key markers; failed counts posts that rejected. The
  // status-comment checklist renders from these — "N posted"
  // must reflect landed comments, not attempted ones.
  posted: number;
  skipped: number;
  attempted: number;
  // BOOP-438: comments with no resolved line (the sentinel `0`).
  // They are never posted — an unanchorable finding is flagged in
  // the summary instead of being pinned to a guessed line. Counted
  // separately from `skipped` so the run log distinguishes
  // "duplicate" from "could not anchor".
  unanchored: number;
};

export async function postInlineComments(
  octokit: OctokitLike,
  comments: Review["inlineComments"],
  ctx: Ctx,
  deps: { log: Deps["log"]; errlog: Deps["errlog"] },
): Promise<InlinePostResult> {
  const { log, errlog } = deps;
  // BOOP-438: a comment with `line <= 0` carries the unanchorable
  // sentinel. It is posted as summary-only (the narrate stage folds
  // its body into the summary) and must never reach GitHub as an
  // inline — `createReviewComment` with `line: 0` is either a 422 or
  // a comment on line 1, which is exactly the guessed-line failure
  // this ticket removes.
  const anchored = comments.filter(
    (c) => c && Number.isInteger(c.line) && c.line > 0,
  );
  const unanchored = comments.length - anchored.length;
  if (unanchored > 0) {
    log("inline", `skipped ${unanchored}/${comments.length} inline comments (no resolved line)`, {
      unanchored,
    });
  }
  // BOOP-437: key → existing comment id. The dedup check and the
  // thread-cache capture read the same listing — a re-run's skipped
  // inline is exactly the comment whose thread a later fixed verdict
  // must resolve.
  const existingIds = new Map<string, number>();
  if (anchored.length > 0) {
    try {
      for (const [k, id] of await listExistingInlineComments(octokit, ctx)) {
        existingIds.set(k, id);
      }
    } catch (err) {
      errlog("inline", "list existing inline comments failed; proceeding without dedup", {
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }

  const enriched = anchored.map((c) => {
    // The dedup key rides on the body AS THE NARRATOR WROTE it, so
    // a re-run matches the comments a prior run posted even though
    // the posted text is scrubbed/badged below.
    const key = inlineKeyForComment(c);
    const badge = inlineTierBadge(c.narratorId);
    const scrubbed = stripEmojiFromProse(c.body || "");
    const text = badge ? `${badge}\n\n${scrubbed}` : scrubbed;
    const keyed = appendInlineKeyMarker(text, key);
    // The current run's review id rides on every inline so cleanup
    // can recognize its own threads (and a resumed pod can too).
    const body = ctx.reviewId
      ? `${keyed}\n${renderReviewIdMarker(ctx.reviewId)}`
      : keyed;
    return { c, key, body };
  });

  const toPost = enriched.filter(({ key }) => !existingIds.has(key));
  const skippedKeys = new Set(
    enriched.filter(({ key }) => existingIds.has(key)).map(({ key }) => key),
  );
  const skipped = anchored.length - toPost.length;
  if (skipped > 0) {
    log("inline", `skipped ${skipped}/${anchored.length} inline comments (already posted)`, {
      skipped,
    });
  }

  const results = await Promise.allSettled(
    toPost.map(({ body, c }) => postInlineComment(octokit, { ...c, body }, ctx)),
  );
  // BOOP-437: canonical narrator id → GitHub review-comment id for
  // every comment that landed. Fresh posts carry the created id;
  // dedup-skipped ones carry the EXISTING comment's id (the thread a
  // prior run posted is the one a later run's fixed verdict resolves).
  // Failed posts and untagged legacy inlines stay absent so the
  // receiver skips them instead of caching a wrong id.
  const commentIds = new Map<string, number>();
  const addCommentId = (
    narratorId: string | undefined,
    id: number | null | undefined,
  ) => {
    // The join's other half (attachFindingCommentIds) reads canonical
    // `B1`, so normalize here: a raw `b1` or `B-1` must not post fine
    // and then miss silently.
    const key = parseNarratorTag(narratorId);
    if (!key || typeof id !== "number") return;
    commentIds.set(key, id);
  };
  for (const { c, key } of enriched) {
    if (skippedKeys.has(key)) addCommentId(c.narratorId, existingIds.get(key));
  }
  let ok = 0;
  results.forEach((r, i) => {
    const entry = toPost[i];
    if (r.status === "fulfilled") {
      ok++;
      if (entry) addCommentId(entry.c.narratorId, r.value);
    } else {
      const c = toPost[i]?.c;
      if (!c) return;
      errlog("inline", "failed to post inline comment", {
        path: c.path,
        line: c.line,
        err: String(r.reason instanceof Error ? r.reason.message : r.reason),
      });
    }
  });
  if (anchored.length > 0) {
    const tail = skipped > 0 ? ` (${skipped} skipped as duplicates)` : "";
    log("done", `posted ${ok}/${anchored.length} inline comments${tail}`);
  }
  const allKeys = new Set<string>(existingIds.keys());
  for (const { key } of enriched) allKeys.add(key);
  // Return the keys of comments that already existed OR
  // were just posted (the placement-check input), plus what
  // actually landed vs was skipped or failed — the status
  // checklist's "Post inline findings" row renders from that.
  // commentIds is the thread-cache input the findings batch ships.
  return {
    keys: allKeys,
    commentIds,
    posted: ok,
    skipped,
    attempted: comments.length,
    unanchored,
  };
}

// PATH_LINE matches a `path/to/file.ext:LINE` token in the summary
// body: one of the three original forms (comments.test.ts keeps the
// original pattern as its differential reference). The line is
// post-diff. Anything that doesn't match is left alone, so the
// summary's prose should be unaffected.
//
// The two backtick forms keep one sticky literal each, tried in the
// original order (digits, then line) at a backtick. In each literal
// every quantifier is single and faces a delimiter its class
// excludes: the content class excludes the closing backtick, each
// `[ \t]*` stops at a colon, `l`, or a digit, and `\d+` is terminal.
// No group is repeated and no two quantifiers compete for the same
// characters.
//
// The bare form has no regex. A regex for it must repeat a dot-piece
// group (multi-dot runs), and a single-piece restriction would move
// the match start. barePathLineEnd instead decides a whole token run
// with plain string checks, and pathLineMatches yields
// { text, index } because the bare result is computed, not matched.
const BACKTICK_DIGITS_AT = /`[^`\n]+`[ \t]*:\d+/y;
const BACKTICK_LINE_AT = /`[^`\n]+`[ \t]*:?line[ \t]*\d+/y;
const PATH_TOKEN_CHAR = /[a-zA-Z0-9_./-]/;
const PATH_LINE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "go", "py", "rs", "java",
  "rb", "md", "yaml", "yml", "json", "toml", "sql", "sh", "bash", "zsh",
]);

export interface PathLineMatch {
  text: string;
  index: number;
}

// barePathLineEnd returns the end (after the greedy digit run) of a
// bare match over line[start:runEnd], or -1. runEnd is the end of a
// token run, so the only colon a bare match starting in the run can
// use is line[runEnd] (extension characters are token characters,
// the colon is not). Only the run's last dot can be the extension
// dot: the suffix after any earlier dot contains that dot, and no
// extension contains one. That is the dot the original pattern's
// greedy token run backtracked to. Requiring the dot to sit after
// `start` is the original token run before the dot (at least one
// character): ".ts:1" fails at 0, "..ts:1" matches. The digit test
// is [0-9], matching `\d` without flags.
function barePathLineEnd(line: string, start: number, runEnd: number): number {
  if (runEnd >= line.length || line[runEnd] !== ":") return -1;
  let digitEnd = runEnd + 1;
  while (digitEnd < line.length) {
    const ch = line[digitEnd]!;
    if (ch < "0" || ch > "9") break;
    digitEnd += 1;
  }
  if (digitEnd === runEnd + 1) return -1;
  const dot = line.lastIndexOf(".", runEnd - 1);
  if (dot <= start) return -1;
  if (!PATH_LINE_EXTENSIONS.has(line.slice(dot + 1, runEnd))) return -1;
  return digitEnd;
}

// The scan walks left to right at the global loop's resume point;
// cursor only moves forward. At a backtick only the backtick forms
// can start. At a token character only the bare form can, and the
// run from cursor is decided once. A failed run is skipped whole
// because a bare match at any later position in the same run would
// force one at cursor: it would need the same colon at runEnd and
// the same last-dot extension, with the dot after the later start
// and therefore after cursor (and with no colon or no digits after
// the run, no position in the run matches at all). The backtick
// forms cannot start inside a run. Every other character advances
// one step, exactly where the global loop would try next. Each
// character is scanned a constant number of times: token runs are
// visited once, and a backtick attempt scans only up to its closing
// backtick or newline, spans the digits and line literals share.
//
// Exported for unit tests.
export function* pathLineMatches(line: string): Generator<PathLineMatch> {
  let cursor = 0;
  while (cursor < line.length) {
    const ch = line[cursor]!;
    if (ch === "`") {
      BACKTICK_DIGITS_AT.lastIndex = cursor;
      const digitsMatch = BACKTICK_DIGITS_AT.exec(line);
      if (digitsMatch) {
        const end = BACKTICK_DIGITS_AT.lastIndex;
        yield { text: digitsMatch[0], index: digitsMatch.index };
        cursor = end;
        continue;
      }
      BACKTICK_LINE_AT.lastIndex = cursor;
      const lineFormMatch = BACKTICK_LINE_AT.exec(line);
      if (lineFormMatch) {
        const end = BACKTICK_LINE_AT.lastIndex;
        yield { text: lineFormMatch[0], index: lineFormMatch.index };
        cursor = end;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (!PATH_TOKEN_CHAR.test(ch)) {
      cursor += 1;
      continue;
    }
    let runEnd = cursor;
    while (runEnd < line.length && PATH_TOKEN_CHAR.test(line[runEnd]!)) {
      runEnd += 1;
    }
    const end = barePathLineEnd(line, cursor, runEnd);
    if (end === -1) {
      cursor = runEnd;
      continue;
    }
    yield { text: line.slice(cursor, end), index: cursor };
    cursor = end;
  }
}

// dropUnreferencedPathLineRefs removes path:line references
// in the summary that have no matching inline comment.
//
// A reference is "matching" if the path:line pair is
// present in the inlineKeys set (or its normalised form is
// present). The match is line-exact — a reference to
// "src/foo.ts:42" requires an inline at src/foo.ts:42, not
// at src/foo.ts:43. The ±5 tolerance belongs to the
// cross-bot reconciler, not the placement check.
//
// The function operates line-by-line so it can drop just
// the bad references without nuking the surrounding prose.
// A line that contains only the bad reference (and
// nothing else) is dropped entirely; a line that contains
// the bad reference alongside prose has the reference
// stripped.
//
// EMPTY_LOCATION_RE matches the location sub line a stripping pass
// leaves behind. The presented findings table puts the path:line in
// the finding cell as `<br><sub>`path:line`</sub>`; when the
// placement check removes the reference, the cell keeps an empty
// `<br><sub></sub>` (or `<br><sub>``</sub>` — the bare-path
// form strips the token but not its backtick pair). Either way the
// cell would render a blank second line the
// reader would read as a missing row.
const EMPTY_LOCATION_RE = /<br[ \t]*\/?>[ \t]*<sub>[ \t`]*<\/sub>/gi;

function dropEmptyLocations(text: string): string {
  return text.replace(EMPTY_LOCATION_RE, "");
}

// An empty key set is the "nothing may be referenced" input the
// empty-keys branch of dropUnreferencedPathLineRefs feeds through the
// same strip mechanism the keyed path uses. A stable module const, so
// the two paths strip identically by construction.
const EMPTY_INLINE_KEYS: ReadonlySet<string> = new Set();

// RUNNER_OWNED_HEADINGS are the sections the runner wrote, so the
// inline-only rule does not strip their references.
const RUNNER_OWNED_HEADINGS: readonly string[] = [ALSO_FLAGGED_HEADING, COVERAGE_HEADING];

// The "Also flagged (not inlined)" section (BOOP-82) is runner-owned:
// every row is a canonical finding the review posted with neither an
// inline comment nor a Findings-table row, and its Location cell is
// the finding's real anchor. The "Review coverage" section (BOOP-1379)
// is runner-owned the same way: every line is a fact the run computed
// (the units that ran, the changed ranges no unit read, the concerns no
// unit could settle), and its ranges are scope statements rather than
// claims about a finding's anchor.
//
// The inline-only rule exists to stop NARRATOR prose from introducing a
// path:line nothing posts at; it must not strip the sections the runner
// wrote to fix exactly that gap. Each section runs from its heading to
// the next `##` heading (or the body's end); the heading constants are
// imported from summary_reconcile.ts so the writer, the exemption, and
// the presented-form rewrite share one spelling.
function runnerOwnedLineIndexes(body: string): Set<number> {
  const exempt = new Set<number>();
  const lines = body.split("\n");
  let inSection = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (RUNNER_OWNED_HEADINGS.some((heading) => line.trim() === `## ${heading}`)) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (/^##\s/.test(line)) {
      inSection = false;
      continue;
    }
    exempt.add(i);
  }
  return exempt;
}

// Exported for unit tests; production callers reach it
// via postReview's inlineKeys parameter.
export function dropUnreferencedPathLineRefs(
  body: string,
  inlineKeys: ReadonlySet<string>,
): string {
  const exempt = runnerOwnedLineIndexes(body);
  if (!inlineKeys || inlineKeys.size === 0) {
    // No inline keys = nothing the summary can reference: every
    // reference is unreferenced. Same strip mechanism as the keyed
    // path below — pass-through for reference-less lines, the same
    // residue cleanup, drop-on-empty. The one difference is the trim:
    // a line that lost its reference has nothing left worth
    // preserving position for.
    //
    // Reference-less lines pass through UNTOUCHED either way. Blank
    // lines are Markdown block structure, not prose: the presented
    // tables need the blank line before them, and a `</details>`
    // needs the blank line after it or the next heading and table
    // become literal text inside the HTML block.
    const out: string[] = [];
    for (const [index, line] of body.split("\n").entries()) {
      if (exempt.has(index)) {
        out.push(line);
        continue;
      }
      const cleaned = stripUnreferencedRefs(line, EMPTY_INLINE_KEYS);
      if (cleaned === null) continue;
      out.push(cleaned === line ? line : cleaned.trim());
    }
    return out.join("\n");
  }
  const out: string[] = [];
  for (const [index, line] of body.split("\n").entries()) {
    if (exempt.has(index)) {
      out.push(line);
      continue;
    }
    const cleaned = stripUnreferencedRefs(line, inlineKeys);
    if (cleaned !== null) out.push(cleaned);
  }
  return out.join("\n");
}

// isBlankResidue reports whether a line holds nothing worth shipping
// after its references were stripped. Tags and backticks count as
// nothing: a location sub-line whose only reference was removed
// leaves `<sub>``</sub>` behind, and that blank row must not ship.
// The strip and the drop live together so a caller never has to know
// the exact residue string.
function isBlankResidue(text: string): boolean {
  const t = text.trim();
  if (t === "" || /^[\s.,;:\-]*$/.test(t)) return true;
  return (
    t
      .replace(/<\/?[a-z][^>]*>/gi, "")
      .replace(/[`\s.,;:\-]/g, "") === ""
  );
}

function stripUnreferencedRefs(
  line: string,
  inlineKeys: ReadonlySet<string>,
): string | null {
  const refs: Array<{ start: number; end: number; text: string; key: string }> = [];
  for (const m of pathLineMatches(line)) {
    const text = m.text;
    const key = normalisePathLine(text);
    refs.push({ start: m.index, end: m.index + text.length, text, key });
  }
  if (refs.length === 0) return line;
  let dropped = 0;
  for (const r of refs) {
    if (!inlineKeys.has(r.key)) dropped += 1;
  }
  if (dropped === 0) return line;
  // Rebuild the line keeping only matching refs.
  let rebuilt = "";
  let cursor = 0;
  for (const r of refs) {
    if (inlineKeys.has(r.key)) {
      rebuilt += line.slice(cursor, r.end);
      cursor = r.end;
    } else {
      rebuilt += line.slice(cursor, r.start);
      cursor = r.end;
    }
  }
  rebuilt += line.slice(cursor);
  // A stripped reference can leave the location sub line empty
  // (`<br><sub></sub>`); drop it so the finding cell keeps one line.
  rebuilt = dropEmptyLocations(rebuilt);
  const trimmed = rebuilt.trim();
  // Drop the line entirely when nothing is left (see
  // isBlankResidue). Tags and backticks count as nothing, so the
  // blank location row cannot ship.
  if (isBlankResidue(trimmed)) return null;
  return rebuilt;
}

function normalisePathLine(text: string): string {
  // Strip backticks, leading/trailing spaces, the optional
  // "line N" form. The result is `path:line` and is the
  // same key postInlineComments uses for its dedup hash
  // (the inlineKeyForComment helper in markers.ts does
  // the same hash on (path, line)).
  const t = text.trim().replace(/^`|`$/g, "");
  const colon = t.lastIndexOf(":");
  if (colon < 0) return t;
  const path = t.slice(0, colon);
  const linePart = t.slice(colon + 1).replace(/^\s*line\s+/i, "").trim();
  const lineNum = Number.parseInt(linePart, 10);
  if (!Number.isInteger(lineNum) || lineNum <= 0) return t;
  return `${path}:${lineNum}`;
}
