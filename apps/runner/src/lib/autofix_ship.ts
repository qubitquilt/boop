// Ship the bounded diff (BOOP-161): exactly one commit with the
// right identity and trailers, pushed to the PR's head branch, and
// one fix-summary comment — with skip paths that talk instead of
// fail, and a zero-diff silence that talks not at all.
//
// Two contracts on this file are load-bearing for BOOP-162:
//
//   - **The trailer is the trigger.** The receiver fires a re-review
//     on `synchronize` only when the pushed commit carries
//     `Auto-fix: boop`. The commit message is a machine-readable
//     wire format, not prose.
//   - **The head-sha marker steers the next diff.** The re-review's
//     PR_PREVIOUS_HEAD_SHA resolves from the most recent Boop
//     summary carrying `<!-- boop-head-sha: … -->`. The fix summary
//     must NOT match that pattern and must carry no head-sha or
//     checkpoint marker, so the re-review's delta resolves to the
//     original review's sha — exactly the fix diff, nothing else.
//     It does carry the run's review-id marker (cleanup identity).
//
// Every path leaves the run's status at `done` and the working tree
// clean: the fix summary is a comment; the review is the product.
// The tree discipline is not cosmetic — on a tenant PVC the working
// tree survives into the next review's checkout, and a dirty tree
// there turns `git checkout -B boop-review` into a conflict.

import {
  AUTOFIX_TRAILER,
  type AutofixFixedEntry,
  type AutofixReport,
} from "./autofix.ts";
import { enforceDiffBounds, type Numstat } from "./autofix_select.ts";
import {
  CHECKPOINT_MARKER_PREFIX,
  HEAD_SHA_MARKER_PREFIX,
  renderReviewIdMarker,
} from "./github/markers.ts";
import type { Ctx, Deps, OctokitLike, State } from "../types.ts";

const BOT_NAME = "BoopPr[bot]";
const BOT_EMAIL = "BoopPr[bot]@users.noreply.github.com";
const PUSH_TIMEOUT_MS = 120_000;

// The one refspec the fix path may push (BOOP-565). The branch is
// the branch the run declares: the PR's head branch, resolved once
// per run from the PR API. A push to any other branch is refused —
// the refspec is built here from a branch name validated against
// exactly what git accepts, and shipPush re-validates the refspec it
// is handed before invoking git. The PR author names their own
// branch, so this validation is load-bearing, not ceremonial: a
// ref that does not fit will never reach the pusher.
export function fixPushRefspec(branch: string): string {
  if (!isSafeFixBranch(branch)) {
    throw new Error(`refusing to push: ${JSON.stringify(branch)} is not a safe branch name`);
  }
  return `HEAD:refs/heads/${branch}`;
}

export function isSafeFixBranch(branch: string): boolean {
  if (!branch || branch.length > 255) return false;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.startsWith(".") || branch.endsWith(".")) return false;
  if (branch.endsWith(".lock")) return false;
  if (branch.includes("..") || branch.includes("//") || branch.includes(" ")) return false;
  return /^[A-Za-z0-9._\-/]+$/.test(branch);
}

const FIX_PUSH_REFSPEC = /^HEAD:refs\/heads\/[A-Za-z0-9._\-/]+$/;

// The runner's own git writes (stage, commit, push, discard). These
// are the runner's, never the agent's — BOOP-159 keeps the agent's
// git surface read-only precisely so this file is the one place git
// writes happen.
function shipEnv(ctx: Ctx, deps: Deps): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: ctx.home,
    // The credential store + safe.directory config the fetch stage
    // wrote; the push reuses the same installation token through the
    // same helper (no second credential surface).
    GIT_CONFIG_GLOBAL: deps.paths.gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
  } as NodeJS.ProcessEnv;
}

