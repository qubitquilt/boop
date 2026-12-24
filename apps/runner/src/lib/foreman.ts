// BOOP-574 (#1084): the coding foreman's stage slices.
//
// The receiver-side durable foreman workflow owns the plan's position
// in time and submits one slice Job at a time; this module is what a
// slice Job runs. A dispatch slice confirms the plan carries enough
// context (machine-checkable, below), groups items by theme, and
// dispatches one coding runner per item through the dispatch path —
// it never builds a coding Job itself. An assess slice reads the
// persisted review verdict and the goal criteria the workflow
// stamped into its inputs, merges pull requests that pass both gates
// (trust envelope decision 4), halts on a branch-protection refusal
// (decision 2), and dispatches fix coders at review feedback
// otherwise (decision 1's loop). Every slice reports its outcome back
// so the workflow advances; the durable records, not the reports, are
// the truth it re-reads.

import { readFileSync } from "node:fs";

import {
  postForemanSliceResult,
  postMergeRecord,
  postStatus as postDashboardStatus,
} from "./dashboard.ts";
import { dispatchWorkflow } from "./workflow_dispatch.ts";
import type { Ctx, Deps, FetchLike } from "../types.ts";

export type ForemanSliceKind = "dispatch" | "assess";

export type ForemanSliceItem = {
  id: string;
  theme_id: string;
  ticket_id: string;
  title: string;
  branch: string;
  scope: string;
  definition_of_done: string;
  state: string;
  pr_number: number;
  pr_url: string;
};

export type ForemanSliceDimension = {
  met: boolean;
  score: number;
  threshold: number;
};

export type ForemanSliceVerdict = {
  outcome: string;
  ticket_completion: ForemanSliceDimension;
  code_correctness: ForemanSliceDimension;
};

export type ForemanSliceGoalCriterion = {
  dimension: string;
  threshold: number;
};

export type ForemanSliceAssessment = {
  item_id: string;
  pr_number: number;
  pr_url: string;
  reviewed_head_sha: string;
  verdict?: ForemanSliceVerdict | null;
};

export type ForemanSliceInput = {
  slice: string;
  plan_id: string;
  tenant_id: string;
  goal_id: string;
  owner: string;
  repo: string;
  base_ref: string;
  head_sha: string;
  plan_status: string;
  items: ForemanSliceItem[];
  failed_item_ids?: string[];
  assessments?: ForemanSliceAssessment[];
  goal_criteria?: ForemanSliceGoalCriterion[];
};

export type ForemanStageId =
  | "confirm-context"
  | "group-and-dispatch"
  | "assess-acceptance"
  | "merge-or-iterate"
  | "report-outcome";

export type ForemanStageRecord = {
  id: ForemanStageId;
  status: "running" | "passed" | "failed";
  deliverable: string;
  detail: string;
};

export type MergeRecordPayload = {
  plan_id: string;
  plan_item_id: string;
  goal_id?: string;
  owner: string;
  repo: string;
  pr_number: number;
  pr_url?: string;
  head_sha: string;
  merge_commit_sha?: string;
  verdict_outcome?: string;
  goal_thresholds_met: boolean;
  outcome: "merged" | "merge_refused_by_branch_protection";
};

export type ForemanSliceResultPayload = {
  plan_id: string;
  slice: string;
  outcome: string;
};

export type ForemanDeps = Pick<Deps, "fetchImpl" | "log" | "errlog"> & {
  githubToken?: string;
  githubBaseUrl?: string;
};

export type ForemanWorkflowResult = {
  stages: ForemanStageRecord[];
  slice: string;
  outcome: string;
  dispatched: string[];
};

