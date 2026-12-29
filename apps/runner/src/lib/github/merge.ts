// BOOP-574 (#1084, round-1 B2): the foreman's merge client, lifted
// next to head.ts so the pull-request head has exactly one
// definition in the runner.
//
// The head read reuses fetchCurrentPRHead (octokit, hex-validated,
// null on any failure) instead of a second fetch-based reader with
// divergent semantics. Callers that need a loud failure map null to
// an explicit throw (merge below); callers that can tolerate a
// missing head (the foreman's iterate path) use readCurrentPRHead
// and log the null themselves. The merge call itself stays a direct
// REST PUT with the per-Job token, the coding ship stage's
// precedent, because OctokitLike carries pulls.get but no merge.
import { fetchCurrentPRHead } from "./head.ts";
import { makeOctokit } from "./auth.ts";
import { stripTrailingChars } from "../strings.ts";
import type { Deps, FetchLike, OctokitLike } from "../../types.ts";

export type MergePullRequestDeps = {
  fetchImpl?: FetchLike;
  log?: Deps["log"];
  errlog?: Deps["errlog"];
  githubToken?: string;
  githubBaseUrl?: string;
  getOctokit?: Deps["getOctokit"];
  makeOctokit?: (token: string) => OctokitLike;
};

export type MergePullRequestOutcome =
  | { outcome: "merged"; mergeCommitSha: string }
  | { outcome: "merge_refused_by_branch_protection" }
  | { outcome: "stale_head"; currentHeadSha: string };

function resolveOctokit(deps: MergePullRequestDeps): OctokitLike | null {
  const injected = deps.getOctokit?.() ?? null;
  if (injected) return injected;
  const token = deps.githubToken ?? "";
  if (!token) return null;
  return (deps.makeOctokit ?? makeOctokit)(token);
}

/**
 * Read a pull request's current head SHA through the one shared
 * definition (fetchCurrentPRHead). Returns null when the head cannot
 * be read or is not a valid SHA; callers decide whether that is loud
 * (merge) or logged-and-tolerated (iterate fallback).
 */
export async function readCurrentPRHead(
  deps: MergePullRequestDeps,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string | null> {
  const octokit = resolveOctokit(deps);
  return fetchCurrentPRHead(
    { prOwner: owner, prRepo: repo, prNumber: String(prNumber) },
    {
      getOctokit: () => octokit,
      log: deps.log ?? (() => {}),
    },
  );
}

/**
 * Merge one pull request (trust envelope decision 1): the recorded
 * proposal is a direct REST merge call with the merge-commit method,
 * no admin bypass, only while the PR head still equals the reviewed
 * head. A stale head is not an attempt; a protection refusal (HTTP
 * 405) is the distinct outcome of decision 2; an unreadable head
 * throws — merging on an unvalidated head read is never silent.
 */
export async function mergePullRequest(
  deps: MergePullRequestDeps,
  req: {
    owner: string;
    repo: string;
    prNumber: number;
    reviewedHeadSha: string;
  },
): Promise<MergePullRequestOutcome> {
  const token = deps.githubToken ?? "";
  if (!token) {
    throw new Error("no GitHub token available to merge the pull request");
  }
  const fetchImpl =
    deps.fetchImpl ?? (fetch as unknown as FetchLike);
  const currentHeadSha = await readCurrentPRHead(
    deps,
    req.owner,
    req.repo,
    req.prNumber,
  );
  if (!currentHeadSha) {
    throw new Error(
      `could not read the current head of pull request ${req.prNumber}; refusing to merge unvalidated`,
    );
  }
  if (currentHeadSha !== req.reviewedHeadSha) {
    return { outcome: "stale_head", currentHeadSha };
  }
  const base = stripTrailingChars(deps.githubBaseUrl || "https://api.github.com", "/");
  const res = await fetchImpl(
    `${base}/repos/${req.owner}/${req.repo}/pulls/${req.prNumber}/merge`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ merge_method: "merge" }),
    },
  );
  const text = await res.text();
  if (res.status === 405) {
    return { outcome: "merge_refused_by_branch_protection" };
  }
  if (res.status >= 300) {
    throw new Error(
      `merging pull request ${req.prNumber} failed (${res.status}): ${text.slice(0, 500)}`,
    );
  }
  let sha = "";
  try {
    sha = (JSON.parse(text) as { sha?: unknown }).sha as string;
  } catch {
    sha = "";
  }
  if (typeof sha !== "string" || !sha) {
    throw new Error(`merge response for pull request ${req.prNumber} carried no sha`);
  }
  return { outcome: "merged", mergeCommitSha: sha };
}
