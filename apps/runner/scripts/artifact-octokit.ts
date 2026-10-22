// No-op Octokit + artifact assembly for `bun run review`.
//
// Production posts summary / inline comments / status to GitHub via
// Octokit. The `review` CLI captures those side effects to disk
// instead, producing the artifact bundle the operator can publish
// to a PR by hand or feed to a future cross-bot comparison.
//
// The fake Octokit implements the slice of `OctokitLike` the runner
// actually calls (apps/runner/src/types.ts:OctokitLike). Methods the
// runner does not call are not implemented — TypeScript catches
// the gap at the override site if a future sub-stage adds a new
// method, which is the right time to add it here too.

import type { OctokitLike } from "../src/types.ts";

export type ArtifactInline = {
  path: string;
  line: number;
  body: string;
  postedCommentId: number;
};

export type ArtifactSummary = {
  body: string;
  postedCommentId: number | null;
  createdAt: string;
};

export type ArtifactStatusThread = {
  body: string;
  commentId: number;
};

export type ArtifactRecorder = {
  // Fake Octokit handed to the runner. Every call site that the
  // runner uses is recorded; methods the runner ignores are absent.
  octokit: OctokitLike;
  // Snapshot of what the runner tried to post, captured verbatim.
  // The artifact writer turns these into on-disk files.
  summary: ArtifactSummary | null;
  inlines: ArtifactInline[];
  statusThread: ArtifactStatusThread | null;
  // Cumulative call tally — the artifact's manifest exposes this
  // so an operator can see "boop tried to PATCH status 6 times,
  // POST summary 1 time, POST 4 inlines."
  calls: {
    getComment: number;
    updateComment: number;
    createComment: number;
    listComments: number;
    createReviewComment: number;
    listReviewComments: number;
    addCommentReaction: number;
  };
};

// nextCommentId is monotonically increasing so the recorder
// returns unique ids on each call (matching GitHub's behavior).
// The IDs are fake but stable, so an artifact entry referencing
// `postedCommentId` is reproducible across runs of the same PR.
function nextCommentId(recorder: ArtifactRecorder): number {
  return (
    recorder.calls.createComment +
    recorder.calls.createReviewComment +
    recorder.calls.updateComment +
    1000 // offset so fake ids are obviously not GitHub ids
  );
}

export function makeArtifactRecorder(): ArtifactRecorder {
  const recorder: ArtifactRecorder = {
    summary: null,
    inlines: [],
    statusThread: null,
    calls: {
      getComment: 0,
      updateComment: 0,
      createComment: 0,
      listComments: 0,
      createReviewComment: 0,
      listReviewComments: 0,
      addCommentReaction: 0,
    },
  };

  const fake: OctokitLike = {
    rest: {
      issues: {
        // getComment is called by postStatus to PATCH the
        // running status thread. The fake returns the last
        // status thread body so consecutive PATCHes build on
        // the same content (matches real GitHub behavior).
        getComment: async (_args) => {
          recorder.calls.getComment += 1;
          if (recorder.statusThread) {
            return { data: { id: recorder.statusThread.commentId, body: recorder.statusThread.body } };
          }
          return { data: { id: 0, body: "" } };
        },
        // createComment is the only path postReview uses for
        // first-time summary posts. The fake routes the body
        // to either summary or status-thread depending on
        // markers: summaries carry `<!-- boop-head-sha:`
        // (and optionally `<!-- boop-review-id:`); status
        // threads carry `<!-- boop-timeline`. Anything else
        // (rare) lands in status-thread as a fallback so the
        // body is never dropped.
        createComment: async (args) => {
          recorder.calls.createComment += 1;
          const id = nextCommentId(recorder);
          const body = String(args.body || "");
          if (body.includes("boop-head-sha")) {
            recorder.summary = {
              body,
              postedCommentId: id,
              createdAt: new Date().toISOString(),
            };
          } else if (body.includes("boop-timeline") || !recorder.statusThread) {
            recorder.statusThread = { commentId: id, body };
          } else {
            // Subsequent status PATCH bodies go through
            // updateComment; this branch handles a second
            // createComment (rare, but defensive).
            recorder.statusThread = { commentId: id, body };
          }
          return { data: { id, body } };
        },
        // updateComment is the status-thread PATCH path
        // (most common) and the summary-update path on
        // re-runs. We route by comment_id match.
        updateComment: async (args) => {
          recorder.calls.updateComment += 1;
          const body = String(args.body || "");
          const id = Number(args.comment_id || 0);
          if (recorder.statusThread && id === recorder.statusThread.commentId) {
            recorder.statusThread = { commentId: id, body };
          } else if (recorder.summary && id === recorder.summary.postedCommentId) {
            recorder.summary = { ...recorder.summary, body };
          } else {
            // Unknown comment_id — default to status-thread
            // update so the artifact's status-thread file is
            // at least the latest version we saw.
            recorder.statusThread = { commentId: id, body };
          }
          return { data: {} };
        },
        // listComments is called by
        // findExistingSummaryCommentID and readWorkflowState.
        // Returning [] means "no existing Boop summary on
        // this PR" so the runner takes the create branch.
        listComments: async (_args) => {
          recorder.calls.listComments += 1;
          return { data: [] };
        },
      },
      pulls: {
        // createReviewComment is called per inline. Record
        // path/line/body so the artifact writer can re-render.
        createReviewComment: async (args) => {
          recorder.calls.createReviewComment += 1;
          const id = nextCommentId(recorder);
          recorder.inlines.push({
            path: String(args.path || ""),
            line: Number(args.line || 0),
            body: String(args.body || ""),
            postedCommentId: id,
          });
          return { data: { id } };
        },
        // listReviewComments is the dedup path on
        // postInlineComments. Empty disables dedup so every
        // inline posts — matches operator intent (local
        // review produces the full set).
        listReviewComments: async (_args) => {
          recorder.calls.listReviewComments += 1;
          return { data: [] };
        },
      },
      reactions: {
        // createForIssueComment is the optional reaction on
        // the trigger comment. The runner no longer adds a
        // terminal reaction, and the CLI passes
        // reactionCommentId=0, so this should never fire; the
        // fake records the call so the artifact's manifest can
        // expose it (helpful when debugging).
        createForIssueComment: async (_args) => {
          recorder.calls.addCommentReaction += 1;
          return { data: {} };
        },
      },
    },
  };
  recorder.octokit = fake;
  return recorder;
}