function parseJsonEnv<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function loadForemanInputFromEnv(
  env: NodeJS.ProcessEnv,
): ForemanSliceInput {
  const slice = parseJsonEnv<ForemanSliceInput>(
    env.BOOP_FOREMAN_SLICE_JSON,
    {
      slice: "",
      plan_id: "",
      tenant_id: "",
      goal_id: "",
      owner: "",
      repo: "",
      base_ref: "",
      head_sha: "",
      plan_status: "",
      items: [],
    },
  );
  return {
    slice: (slice.slice || "").trim(),
    plan_id: (slice.plan_id || "").trim(),
    tenant_id: (slice.tenant_id || "").trim(),
    goal_id: (slice.goal_id || "").trim(),
    owner: (slice.owner || env.PR_OWNER || "").trim(),
    repo: (slice.repo || env.PR_REPO || "").trim(),
    base_ref: (slice.base_ref || env.PR_BASE_REF || "").trim(),
    head_sha: (slice.head_sha || "").trim(),
    plan_status: (slice.plan_status || "").trim(),
    items: Array.isArray(slice.items) ? slice.items : [],
    failed_item_ids: Array.isArray(slice.failed_item_ids)
      ? slice.failed_item_ids
      : [],
    assessments: Array.isArray(slice.assessments) ? slice.assessments : [],
    goal_criteria: Array.isArray(slice.goal_criteria)
      ? slice.goal_criteria
      : [],
  };
}

export type EnoughContextResult = {
  ok: boolean;
  reasons: string[];
};

/**
 * The machine-checkable enough-context gate (exit criterion 4): a
 * persisted, tenant-approved plan whose every item names a confirmed
 * theme (guaranteed at record time, re-checked here), a branch, a
 * scope, and a definition of done. Anything short refuses before a
 * single coder dispatches — judgement is the definition's, not a
 * stage's mood.
 */
