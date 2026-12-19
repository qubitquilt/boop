// #1367: stack-vector stamp parsing and pre-post head-SHA verification.
//
// The receiver stamps BOOP_STACK_VECTOR_JSON on every stacked PR review Job
// (ordered ancestor head SHAs + root base SHA) and BOOP_STACK_ANCESTOR_DELTA_JSON
// when a descendant review is re-enqueued after an ancestor synchronize.
//
// Before posting the review summary and inline comments, the runner re-reads
// each ancestor PR's current head SHA from GitHub (`pulls.get`). If any
// ancestor moved mid-flight, the runner retries once inside the run deadline;
// if the base still moved or the deadline is reached, it posts nothing and
// reports clearly that the run computed against a moved base.
//
// Non-stacked PRs (stackVector == null) make zero extra GitHub API calls.

import { remainingBudgetMs } from "./budget.ts";
import type { Ctx, Deps, OctokitLike, State } from "../types.ts";

// Lowercase hex SHA, 7 to 64 chars (short SHAs plus full 40-char SHA-1 and
// 64-char SHA-256). Mirrors safeShaRegex and receiver stackVectorSHARe.
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/;

/** Minimum remaining wall-clock budget (ms) required to attempt the single retry. */
export const STACK_VECTOR_RETRY_MIN_BUDGET_MS = 5_000;
/** Default backoff before the single pre-post retry (ms). */
export const STACK_VECTOR_RETRY_DELAY_MS = 1_500;

export type StackVectorRung = {
  number: number;
  head_sha: string;
  head_ref?: string;
  base_ref?: string;
};

export type StackVector = {
  root_base_ref?: string;
  root_base_sha?: string;
  rungs: StackVectorRung[];
};

export type StackAncestorDelta = {
  ancestor_pr: number;
  before_sha: string;
  after_sha: string;
};

export type MovedStackAncestor = {
  number: number;
  expected: string;
  actual: string;
  error?: string;
};

export type StackVectorCheckResult =
  | {
      ok: true;
      checked: number;
      attempts: number;
    }
  | {
      ok: false;
      reason: "stack_vector_moved" | "stack_vector_deadline_reached";
      moved: MovedStackAncestor[];
      attempts: number;
    };

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/**
 * parseStackVector parses BOOP_STACK_VECTOR_JSON once at config load.
 * Returns null for absent, blank, or malformed stamps (non-stacked PRs).
 */
export function parseStackVector(
  raw: string | undefined | null,
): StackVector | null {
  if (raw == null || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.rungs) || obj.rungs.length === 0) return null;
  const rungs: StackVectorRung[] = [];
  for (const item of obj.rungs) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const r = item as Record<string, unknown>;
    if (!isPositiveInt(r.number)) return null;
    if (typeof r.head_sha !== "string" || !r.head_sha.trim()) return null;
    const rung: StackVectorRung = {
      number: r.number,
      head_sha: r.head_sha.trim(),
    };
    if (typeof r.head_ref === "string" && r.head_ref.trim()) {
      rung.head_ref = r.head_ref.trim();
    }
    if (typeof r.base_ref === "string" && r.base_ref.trim()) {
      rung.base_ref = r.base_ref.trim();
    }
    rungs.push(rung);
  }
  const out: StackVector = { rungs };
  if (typeof obj.root_base_ref === "string" && obj.root_base_ref.trim()) {
    out.root_base_ref = obj.root_base_ref.trim();
  }
  if (typeof obj.root_base_sha === "string" && obj.root_base_sha.trim()) {
    out.root_base_sha = obj.root_base_sha.trim();
  }
  return out;
}

/**
 * parseStackAncestorDelta parses BOOP_STACK_ANCESTOR_DELTA_JSON once at config load.
 * Returns null when absent, blank, or malformed.
 */
