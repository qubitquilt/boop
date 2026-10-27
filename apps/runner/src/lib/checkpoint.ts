// Fail-closed re-review checkpoint (BOOP-301).
//
// A re-review may narrow its diff to `previousHead...head` only when
// the previous review is a safe base for the delta. The old code
// narrowed whenever `reviewNumber > 1` and a previous head was on the
// wire — so a force-push, a retargeted base, or a changed model set
// still reviewed only a delta that no longer described the PR.
//
// This gate widens, never narrows, on doubt. All of the following must
// hold before the runner reviews the delta:
//
//   1. the previous head is an ancestor of the new head,
//   2. the previous head differs from the new head (a same-SHA rerun
//      has no delta to review),
//   3. the merge-base with the base ref is unchanged (the base branch
//      did not advance under the PR),
//   4. the base ref name is unchanged,
//   5. the config fingerprint matches — model set, resolved skill set
//      and ceiling, and the prompt-contract version.
//
// The marker lives in the posted summary comment, so the next run can
// read the facts the previous run actually used. A missing marker, an
// unreadable comment, or any git failure is "review full".
//
// The marker itself is written by `summaryStage` at post time. It is
// additive: an older summary without it still posts and dedupes; it
// simply fails the gate and triggers one full review.

import { createHash } from "node:crypto";
import type { Ctx, Deps, OctokitLike } from "../types.ts";
import {
  CHECKPOINT_MARKER_PREFIX,
  HTML_COMMENT_CLOSE,
  isSummaryCommentBody,
  listAllIssueComments,
} from "./github/markers.ts";
import { assertSafeRef, assertSafeSha } from "./security.ts";
import { dispatchCeiling, SKILL_NAMES } from "./experts/registry.ts";

/**
 * Bump when the expert/narrator prompt contract changes in a way that
 * makes a previous review's findings incomparable with this run's.
 * Review-scope narrowing is only safe across an identical contract.
 *
 * v2 (BOOP-360, ADR-RETRO-C-04): the expert output spec gained the
 * `kind: "non-issue"` vocabulary — a panel that never emitted verified
 * non-issues is not the panel this prompt now produces, so a delta
 * review narrowed across that boundary would compare different
 * alphabets.
 */
export const CHECKPOINT_PROMPT_VERSION = 2;

export type CheckpointMarker = {
  v: number;
  head_sha: string;
  base_ref: string;
  base_sha: string;
  config: string;
};

export type CheckpointDecision = {
  narrow: boolean;
  reason: string;
};

/**
 * Is the checkpoint gate armed? Default-on, matching the other runner
 * switches. `BOOP_CHECKPOINT_ENABLED=0|false` forces every review to
 * walk the full range; it is the kill switch for a bad gate.
 */
export function checkpointEnabled(env: Record<string, string | undefined>): boolean {
  const direct = env.BOOP_CHECKPOINT_ENABLED;
  return direct !== "0" && direct !== "false";
}

/**
 * The config facts a review's scope depends on. Any change here means
 * the previous review's findings came from a different panel and a
 * delta-only re-review could silently skip what the new panel would
 * have found.
 */