export function confirmEnoughContext(
  input: ForemanSliceInput,
): EnoughContextResult {
  const reasons: string[] = [];
  if (!input.plan_id) reasons.push("plan id is missing");
  if (input.plan_status !== "approved" && input.plan_status !== "in_flight") {
    reasons.push(
      `plan status ${JSON.stringify(input.plan_status)} is not approved`,
    );
  }
  if (!input.owner || !input.repo) {
    reasons.push("repository coordinates are missing");
  }
  if (input.items.length === 0) {
    reasons.push("plan has no items");
  }
  for (const item of input.items) {
    if (!item.id) reasons.push("an item has no id");
    if (!item.theme_id?.trim()) {
      reasons.push(`item ${item.id || "?"} names no theme`);
    }
    if (!item.branch?.trim()) {
      reasons.push(`item ${item.id || "?"} names no branch`);
    }
    if (!item.scope?.trim()) {
      reasons.push(`item ${item.id || "?"} names no scope`);
    }
    if (!item.definition_of_done?.trim()) {
      reasons.push(`item ${item.id || "?"} names no definition of done`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export type ThemeGroup = {
  themeId: string;
  items: ForemanSliceItem[];
};

/** Group plan items by theme, preserving first-seen order. */
export function groupPlanByTheme(
  items: ForemanSliceItem[],
): ThemeGroup[] {
  const groups: ThemeGroup[] = [];
  const byTheme = new Map<string, ThemeGroup>();
  for (const item of items) {
    let group = byTheme.get(item.theme_id);
    if (!group) {
      group = { themeId: item.theme_id, items: [] };
      byTheme.set(item.theme_id, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export type AcceptanceResult = {
  mergeAllowed: boolean;
  reasons: string[];
};

/**
 * The merge gate (trust envelope decision 4): BOTH the review verdict
 * for the head is `met` AND every goal criterion's dimension scores
 * at or above its tenant threshold in that verdict. A dimension the
 * verdict does not score fails closed — unmeasured is not met.
 */
export function assessAcceptance(
  criteria: ForemanSliceGoalCriterion[],
  verdict: ForemanSliceVerdict | null | undefined,
): AcceptanceResult {
  if (!verdict) {
    return {
      mergeAllowed: false,
      reasons: ["no review verdict for the pull request head"],
    };
  }
  const reasons: string[] = [];
  if (verdict.outcome !== "met") {
    if (!verdict.ticket_completion.met) {
      reasons.push("ticket-completion verdict not met");
    }
    if (!verdict.code_correctness.met) {
      reasons.push("code-correctness verdict not met");
    }
    if (reasons.length === 0) {
      reasons.push(`review verdict outcome is ${verdict.outcome}`);
    }
    return { mergeAllowed: false, reasons };
  }
  const scores: Record<string, number> = {
    "ticket-completion": verdict.ticket_completion.score,
    "code-correctness": verdict.code_correctness.score,
  };
  for (const criterion of criteria) {
    const score = scores[criterion.dimension];
    if (score === undefined) {
      reasons.push(
        `goal criterion ${criterion.dimension} has no verdict score`,
      );
    } else if (score < criterion.threshold) {
      reasons.push(
        `goal criterion ${criterion.dimension} score ${score} below threshold ${criterion.threshold}`,
      );
    }
  }
  return { mergeAllowed: reasons.length === 0, reasons };
}

type DispatchOutcome =
  | { blocked: string }
  | { dispatchedRunID: string }
  | { failed: string };

async function dispatchCoder(
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: ForemanDeps,
  input: ForemanSliceInput,
  itemID: string,
  opts: { feedback?: string; headSha?: string },
): Promise<DispatchOutcome> {
  const result = await dispatchWorkflow(ctx, deps, {
    anchor_type: "ticket",
    anchor_ref: itemID,
    facet: "coding",
    workflow: "coding",
    owner: input.owner || undefined,
    repo: input.repo || undefined,
    head_sha: opts.headSha || input.head_sha || undefined,
    base_ref: input.base_ref || undefined,
    payload: {
      plan_id: input.plan_id,
      plan_item_id: itemID,
      ...(opts.feedback ? { feedback: opts.feedback } : {}),
    },
  });
  if (result.ok) return { dispatchedRunID: result.runId };
  if (result.kind === "forbidden") {
    return { blocked: result.code || result.kind };
  }
  return { failed: `${result.kind}: ${result.message}` };
}

export type MergePullRequestOutcome =
  | { outcome: "merged"; mergeCommitSha: string }
  | { outcome: "merge_refused_by_branch_protection" }
  | { outcome: "stale_head"; currentHeadSha: string };

async function fetchPullRequestHeadSha(
  deps: ForemanDeps,
  base: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  const token = deps.githubToken ?? "";
  const res = await deps.fetchImpl(`${base}/repos/${owner}/${repo}/pulls/${prNumber}`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
    },
  });
  if (res.status >= 300) {
    throw new Error(
      `reading pull request ${prNumber} failed (${res.status}): ${(await res.text()).slice(0, 500)}`,
    );
  }
  const parsed = JSON.parse(await res.text()) as { head?: { sha?: unknown } };
  const sha = parsed.head?.sha;
  if (typeof sha !== "string" || !sha) {
    throw new Error(`pull request ${prNumber} response carried no head sha`);
  }
  return sha;
}

/**
 * Merge one pull request (trust envelope decision 1): the recorded
 * proposal is a direct REST merge call with the merge-commit method,
 * no admin bypass, only while the PR head still equals the reviewed
 * head. A stale head is not an attempt; a protection refusal is the
 * distinct outcome of decision 2.
 */
export async function mergePullRequest(
  deps: ForemanDeps,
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
  const base = (deps.githubBaseUrl || "https://api.github.com").replace(/\/+$/, "");
  const currentHeadSha = await fetchPullRequestHeadSha(
    deps,
    base,
    req.owner,
    req.repo,
    req.prNumber,
  );
  if (currentHeadSha !== req.reviewedHeadSha) {
    return { outcome: "stale_head", currentHeadSha };
  }
  const res = await deps.fetchImpl(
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

export async function runForemanWorkflow(
  input: ForemanSliceInput,
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: ForemanDeps,
): Promise<ForemanWorkflowResult> {
  const stages: ForemanStageRecord[] = [];
  const dispatched: string[] = [];
  const effectiveDeps: ForemanDeps = {
    ...deps,
    fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
  };
  const log = effectiveDeps.log;
  const sliceKind = input.slice || "dispatch";

  const finish = async (
    outcome: string,
    stageId: ForemanStageId,
    stageStatus: "passed" | "failed",
    detail: string,
  ): Promise<ForemanWorkflowResult> => {
    stages.push({ id: stageId, status: stageStatus, deliverable: "slice-outcome", detail });
    stages.push({
      id: "report-outcome",
      status: stageStatus,
      deliverable: "slice-outcome",
      detail: `${sliceKind} slice outcome=${outcome}`,
    });
    await postForemanSliceResult(
      { plan_id: input.plan_id, slice: sliceKind, outcome },
      ctx as Ctx,
      effectiveDeps,
    );
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus(
        stageStatus === "passed" ? "succeeded" : "failed",
        ctx as Ctx,
        effectiveDeps,
        detail,
      );
    }
    return { stages, slice: sliceKind, outcome, dispatched };
  };

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("running", ctx as Ctx, effectiveDeps);
  }

  // Stage 1: confirm-context — the machine-checkable gate. Nothing
  // dispatches until it passes.
  const enough = confirmEnoughContext(input);
  if (!enough.ok) {
    log("confirm-context", enough.reasons.join("; "), {
      slice: sliceKind,
      plan_id: input.plan_id,
    });
    return finish(
      "no_context",
      "confirm-context",
      "failed",
      `insufficient context: ${enough.reasons.join("; ")}`,
    );
  }
  stages.push({
    id: "confirm-context",
    status: "passed",
    deliverable: "confirmed-context",
    detail: `plan ${input.plan_id} approved with ${input.items.length} item(s) across themes`,
  });

  if (sliceKind === "dispatch") {
    // Stage 2: group-and-dispatch — one coding runner per plan item
    // through the dispatch path.
    const groups = groupPlanByTheme(input.items);
    for (const group of groups) {
      for (const item of group.items) {
        const outcome = await dispatchCoder(ctx, effectiveDeps, input, item.id, {
          headSha: input.head_sha || undefined,
        });
        if ("blocked" in outcome) {
          return finish(
            `blocked:${outcome.blocked}`,
            "group-and-dispatch",
            "failed",
            `coder dispatch for item ${item.id} refused: ${outcome.blocked}`,
          );
        }
        if ("failed" in outcome) {
          return finish(
            "failed",
            "group-and-dispatch",
            "failed",
            `coder dispatch for item ${item.id} failed: ${outcome.failed}`,
          );
        }
        dispatched.push(outcome.dispatchedRunID);
      }
    }
    return finish(
      "dispatched",
      "group-and-dispatch",
      "passed",
      `dispatched ${dispatched.length} coding runner(s) across ${groups.length} theme(s)`,
    );
  }

  // Assess slice: retry coders that failed before opening a PR, then
  // judge each PR item: merge at both gates, or dispatch a fix coder
  // at the review feedback (decision 1's loop).
  stages.push({
    id: "assess-acceptance",
    status: "passed",
    deliverable: "acceptance-assessment",
    detail: `assessing ${(input.assessments ?? []).length} pull request(s) against verdict and goal thresholds`,
  });

  let anyIterating = false;
  const itemByID = new Map(input.items.map((i) => [i.id, i]));
  for (const itemID of input.failed_item_ids ?? []) {
    if (!itemByID.has(itemID)) continue;
    const outcome = await dispatchCoder(ctx, effectiveDeps, input, itemID, {
      feedback:
        "The previous coding run for this plan item failed before opening a pull request. Retry the item.",
      headSha: input.head_sha || undefined,
    });
    if ("blocked" in outcome) {
      return finish(
        `blocked:${outcome.blocked}`,
        "merge-or-iterate",
        "failed",
        `retry dispatch for item ${itemID} refused: ${outcome.blocked}`,
      );
    }
    if ("failed" in outcome) {
      return finish(
        "failed",
        "merge-or-iterate",
        "failed",
        `retry dispatch for item ${itemID} failed: ${outcome.failed}`,
      );
    }
    dispatched.push(outcome.dispatchedRunID);
    anyIterating = true;
  }

  for (const assessment of input.assessments ?? []) {
    const item = itemByID.get(assessment.item_id);
    const verdict = assessment.verdict ?? null;
    const acceptance = assessAcceptance(input.goal_criteria ?? [], verdict);
    if (!acceptance.mergeAllowed) {
      // Iterate: dispatch a fix coder at the feedback. The current
      // PR head varies the dispatch identity so the fix run is a new
      // Job, not a duplicate of the first coding run.
      let headSha = assessment.reviewed_head_sha || undefined;
      try {
        const base = (effectiveDeps.githubBaseUrl || "https://api.github.com").replace(/\/+$/, "");
        headSha =
          (await fetchPullRequestHeadSha(
            effectiveDeps,
            base,
            input.owner,
            input.repo,
            assessment.pr_number,
          )) || headSha;
      } catch {
        // Fall back to the reviewed head; the dispatch still varies
        // from the first round whenever the branch has moved.
      }
      const outcome = await dispatchCoder(
        ctx,
        effectiveDeps,
        input,
        assessment.item_id,
        { feedback: acceptance.reasons.join("; "), headSha },
      );
      if ("blocked" in outcome) {
        return finish(
          `blocked:${outcome.blocked}`,
          "merge-or-iterate",
          "failed",
          `fix dispatch for item ${assessment.item_id} refused: ${outcome.blocked}`,
        );
      }
      if ("failed" in outcome) {
        return finish(
          "failed",
          "merge-or-iterate",
          "failed",
          `fix dispatch for item ${assessment.item_id} failed: ${outcome.failed}`,
        );
      }
      dispatched.push(outcome.dispatchedRunID);
      anyIterating = true;
      log("merge-or-iterate", acceptance.reasons.join("; "), {
        item_id: assessment.item_id,
        pr_number: assessment.pr_number,
      });
      continue;
    }

    let mergeOutcome: MergePullRequestOutcome;
    try {
      mergeOutcome = await mergePullRequest(effectiveDeps, {
        owner: input.owner,
        repo: input.repo,
        prNumber: assessment.pr_number,
        reviewedHeadSha: assessment.reviewed_head_sha,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return finish(
        "failed",
        "merge-or-iterate",
        "failed",
        `merge attempt for item ${assessment.item_id} failed: ${msg}`,
      );
    }
    if (mergeOutcome.outcome === "stale_head") {
      // The head moved since the verdict: the verdict no longer
      // judges this code. The workflow re-parks for a fresh verdict.
      anyIterating = true;
      continue;
    }
    const recordPosted = await postMergeRecord(
      {
        plan_id: input.plan_id,
        plan_item_id: assessment.item_id,
        goal_id: input.goal_id || undefined,
        owner: input.owner,
        repo: input.repo,
        pr_number: assessment.pr_number,
        pr_url: assessment.pr_url || item?.pr_url || undefined,
        head_sha: assessment.reviewed_head_sha,
        merge_commit_sha:
          mergeOutcome.outcome === "merged" ? mergeOutcome.mergeCommitSha : undefined,
        verdict_outcome: verdict?.outcome,
        goal_thresholds_met: true,
        outcome: mergeOutcome.outcome,
      },
      ctx as Ctx,
      effectiveDeps,
    );
    if (!recordPosted) {
      return finish(
        "failed",
        "merge-or-iterate",
        "failed",
        `merge record for item ${assessment.item_id} was not persisted`,
      );
    }
    if (mergeOutcome.outcome === "merge_refused_by_branch_protection") {
      return finish(
        "halted",
        "merge-or-iterate",
        "failed",
        `branch protection refused the merge for item ${assessment.item_id}; plan halted`,
      );
    }
  }

  return finish(
    anyIterating ? "iterating" : "merged",
    "merge-or-iterate",
    "passed",
    anyIterating
      ? "dispatched fix coders; loop continues"
      : "all assessed pull requests merged at acceptance",
  );
}

export async function runForemanMode(
  env: NodeJS.ProcessEnv,
  deps: {
    fetchImpl?: FetchLike;
    log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    githubToken?: string;
    githubBaseUrl?: string;
  },
): Promise<ForemanWorkflowResult> {
  const input = loadForemanInputFromEnv(env);
  const ctx = {
    dashboardUrl: (env.BOOP_DASHBOARD_URL || "").replace(/(?<!\/)\/+$/, ""),
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
    jobName: env.BOOP_JOB_NAME || "",
  };
  let githubToken = deps.githubToken;
  if (githubToken === undefined && env.BOOP_GITHUB_TOKEN_PATH) {
    try {
      githubToken = readFileSync(env.BOOP_GITHUB_TOKEN_PATH, "utf8").trim();
    } catch {
      githubToken = "";
    }
  }
  return runForemanWorkflow(input, ctx, {
    fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
    log: deps.log,
    errlog: deps.errlog,
    githubToken,
    githubBaseUrl: deps.githubBaseUrl,
  });
}
