// GitHub API surface (shim, RF-020 split).
//
// The 928-LOC github.ts file owned ten concerns: token
// mint, graphql helper, status PATCH, status body
// template, ensure-status-comment, final reaction,
// workflow-state markers, inline-key markers, octokit
// factory, postReview, postInlineComments, cleanupPrior.
// After the split, three focused modules own them:
//
//   - ./github/auth.ts        mintInstallationToken,
//                               makeOctokit, graphql,
//                               cleanupPriorReview +
//                               helpers (auth/lifecycle)
//   - ./github/comments.ts    postStatus, postReview,
//                               postInlineComments,
//                               ensureStatusComment,
//                               renderInitialStatusBody
//                               (visible surface)
//   - ./github/markers.ts     WORKFLOW_STATE_MARKER,
//                               REVIEW_ID_MARKER_PREFIX,
//                               INLINE_KEY_MARKER_PREFIX,
//                               HEAD_SHA_MARKER_PREFIX,
//                               readWorkflowState,
//                               writeWorkflowState,
//                               inlineKeyForComment,
//                               appendInlineKeyMarker,
//                               parseInlineKey,
//                               findExistingSummaryCommentID,
//                               listExistingInlineComments
//                               (dedup concerns)
//
// This file re-exports the public surface so existing
// callers (workflow.ts, index.ts) keep their import
// contract. New code should import from the focused module
// directly.

export {
  mintInstallationToken,
  makeOctokit,
  cleanupPriorReview,
} from "./github/auth.ts";

export { fetchCurrentPRHead } from "./github/head.ts";

export {
  postStatus,
  renderInitialStatusBody,
  ensureStatusComment,
  postReview,
  postInlineComments,
  updateStatusChecklist,
  renderArtifactsBlock,
} from "./github/comments.ts";
export type { PostReviewOptions, ReviewArtifacts } from "./github/comments.ts";

export {
  WORKFLOW_STATE_MARKER,
  REVIEW_ID_MARKER_PREFIX,
  INLINE_KEY_MARKER_PREFIX,
  HEAD_SHA_MARKER_PREFIX,
  readWorkflowState,
  writeWorkflowState,
  inlineKeyForComment,
  appendInlineKeyMarker,
  bodyNamesReview,
  renderReviewIdMarker,
  renderHeadShaMarker,
  parseInlineKey,
  listExistingInlineComments,
  findExistingSummaryCommentID,
} from "./github/markers.ts";
