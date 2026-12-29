// GitHub comment markers (RF-020 split).
//
// The runner's idempotency / dedup surface is built on hidden
// HTML-comment markers embedded in summary bodies, status
// comments, and inline review comments. Three marker
// families live here:
//
//   - WORKFLOW_STATE_MARKER     <!-- boop-state: ... -->
//       Tracks the resume state across pod restarts
//       (QUB-92). Read + written by readWorkflowState /
//       writeWorkflowState on every macro stage transition.
//
//   - REVIEW_ID_MARKER_PREFIX   <!-- boop-review-id: <uuid> -->
//     HEAD_SHA_MARKER_PREFIX    <!-- boop-head-sha: <sha> -->
//     CHECKPOINT_MARKER_PREFIX  <!-- boop-checkpoint: <json> -->
//     DEGRADED_MARKER_PREFIX    <!-- boop-review-degraded: <reason> -->
//       Track the per-run summary comment, the head
//       SHA the summary was generated against (QUB-103),
//       the facts a re-review may narrow from
//       (BOOP-301), and whether the summary is incomplete
//       so it cannot anchor the next delta (BOOP-1128).
//       The head-SHA fallback keeps older summaries
//       (pre-QUB-103) covered.
//
//   - INLINE_KEY_MARKER_PREFIX  <!-- boop-inline: <path>:<line>:<hash> -->
//       Per-inline dedup (also QUB-103). The body hash
//       distinguishes two findings at the same line
//       (e.g. security + style).
//
// The audit split moves the markers out of github.ts so
// a future change to dedup (new marker family, hash
// algorithm swap, new QUB-XXX dedup rule) is one focused
// file instead of one file with 10 unrelated concerns.
//
// The constants here are imported by `comments.ts`
// (postReview embeds the head-SHA + review-id markers in
// the summary body) and by `auth.ts` (cleanupPriorReview
// doesn't read markers, but the post-inline path uses
// the inline-key marker). The marker helpers stay here
// because every one of them is about "what is / isn't
// a duplicate"; that's the audit's "inline-comment-dedup
// concern" grouping.

import { createHash } from "node:crypto";
import { statusCommentKey, withCommentWrite } from "./comment_queue.ts";
import type { Ctx, Deps, OctokitLike } from "../../types.ts";

export const WORKFLOW_STATE_MARKER = "<!-- boop-state:";

export const REVIEW_ID_MARKER_PREFIX = "<!-- boop-review-id:";
export const INLINE_KEY_MARKER_PREFIX = "<!-- boop-inline:";
export const HEAD_SHA_MARKER_PREFIX = "<!-- boop-head-sha:";
// BOOP-301: the facts the next re-review's fail-closed gate reads —
// head SHA, base ref + base commit, and the config fingerprint. It
// rides beside the head-SHA marker, never replaces it (older readers
// still dedupe on the head marker).
export const CHECKPOINT_MARKER_PREFIX = "<!-- boop-checkpoint:";
// BOOP-1128: stamped beside boop-head-sha when a summary did not
// complete. The receiver skips such summaries as delta anchors so the
// next review covers everything the degraded run never reviewed.
export const DEGRADED_MARKER_PREFIX = "<!-- boop-review-degraded:";

export const HTML_COMMENT_CLOSE = "-->";

// The one place the marker wire form is built. Every writer (summary,
// inline comments, auto-fix comments) and every reader
// (`bodyNamesReview`, `findExistingSummaryCommentID`) goes through
// these, so the trailing close tag cannot drift between them.
export function renderReviewIdMarker(reviewId: string): string {
  return `${REVIEW_ID_MARKER_PREFIX} ${reviewId} ${HTML_COMMENT_CLOSE}`;
}

export function renderHeadShaMarker(headSha: string): string {
  return `${HEAD_SHA_MARKER_PREFIX} ${headSha} ${HTML_COMMENT_CLOSE}`;
}

// renderDegradedMarker emits the hidden completeness marker. The
// reason is sanitized so it cannot break out of the HTML comment:
// strip line breaks and `>` (the close-tag characters) and collapse
// every run of two or more dashes to `- -`, since a single pass of
// `/--/g` on `---` would leave a trailing `--` behind.
export function renderDegradedMarker(reason: string): string {
  const safeReason =
    reason.replace(/[\r\n>]/g, " ").replace(/--+/g, "- -").trim() || "incomplete";
  return `${DEGRADED_MARKER_PREFIX} ${safeReason} ${HTML_COMMENT_CLOSE}`;
}