async function shipGit(
  deps: Deps,
  ctx: Ctx,
  repoDir: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<string | null> {
  try {
    const out = await deps.execFile("git", args, {
      cwd: repoDir,
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
      env: shipEnv(ctx, deps),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
      return null;
    }
    return String(out?.stdout ?? "");
  } catch (err) {
    // execFile (promisified) throws on a non-zero exit; callers that
    // need the failure detail use shipPush, which catches directly.
    void err;
    return null;
  }
}

type PushFailure = { kind: "race" | "permission" | "error"; detail: string };

async function shipPush(
  deps: Deps,
  ctx: Ctx,
  repoDir: string,
  refspec: string,
): Promise<PushFailure | null> {
  // Defense in depth: the caller built this refspec through
  // fixPushRefspec; anything else — a branch that slipped a
  // validation, or a refspec string from anywhere else — is
  // refused before git is invoked.
  if (!FIX_PUSH_REFSPEC.test(refspec)) {
    return {
      kind: "error",
      detail: `refusing to push: ${JSON.stringify(refspec)} is not HEAD:refs/heads/<branch>`,
    };
  }
  try {
    await deps.execFile(
      "git",
      ["push", "origin", refspec],
      { cwd: repoDir, timeout: PUSH_TIMEOUT_MS, env: shipEnv(ctx, deps), stdio: ["ignore", "pipe", "pipe"] },
    );
    return null;
  } catch (err) {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const detail = `${String(e?.stderr ?? "")}\n${String(e?.stdout ?? "")}\n${String(e?.message ?? err)}`;
    if (/non-fast-forward|fetch first|stale info|rejected/i.test(detail)) {
      return { kind: "race", detail };
    }
    if (/414|permission/i.test(detail)) {
      return { kind: "permission", detail };
    }
    return { kind: "error", detail: detail.slice(0, 2_000) };
  }
}

// discardWorkingTree: `git reset --hard` (+ one commit back when the
// fix commit exists locally but did not push) then `git clean -fd`.
// Ignored files (node_modules, caches) survive — only the agent's
// edits and untracked creations go. Best-effort: a failed discard
// logs; the next Job's checkout is the backstop.
async function discardWorkingTree(
  deps: Deps,
  ctx: Ctx,
  repoDir: string,
  committedLocally: boolean,
): Promise<void> {
  const resetArgs = committedLocally ? ["reset", "--hard", "HEAD~1"] : ["reset", "--hard"];
  const reset = await shipGit(deps, ctx, repoDir, resetArgs);
  const clean = await shipGit(deps, ctx, repoDir, ["clean", "-fd"]);
  if (reset === null || clean === null) {
    deps.errlog("autofix", "working-tree discard incomplete; the next checkout is the backstop", {
      reset: reset !== null,
      clean: clean !== null,
    });
  }
}

// resolveHeadRef: the clone may be a detached checkout at
// PR_HEAD_SHA, so the push target is the PR's head branch, fetched
// once via the octokit the runner already holds.
//
// The head branch of a fork PR lives in the fork, not the base
// repository the Job cloned: a push to `refs/heads/<name>` from
// `origin` would create or update a same-named branch in the BASE
// repository instead of the PR's fork branch. The resolution also
// reports the head repository; anything other than a verified
// same-repository head PR is refused before any git write (BOOP-565):
// a fork's head is out of the per-Job token's scope anyway, and an
// absent or null head.repo (the source repository was deleted)
// leaves the push target unknown — never assume it is the base
// repository.
type HeadResolution = { ref: string; repository: "same" | "fork" | "unknown"; headRepository: string | null };

async function resolveHeadRef(
  ctx: Ctx,
  octokit: OctokitLike | null | undefined,
): Promise<HeadResolution | null> {
  if (!octokit || typeof octokit.rest?.pulls?.get !== "function") return null;
  let data: unknown;
  try {
    const { data: payload } = await octokit.rest.pulls.get({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      pull_number: Number(ctx.prNumber),
    });
    data = payload;
  } catch {
    return null;
  }
  const head = (data as { head?: { ref?: unknown; repo?: { full_name?: unknown } | null } }).head;
  const ref = head?.ref;
  if (typeof ref !== "string" || !isSafeFixBranch(ref)) return null;
  // The PR's head repository is set by GitHub, not by the author —
  // a fork's full_name never equals the base repository's. An absent
  // or null head.repo (GitHub returns null when the source
  // repository is deleted) leaves the push target unknown; a head
  // repository that cannot be named is refused, never assumed to be
  // the base repository.
  const headRepo = head?.repo;
  if (headRepo === null || headRepo === undefined || typeof headRepo.full_name !== "string") {
    return { ref, repository: "unknown", headRepository: null };
  }
  const sameRepo = headRepo.full_name.toLowerCase() === `${ctx.prOwner}/${ctx.prRepo}`.toLowerCase();
  return { ref, repository: sameRepo ? "same" : "fork", headRepository: headRepo.full_name };
}

export function buildFixCommitMessage(report: AutofixReport): string {
  const ids = report.fixed.map((f) => f.id).join(", ");
  const lines: string[] = [];
  lines.push(`fix: apply Boop review fixes (${ids || "none"})`);
  lines.push("");
  for (const f of report.fixed) {
    lines.push(`- ${f.id} (${f.path}:${f.line}): ${f.note || "(no note)"}`);
  }
  lines.push("");
  // The trailer is the trigger (BOOP-162 matches it on synchronize);
  // the second trailer is GitHub's generated-content policy.
  lines.push(AUTOFIX_TRAILER);
  lines.push("Generated with BoopPr");
  return lines.join("\n");
}

function renderBoundsReason(bounds: NonNullable<AutofixReport["bounds"]>): string {
  if (bounds.ok) return "";
  return bounds.violations
    .map((v) => JSON.stringify(v))
    .join("; ");
}

function appliedTable(fixed: readonly AutofixFixedEntry[]): string {
  const rows = fixed.map(
    (f) => `| ${f.id} | ${f.path}:${f.line} | ${f.note || "(no note)"} |`,
  );
  return ["| Finding | Location | What changed |", "|---|---|---|", ...rows].join("\n");
}

// postFixSummaryComment posts the fix summary — deliberately NOT
// matching the summary-comment pattern and carrying no head-sha or
// checkpoint marker, so the auto re-review's PR_PREVIOUS_HEAD_SHA
// resolves to the original review's sha and the re-review's delta is
// exactly the fix diff.
//
// It DOES carry this run's review-id marker (additive): a resumed pod
// that already passed the fix stage has no in-memory comment id, so
// cleanup needs the marker to spare the current run's fix comments.
// The run id is derived from the Job name, so the dead pod's marker
// and the resumed pod's marker agree. The review-id marker cannot
// move the delta — the delta readers key on the header regex and the
// head-sha marker, neither of which this comment matches.
function withReviewIdMarker(ctx: Ctx, body: string): string {
  return ctx.reviewId
    ? `${body}\n\n${renderReviewIdMarker(ctx.reviewId)}`
    : body;
}

async function postFixSummaryComment(
  ctx: Ctx,
  deps: Deps,
  octokit: OctokitLike | null | undefined,
  report: AutofixReport,
): Promise<number | null> {
  if (!octokit || typeof octokit.rest?.issues?.createComment !== "function") return null;
  const body = withReviewIdMarker(
    ctx,
    [
      `## 🐾 Boop applied ${report.fixed.length} fix${report.fixed.length === 1 ? "" : "es"}`,
      "",
      `Commit \`${(report.commitSha || "").slice(0, 12)}\` pushed to \`${report.headRef}\`.`,
      "",
      appliedTable(report.fixed),
      "",
      "This push triggers an automatic re-review whose delta is exactly this fix.",
    ].join("\n"),
  );
  // The delta contract, asserted in code: the fix summary must carry
  // no head-sha and no checkpoint marker — either one would make a
  // summary reader resolve this comment as the review of the FIX
  // commit, and the auto re-review's delta would be empty. The
  // review-id marker is the one marker allowed here (cleanup
  // identity); a violation is a bug, not a runtime condition.
  if (
    body.includes(HEAD_SHA_MARKER_PREFIX) ||
    body.includes(CHECKPOINT_MARKER_PREFIX)
  ) {
    throw new Error("fix-summary comment must not carry a head-sha or checkpoint marker");
  }
  try {
    const { data: created } = await octokit.rest.issues.createComment({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      issue_number: Number(ctx.prNumber),
      body,
    });
    return created?.id ?? null;
  } catch (err) {
    deps.errlog("autofix", "fix-summary comment failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

// The one comment shape for the three skip reasons (BOOP-161's
// table): race, over-bounds, permission.
async function postSkipComment(
  ctx: Ctx,
  deps: Deps,
  octokit: OctokitLike | null | undefined,
  reason: string,
): Promise<number | null> {
  if (!octokit || typeof octokit.rest?.issues?.createComment !== "function") return null;
  const body = withReviewIdMarker(ctx, `## 🐾 Boop skipped the auto-fix\n\n${reason}\n`);
  try {
    const { data: created } = await octokit.rest.issues.createComment({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      issue_number: Number(ctx.prNumber),
      body,
    });
    return created?.id ?? null;
  } catch (err) {
    deps.errlog("autofix", "skip comment failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

export function renderSkipReason(kind: "race" | "bounds" | "permission", detail: string): string {
  switch (kind) {
    case "race":
      return "The branch moved while the fixer worked, so the push did not land. `@BoopPr review` restarts the chain.";
    case "permission":
      return "The App cannot push yet (Contents write is not enabled on this installation). The fixes verified clean but were not applied.";
    case "bounds":
      return `The fix diff exceeded the auto-fix bounds: ${detail}`;
  }
}

/**
 * Ship the bounded working tree (BOOP-161). Called by the fix stage
 * only after the loop ran; every exit path leaves a clean tree and
 * the run's status untouched.
 */
export async function shipAutoFix(
  ctx: Ctx,
  deps: Deps,
  state: State,
  report: AutofixReport,
): Promise<void> {
  // Every comment this pass posts is recorded on state so the
  // cleanup stage can exclude it from "prior artifact" retirement in
  // this pod. The review-id marker is the second handle: a resumed
  // pod has no in-memory ids, and the marker survives on the comment
  // (the run id is stable across pods — it is derived from the Job
  // name, not minted per pod).
  const recordCommentId = (id: number | null): void => {
    if (!id) return;
    state.fixCommentIds = [...(state.fixCommentIds || []), id];
  };
  const repoDir = deps.paths.repoDir;
  const octokit = state.octokit;

  // Local-review mode: the local CLI is the unmetered personal
  // reviewer; nothing it produces ships anywhere.
  if (ctx.localReview) {
    report.skip = { kind: "local", reason: "local review mode; nothing ships" };
    deps.log("autofix", report.skip.reason);
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }

  // Unverified tree (suite failed / the agent never named a
  // verification command): silence — the review already spoke, and
  // an unverifiable diff is exactly what must not ship.
  if (!report.verified) {
    report.skip = {
      kind: "unverified",
      reason: report.testFailed ? "the suite failed on the final tree" : "the fixer named no verification command",
    };
    deps.log("autofix", `not shipping: ${report.skip.reason}`);
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }

  // Over-bounds: skip comment with the structured cap reason, then
  // discard — a runaway fix attempt degrades into a comment, not a
  // surprise diff.
  if (!report.bounds || !report.bounds.ok) {
    const reason = renderSkipReason("bounds", renderBoundsReason(report.bounds ?? { ok: true, files: 0, changedLines: 0 }));
    report.skip = { kind: "bounds", reason };
    recordCommentId(await postSkipComment(ctx, deps, octokit, reason));
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }

  const head = await resolveHeadRef(ctx, octokit);
  if (head === null) {
    deps.errlog("autofix", "could not resolve the PR head branch; not shipping", {});
    report.skip = { kind: "unverified", reason: "head branch unresolved" };
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }
  if (head.repository !== "same") {
    if (head.repository === "fork") {
      // Fork PRs: the fix push would land on the base repository's
      // same-named branch instead of the PR's fork branch, which is
      // never what the run intended — and the repository-scoped token
      // cannot push to the fork anyway. The terminal status fix row
      // shows this reason; no comment is posted (forks are a normal
      // outcome, not an error).
      deps.log("autofix", "fork PR: the fix push targets the PR's head repository; not shipping", {
        head_repository: head.headRepository,
      });
      report.skip = { kind: "unverified", reason: "fork_pr: the fix push targets the PR's head repository; not shipping" };
      await discardWorkingTree(deps, ctx, repoDir, false);
      return;
    }
    // Unresolvable head repository (e.g. the source repository was
    // deleted — GitHub returns head.repo: null): the push target is
    // unknown, so refuse to ship rather than assume the base
    // repository. Fail closed, the same posture as an unverifiable
    // tree.
    deps.errlog("autofix", "could not determine the PR's head repository; not shipping", {
      head_repository: head.headRepository,
    });
    report.skip = { kind: "unverified", reason: "head_repository_unresolvable: the PR's head repository could not be determined; not shipping" };
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }
  const headRef = head.ref;
  let refspec: string;
  try {
    refspec = fixPushRefspec(headRef);
  } catch (err) {
    deps.errlog("autofix", "declared branch is not a safe branch name; not shipping", {
      branch: headRef,
      err: String(err instanceof Error ? err.message : err),
    });
    report.skip = { kind: "unverified", reason: "declared branch is not a safe branch name" };
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }
  report.headRef = headRef;

  // Stage everything, then re-check the bounds on the staged set —
  // the authoritative count the commit would carry.
  await shipGit(deps, ctx, repoDir, ["add", "-A"]);
  const numstatOut = await shipGit(deps, ctx, repoDir, ["diff", "--staged", "--numstat"]);
  const staged: Numstat[] = [];
  for (const line of (numstatOut ?? "").split("\n")) {
    if (line.trim() === "") continue;
    const [a, d, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path) continue;
    staged.push({
      path,
      added: a === "-" || a === undefined ? 0 : Number(a) || 0,
      deleted: d === "-" || d === undefined ? 0 : Number(d) || 0,
    });
  }
  if (staged.length === 0) {
    // Zero-diff: the agent changed nothing. No commit, no comment —
    // silence is correct.
    deps.log("autofix", "zero diff after staging; nothing ships");
    report.skip = { kind: "unverified", reason: "zero diff" };
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }
  const stagedBounds = enforceDiffBounds(staged, {
    maxFiles: ctx.autofixMaxFiles,
    maxLines: ctx.autofixMaxLines,
  });
  if (!stagedBounds.ok) {
    const reason = renderSkipReason("bounds", renderBoundsReason(stagedBounds));
    report.skip = { kind: "bounds", reason };
    recordCommentId(await postSkipComment(ctx, deps, octokit, reason));
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }

  const message = buildFixCommitMessage(report);
  const committed = await shipGit(
    deps,
    ctx,
    repoDir,
    [
      "-c", `user.name=${BOT_NAME}`,
      "-c", `user.email=${BOT_EMAIL}`,
      "commit", "-m", message,
    ],
  );
  if (committed === null) {
    deps.errlog("autofix", "commit failed; not shipping", {});
    report.skip = { kind: "unverified", reason: "commit failed" };
    await discardWorkingTree(deps, ctx, repoDir, false);
    return;
  }
  const sha = (await shipGit(deps, ctx, repoDir, ["rev-parse", "HEAD"]))?.trim() ?? "";

  const pushFailure = await shipPush(deps, ctx, repoDir, refspec);
  if (pushFailure !== null) {
    if (pushFailure.kind === "race" || pushFailure.kind === "permission") {
      const reason = renderSkipReason(pushFailure.kind, "");
      report.skip = { kind: pushFailure.kind, reason };
      deps.log("autofix", `push skipped: ${pushFailure.kind}`, { detail: pushFailure.detail.slice(0, 500) });
      recordCommentId(await postSkipComment(ctx, deps, octokit, reason));
    } else {
      deps.errlog("autofix", "push failed; not posting a skip comment", {
        detail: pushFailure.detail.slice(0, 500),
      });
      report.skip = { kind: "unverified", reason: "push failed" };
    }
    // Undo the local commit so the PVC's tree stays clean.
    await discardWorkingTree(deps, ctx, repoDir, true);
    return;
  }

  report.commitSha = sha;
  report.pushed = true;
  deps.log("autofix", "fix commit pushed", {
    sha: sha.slice(0, 12),
    headRef,
    files: staged.length,
    changedLines: stagedBounds.changedLines,
    fixed: report.fixed.length,
  });
  recordCommentId(await postFixSummaryComment(ctx, deps, octokit, report));
}