export function configFingerprint(ctx: Pick<Ctx, "openrouterModel" | "agentSettings" | "skipSkill">): string {
  const payload = {
    v: CHECKPOINT_PROMPT_VERSION,
    model: ctx.openrouterModel ?? "",
    agents: ctx.agentSettings ?? null,
    skipSkill: ctx.skipSkill === true,
    ceiling: dispatchCeiling(),
    skills: SKILL_NAMES,
  };
  return createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Build the marker embedded in the summary comment. Returns null when
 * the base commit cannot be resolved (no repo, unknown ref, git
 * failure): writing a marker with a guessed base would make the next
 * gate trust a fact this run did not establish.
 */
export async function buildCheckpointMarker(
  ctx: Ctx,
  deps: Pick<Deps, "execFile" | "log">,
): Promise<string | null> {
  const baseSha = await mergeBase(ctx, deps);
  if (!baseSha) return null;
  const marker: CheckpointMarker = {
    v: CHECKPOINT_PROMPT_VERSION,
    head_sha: ctx.prHeadSha,
    base_ref: ctx.prBaseRef,
    base_sha: baseSha,
    config: configFingerprint(ctx),
  };
  return `${CHECKPOINT_MARKER_PREFIX} ${JSON.stringify(marker)} ${HTML_COMMENT_CLOSE}`;
}

/**
 * Evaluate the gate. `narrow: false` is the safe answer and the one
 * every failure path returns.
 */
export async function evaluateCheckpoint(
  ctx: Ctx,
  deps: Pick<Deps, "execFile" | "log" | "getOctokit">,
): Promise<CheckpointDecision> {
  if (ctx.reviewNumber <= 1) return { narrow: false, reason: "first review" };
  const previous = ctx.previousHeadSha;
  if (!previous) return { narrow: false, reason: "no previous head" };
  if (!ctx.prHeadSha || !ctx.prBaseRef) {
    return { narrow: false, reason: "missing re-review coordinates" };
  }
  if (previous === ctx.prHeadSha) {
    return { narrow: false, reason: "same head; no delta to review" };
  }
  let prevSafe: string;
  let headSafe: string;
  let baseRef: string;
  try {
    prevSafe = assertSafeSha("PR_PREVIOUS_HEAD_SHA", previous);
    headSafe = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
    baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
  } catch (err) {
    return {
      narrow: false,
      reason: `unsafe re-review coordinate: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!(await isAncestor(prevSafe, headSafe, ctx, deps))) {
    return { narrow: false, reason: "previous head is not an ancestor of the new head" };
  }
  const marker = await readLatestCheckpoint(ctx, deps);
  if (!marker) return { narrow: false, reason: "no checkpoint marker on the prior summary" };
  if (marker.head_sha !== previous) {
    return { narrow: false, reason: "prior marker names a different head" };
  }
  if (marker.base_ref !== baseRef) {
    return { narrow: false, reason: `base ref changed (${marker.base_ref} → ${baseRef})` };
  }
  const currentBase = await mergeBase(ctx, deps);
  if (!currentBase || currentBase !== marker.base_sha) {
    return { narrow: false, reason: "base commit moved under the PR" };
  }
  const currentConfig = configFingerprint(ctx);
  if (marker.config !== currentConfig) {
    return { narrow: false, reason: "review config changed since the prior run" };
  }
  return { narrow: true, reason: "checkpoint valid" };
}

async function isAncestor(
  previous: string,
  head: string,
  ctx: Ctx,
  deps: Pick<Deps, "execFile" | "log">,
): Promise<boolean> {
  try {
    const result = await deps.execFile(
      "git",
      ["merge-base", "--is-ancestor", previous, head],
      { cwd: ctx.repoDir, timeout: 10_000 },
    );
    if (typeof result?.exitCode === "number") return result.exitCode === 0;
    // The production wrapper (promisified execFile) resolves only on
    // exit 0, but an injected dep need not. Prove ancestry independently
    // rather than reading "no exit code" as success: if `previous` is an
    // ancestor, the merge-base of the two is `previous`.
    const proof = await deps.execFile(
      "git",
      ["merge-base", previous, head],
      { cwd: ctx.repoDir, timeout: 10_000 },
    );
    const base = String(proof?.stdout ?? "").trim();
    if (!base) return false;
    return base === previous || base.startsWith(previous) || previous.startsWith(base);
  } catch (err) {
    deps.log?.("checkpoint", "ancestor check failed; reviewing full", {
      err: String(err instanceof Error ? err.message : err),
    });
    return false;
  }
}

async function mergeBase(
  ctx: Ctx,
  deps: Pick<Deps, "execFile" | "log">,
): Promise<string | null> {
  try {
    const baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
    assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
    const { stdout } = await deps.execFile(
      "git",
      ["merge-base", baseRef, ctx.prHeadSha],
      { cwd: ctx.repoDir, timeout: 10_000 },
    );
    const sha = String(stdout ?? "").trim().split("\n")[0] ?? "";
    return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
  } catch (err) {
    deps.log?.("checkpoint", "merge-base failed; no marker", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

/**
 * Read the checkpoint marker off the newest summary comment. Older
 * summaries (pre-BOOP-301) have no marker; that is a full-review
 * answer, not an error.
 */
export async function readLatestCheckpoint(
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber">,
  deps: Pick<Deps, "getOctokit" | "log">,
): Promise<CheckpointMarker | null> {
  const octokit = deps.getOctokit?.() ?? null;
  if (!octokit) return null;
  const body = await latestSummaryBody(octokit, ctx, deps.log);
  if (!body) return null;
  return parseMarker(body);
}

async function latestSummaryBody(
  octokit: OctokitLike,
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber">,
  log?: Deps["log"],
): Promise<string | null> {
  try {
    // Same walk and same shape predicate as the dedup reader; a summary
    // past page 10 is no longer invisible to the gate.
    const comments = await listAllIssueComments(octokit, ctx);
    let latest: string | null = null;
    for (const comment of comments) {
      if (isSummaryCommentBody(comment.body)) latest = comment.body;
    }
    return latest;
  } catch (err) {
    log?.("checkpoint", "prior summary read failed; reviewing full", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

function parseMarker(body: string): CheckpointMarker | null {
  const start = body.lastIndexOf(CHECKPOINT_MARKER_PREFIX);
  if (start < 0) return null;
  const openEnd = start + CHECKPOINT_MARKER_PREFIX.length;
  const close = body.indexOf(HTML_COMMENT_CLOSE, openEnd);
  if (close < 0) return null;
  let parsed: Partial<CheckpointMarker>;
  try {
    parsed = JSON.parse(body.slice(openEnd, close).trim()) as Partial<CheckpointMarker>;
  } catch {
    return null;
  }
  if (
    parsed?.v !== CHECKPOINT_PROMPT_VERSION ||
    typeof parsed.head_sha !== "string" ||
    typeof parsed.base_ref !== "string" ||
    typeof parsed.base_sha !== "string" ||
    typeof parsed.config !== "string"
  ) {
    return null;
  }
  return parsed as CheckpointMarker;
}