export function parseStackAncestorDelta(
  raw: string | undefined | null,
): StackAncestorDelta | null {
  if (raw == null || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (!isPositiveInt(obj.ancestor_pr)) return null;
  if (
    typeof obj.before_sha !== "string" ||
    !HEX_SHA_RE.test(obj.before_sha) ||
    typeof obj.after_sha !== "string" ||
    !HEX_SHA_RE.test(obj.after_sha)
  ) {
    return null;
  }
  return {
    ancestor_pr: obj.ancestor_pr,
    before_sha: obj.before_sha,
    after_sha: obj.after_sha,
  };
}

/**
 * renderStackAncestorDeltaLine returns a concise factual context line for
 * ancestor-synchronize follow-up runs, or "" when no ancestor delta is set.
 * Contains only validated PR number and hex SHAs (no untrusted user prose).
 */
export function renderStackAncestorDeltaLine(
  delta: StackAncestorDelta | null | undefined,
): string {
  if (!delta) return "";
  return `stack_ancestor_delta: ancestor PR #${delta.ancestor_pr} moved ${delta.before_sha.slice(0, 12)} -> ${delta.after_sha.slice(0, 12)} (focus on changes introduced by this ancestor delta)`;
}

/**
 * formatMovedAncestors renders a concise human-readable summary of moved
 * ancestor PRs for logs and status comments.
 */
export function formatMovedAncestors(moved: readonly MovedStackAncestor[]): string {
  return moved
    .map((m) =>
      m.error
        ? `#${m.number} (unreadable: ${m.error})`
        : `#${m.number} (${m.expected.slice(0, 7)} -> ${m.actual.slice(0, 7)})`,
    )
    .join(", ");
}

async function readMovedAncestors(
  octokit: OctokitLike,
  owner: string,
  repo: string,
  vector: StackVector,
): Promise<MovedStackAncestor[]> {
  const moved: MovedStackAncestor[] = [];
  if (!octokit.rest?.pulls?.get) {
    return moved;
  }
  for (const rung of vector.rungs) {
    try {
      const res = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: rung.number,
      });
      const head = (res as { data?: { head?: { sha?: unknown } } })?.data?.head;
      const actual = typeof head?.sha === "string" ? head.sha.trim() : "";
      if (!actual) {
        moved.push({
          number: rung.number,
          expected: rung.head_sha,
          actual: "<missing>",
          error: "missing head.sha",
        });
      } else if (actual !== rung.head_sha) {
        moved.push({
          number: rung.number,
          expected: rung.head_sha,
          actual,
        });
      }
    } catch (err) {
      moved.push({
        number: rung.number,
        expected: rung.head_sha,
        actual: "<error>",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return moved;
}

export type VerifyStackVectorOptions = {
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * verifyStackVectorBeforePost re-reads every ancestor PR's current head SHA
 * from GitHub right before posting the review summary and inline comments.
 *
 * - Non-stacked PRs (`!ctx.stackVector`) return `{ ok: true, checked: 0, attempts: 0 }`
 *   with ZERO GitHub API calls.
 * - Local-review runs skip live GitHub reads.
 * - If any ancestor's head SHA moved mid-flight, retries ONCE inside the run
 *   deadline (`state.runBudget`). If it still moved or the deadline is
 *   reached, returns `{ ok: false, ... }` so the caller posts nothing and
 *   reports that the run computed against a moved base.
 */
export async function verifyStackVectorBeforePost(
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "localReview" | "stackVector">,
  deps: Pick<Deps, "log">,
  state: Pick<State, "octokit" | "runBudget">,
  opts: VerifyStackVectorOptions = {},
): Promise<StackVectorCheckResult> {
  const vector = ctx.stackVector;
  if (!vector || vector.rungs.length === 0) {
    return { ok: true, checked: 0, attempts: 0 };
  }
  if (ctx.localReview === true || !state.octokit?.rest?.pulls?.get) {
    return { ok: true, checked: 0, attempts: 0 };
  }

  const firstMoved = await readMovedAncestors(
    state.octokit,
    ctx.prOwner,
    ctx.prRepo,
    vector,
  );
  if (firstMoved.length === 0) {
    return { ok: true, checked: vector.rungs.length, attempts: 1 };
  }

  const now = opts.nowMs ? opts.nowMs() : Date.now();
  const remaining = state.runBudget
    ? remainingBudgetMs(state.runBudget, now)
    : Number.POSITIVE_INFINITY;
  const delayMs = opts.retryDelayMs ?? STACK_VECTOR_RETRY_DELAY_MS;
  const minBudget = Math.max(STACK_VECTOR_RETRY_MIN_BUDGET_MS, delayMs);

  if (remaining < minBudget) {
    deps.log?.("summary", "stack vector moved and run deadline reached; skipping retry", {
      moved: firstMoved,
      remaining_ms: remaining,
    });
    return {
      ok: false,
      reason: "stack_vector_deadline_reached",
      moved: firstMoved,
      attempts: 1,
    };
  }

  deps.log?.("summary", "stack vector moved mid-flight; retrying head-SHA check once", {
    moved: firstMoved,
    retry_delay_ms: delayMs,
  });
  if (delayMs > 0) {
    await (opts.sleep ?? defaultSleep)(delayMs);
  }

  const secondMoved = await readMovedAncestors(
    state.octokit,
    ctx.prOwner,
    ctx.prRepo,
    vector,
  );
  if (secondMoved.length === 0) {
    return { ok: true, checked: vector.rungs.length, attempts: 2 };
  }

  return {
    ok: false,
    reason: "stack_vector_moved",
    moved: secondMoved,
    attempts: 2,
  };
}
