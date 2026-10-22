// BOOP-303: read the PR's current head at the end of a run.
//
// The run checks out the head SHA the receiver put on the Job. If the
// author pushes while the review is in flight, that newer commit is not
// in this run's diff. The terminal status POST carries this value as
// `latest_head_sha`, and the receiver turns it into one coalesced
// follow-up. A failure here is an observation, not a review failure:
// return null and let the webhook path's pending row cover the push.

import type { Ctx, Deps, OctokitLike } from "../../types.ts";

export async function fetchCurrentPRHead(
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prNumber">,
  deps: Pick<Deps, "getOctokit" | "log">,
): Promise<string | null> {
  const octokit: OctokitLike | null = deps.getOctokit?.() ?? null;
  if (!octokit?.rest?.pulls?.get) return null;
  try {
    const res = await octokit.rest.pulls.get({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      pull_number: Number(ctx.prNumber),
    });
    const head = (res as { data?: { head?: { sha?: unknown } } })?.data?.head;
    const sha = typeof head?.sha === "string" ? head.sha : "";
    return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
  } catch (err) {
    deps.log?.("github", "current head fetch failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}