// bodyNamesReview reports whether a comment body carries THIS run's
// identity. The match is the full marker (prefix, value, close tag),
// not a raw substring: a prior comment whose prose happens to quote
// the review id or the head SHA is not this run's artifact and must
// still be retired.
//
// The options object is keyed, not positional: two same-typed optional
// strings would compile when swapped and then return false for every
// body, which in cleanup means minimizing the review this run just
// posted — the #668 shape with a green suite.
//
// The head-sha branch matches ANY review of that commit, not just this
// run (the same head is deduped, so the two coincide in practice).
export function bodyNamesReview(
  body: string | null | undefined,
  ids: { reviewId?: string | null; headSha?: string | null },
): boolean {
  if (!body) return false;
  if (ids.reviewId && body.includes(renderReviewIdMarker(ids.reviewId))) {
    return true;
  }
  if (ids.headSha && body.includes(renderHeadShaMarker(ids.headSha))) {
    return true;
  }
  return false;
}

export async function readWorkflowState(
  octokit: OctokitLike | null,
  ctx: Ctx,
  deps: Pick<Deps, "log" | "errlog">,
): Promise<{ passed: string[]; sub: Record<string, string[]> }> {
  if (!octokit || !ctx.statusCommentId) {
    return { passed: [], sub: {} };
  }
  try {
    const { data: current } = await octokit.rest.issues.getComment({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      comment_id: ctx.statusCommentId,
    });
    return parseStateFromBody(current.body || "");
  } catch (err) {
    deps.log("state", "read failed; treating as fresh", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { passed: [], sub: {} };
  }
}

function parseStateFromBody(body: string): { passed: string[]; sub: Record<string, string[]> } {
  const start = body.indexOf(WORKFLOW_STATE_MARKER);
  if (start < 0) return { passed: [], sub: {} };
  const openEnd = start + WORKFLOW_STATE_MARKER.length;
  const closeStart = body.indexOf(HTML_COMMENT_CLOSE, openEnd);
  if (closeStart < 0) return { passed: [], sub: {} };
  const json = body.slice(openEnd, closeStart).trim();
  let parsed: { passed?: unknown; sub?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    return { passed: [], sub: {} };
  }
  return {
    passed: Array.isArray(parsed.passed) ? (parsed.passed as string[]) : [],
    sub: parsed.sub && typeof parsed.sub === "object" ? (parsed.sub as Record<string, string[]>) : {},
  };
}

export async function writeWorkflowState(
  octokit: OctokitLike | null,
  ctx: Ctx,
  deps: Pick<Deps, "log" | "errlog">,
  state: { passed?: string[]; sub?: Record<string, string[]> },
): Promise<void> {
  if (!octokit || !ctx.statusCommentId) {
    return;
  }
  const line = `${WORKFLOW_STATE_MARKER} ${JSON.stringify({
    passed: state.passed || [],
    sub: state.sub || {},
  })} ${HTML_COMMENT_CLOSE}`;
  try {
    await withCommentWrite(statusCommentKey(ctx.statusCommentId), async () => {
      const { data: current } = await octokit.rest.issues.getComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
      });
      const body = upsertStateInBody(current.body || "", line);
      await octokit.rest.issues.updateComment({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        comment_id: ctx.statusCommentId,
        body,
      });
    });
    deps.log("state", "comment updated", { passed: state.passed });
  } catch (err) {
    deps.errlog("state", "comment update failed", {
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

function upsertStateInBody(body: string, line: string): string {
  const start = body.indexOf(WORKFLOW_STATE_MARKER);
  if (start < 0) {
    return body + "\n" + line;
  }
  const closeStart = body.indexOf(HTML_COMMENT_CLOSE, start);
  if (closeStart < 0) {
    return body + "\n" + line;
  }
  return body.slice(0, start) + line + body.slice(closeStart + HTML_COMMENT_CLOSE.length);
}

export function inlineKeyForComment(c: { body?: string; path?: string; line?: number } | null | undefined): string {
  const hash = createHash("sha256")
    .update(String(c?.body ?? ""))
    .digest("hex")
    .slice(0, 16);
  return `${c?.path}:${c?.line}:${hash}`;
}

// inlineLocationKey returns the placement key (path:line)
// without the body hash. Used by the runner's
// postReview placement check (summary references must
// match inline findings) and by the cross-bot
// reconciliation downstream. Distinct from inlineKeyForComment
// because the dedup marker wants per-body identity; the
// placement check wants per-location identity.
export function inlineLocationKey(c: { path?: string; line?: number } | null | undefined): string {
  return `${c?.path}:${c?.line}`;
}

export function appendInlineKeyMarker(body: string, key: string): string {
  const sep = String(body ?? "").endsWith("\n") ? "\n" : "\n\n";
  return `${body ?? ""}${sep}${INLINE_KEY_MARKER_PREFIX} ${key} ${HTML_COMMENT_CLOSE}`;
}

export function parseInlineKey(body: string | null | undefined): string | null {
  if (!body) return null;
  const start = body.lastIndexOf(INLINE_KEY_MARKER_PREFIX);
  if (start < 0) return null;
  const openEnd = start + INLINE_KEY_MARKER_PREFIX.length + 1;
  const closeStart = body.indexOf(HTML_COMMENT_CLOSE, openEnd);
  if (closeStart < 0) return null;
  return body.slice(openEnd, closeStart).trim();
}

export type IssueCommentRow = {
  id: number;
  body: string;
  // The comment author's login, verbatim from the listing. The
  // status-comment lookup verifies bot authorship with it — a body
  // prefix alone is quoteable by any participant (BOOP-437 review #1).
  author: string | null;
};

// listAllIssueComments is the single paginated walk over the PR's issue
// comments. Both readers — the dedup lookup here and the checkpoint
// marker reader in checkpoint.ts — use it, so their page behavior and
// "what counts as a summary comment" cannot drift.
export async function listAllIssueComments(
  octokit: OctokitLike,
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber">,
): Promise<IssueCommentRow[]> {
  const out: IssueCommentRow[] = [];
  let page = 1;
  while (true) {
    const { data: arr } = await octokit.rest.issues.listComments({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      issue_number: Number(ctx.prNumber),
      per_page: 100,
      page,
    });
    if (!Array.isArray(arr) || arr.length === 0) break;
    for (const c of arr) {
      out.push({ id: c.id, body: c.body || "", author: c.user?.login ?? null });
    }
    if (arr.length < 100) break;
    page++;
  }
  return out;
}

// isSummaryCommentBody is the shared shape check: a summary carries the
// head-SHA marker (all versions) and, since BOOP-301, the checkpoint
// marker beside it. The checkpoint reader accepts any summary; the dedup
// reader narrows with its exact review-id / head-SHA marker on top.
export function isSummaryCommentBody(body: string): boolean {
  return (
    body.includes(HEAD_SHA_MARKER_PREFIX) ||
    body.includes(CHECKPOINT_MARKER_PREFIX)
  );
}

export async function findExistingSummaryCommentID(
  octokit: OctokitLike,
  ctx: Ctx,
): Promise<number | null> {
  const expectedReviewIdMarker = ctx.reviewId
    ? renderReviewIdMarker(ctx.reviewId)
    : null;
  const expectedHeadShaMarker = ctx.prHeadSha
    ? renderHeadShaMarker(ctx.prHeadSha)
    : null;
  if (!expectedReviewIdMarker && !expectedHeadShaMarker) return null;
  const comments = await listAllIssueComments(octokit, ctx);
  let latest: number | null = null;
  for (const c of comments) {
    if (!isSummaryCommentBody(c.body)) continue;
    const matches =
      (expectedReviewIdMarker && c.body.includes(expectedReviewIdMarker)) ||
      (expectedHeadShaMarker && c.body.includes(expectedHeadShaMarker));
    if (matches) latest = c.id;
  }
  return latest;
}

export async function listExistingInlineComments(
  octokit: OctokitLike,
  ctx: Ctx,
): Promise<Map<string, number>> {
  const byKey = new Map<string, number>();
  let page = 1;
  while (true) {
    const { data: arr } = await octokit.rest.pulls.listReviewComments({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      pull_number: Number(ctx.prNumber),
      per_page: 100,
      page,
    });
    if (!Array.isArray(arr) || arr.length === 0) break;
    for (const c of arr) {
      const k = parseInlineKey(c.body || "");
      // BOOP-437: the comment id rides the key. A re-run's dedup-skipped
      // inline needs the EXISTING comment's id — it is the thread a later
      // run's fixed verdict must resolve — and this listing is the only
      // place that id is already in hand. When the same key appears more
      // than once (a bot retry that double-posted), the LATEST sighting
      // is the thread still live on the PR: keeping the oldest would
      // resolve a superseded thread and leave the current one open. The
      // latest-wins rule mirrors findExistingSummaryCommentID.
      if (k) byKey.set(k, c.id);
    }
    if (arr.length < 100) break;
    page++;
  }
  return byKey;
}
