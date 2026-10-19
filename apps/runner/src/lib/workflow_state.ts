// Durable workflow stage state (BOOP-370).
//
// The runner's staged review keeps a list of the stages that already
// passed. That list used to live only in the GitHub status comment,
// in a hidden `<!-- boop-state: ... -->` marker. A status-comment
// PATCH is best-effort — the runner swallows a failed PATCH — so a
// pod death between two PATCHes lost the state of the stages that
// already passed, and the next pod repeated work the run had already
// paid for.
//
// The receiver keeps the same state in Postgres (the run_stage_state
// table). This module is the runner's half of that pair:
//
//   - fetchDurableStageState reads the state back on start;
//   - persistDurableStageState writes it after every stage passes.
//
// The shape is the status marker's shape — {passed, sub} — so the two
// can be compared or merged without a translation step, and the
// fallback path is a straight swap of one source for another.
//
// The status comment stays the user-visible mirror. The runner still
// writes the marker, and still reads it when the durable store cannot
// be reached — the store is the source of truth, the comment is the
// fallback. The contract is in docs/workflow-contract.md (clause C4).

import { setTimeout as sleep } from "node:timers/promises";
import type { Ctx, Deps, FetchLike } from "../types.ts";

// The read and the write are on the critical path of a review, so
// they are bounded the same way the other receiver calls are: a
// short timeout, a few attempts, and no unbounded wait.
const STATE_TIMEOUT_MS = 5000;
const STATE_WRITE_ATTEMPTS = 3;
const STATE_READ_ATTEMPTS = 2;

/**
 * DurableStageState is the runner's view of the durable state.
 *
 * `passed` holds the macro stages that passed, `sub` holds the
 * sub-stages that passed keyed by their macro stage.
 *
 * `attempts` holds the retry budget each stage has already spent,
 * keyed by "stage" for a macro stage and "macro/stage" for a
 * sub-stage. BOOP-373 reads it so a pod death between two attempts
 * cannot reset the budget.
 */
export type DurableStageState = {
  passed: string[];
  sub: Record<string, string[]>;
  attempts: Record<string, number>;
};

type StageStateRow = {
  scope?: string;
  stage?: string;
  status?: string;
  attempts?: number;
};

type StageStateResponse = {
  run_id?: string;
  state?: StageStateRow[];
};

/**
 * stageKey is the key a stage is addressed by in the attempts map:
 * the bare id for a macro stage, "macro/stage" for a sub-stage.
 */
export function stageKey(scope: string, stage: string): string {
  return scope ? `${scope}/${stage}` : stage;
}

function stateUrl(ctx: Ctx, suffix: string): string {
  const name = ctx.jobName || "";
  return `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(name)}/${suffix}`;
}

/**
 * fetchDurableStageState reads the durable state of this run.
 *
 * Returns null when the durable store could not be reached — the
 * caller then falls back to the status comment. Returns an empty
 * state when the store answered and the run has no rows yet: that is
 * a real answer, and it must not trigger the fallback. The two cases
 * are different, and collapsing them is how a run ends up trusting a
 * stale comment over the store.
 */
export async function fetchDurableStageState(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
): Promise<DurableStageState | null> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) {
    return null;
  }
  const url = stateUrl(ctx, "stage-state");
  for (let attempt = 0; attempt < STATE_READ_ATTEMPTS; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), STATE_TIMEOUT_MS);
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-BOOP-Runner-Token": ctx.dashboardToken,
        },
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.status === 200) {
        const parsed = parseStateResponse(await res.text());
        if (parsed) return parsed;
        (deps.errlog || deps.log)("state", "durable state read: malformed body", { url });
        return null;
      }
      if (res.status === 401) {
        (deps.errlog || deps.log)(
          "state",
          "durable state read rejected: check BOOP_DASHBOARD_TOKEN matches the receiver's secret",
          { url, status: res.status },
        );
        return null;
      }
      (deps.errlog || deps.log)("state", "durable state read failed", {
        url,
        status: res.status,
        attempt,
      });
    } catch (err) {
      (deps.errlog || deps.log)("state", "durable state read error", {
        url,
        err: String(err instanceof Error ? err.message : err),
        attempt,
      });
    }
    if (attempt < STATE_READ_ATTEMPTS - 1) {
      await sleep(200 * (attempt + 1));
    }
  }
  return null;
}

function parseStateResponse(text: string): DurableStageState | null {
  let parsed: StageStateResponse;
  try {
    parsed = JSON.parse(text) as StageStateResponse;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.state)) {
    return null;
  }
  const state: DurableStageState = { passed: [], sub: {}, attempts: {} };
  for (const row of parsed.state) {
    if (!row || typeof row.stage !== "string" || row.stage === "") continue;
    const scope = typeof row.scope === "string" ? row.scope : "";
    const attempts = typeof row.attempts === "number" ? row.attempts : 0;
    if (attempts > 0) {
      state.attempts[stageKey(scope, row.stage)] = attempts;
    }
    if (row.status !== "passed") continue;
    if (scope) {
      const list = state.sub[scope] || [];
      if (!list.includes(row.stage)) list.push(row.stage);
      state.sub[scope] = list;
    } else if (!state.passed.includes(row.stage)) {
      state.passed.push(row.stage);
    }
  }
  return state;
}

/**
 * persistDurableStageState writes the run's whole stage state.
 *
 * The write is awaited: the point of the durable store is that the
 * state is committed before the runner moves on, so a pod death
 * between two stages costs the run the stage that was in flight and
 * nothing more.
 *
 * A failed write is logged and reported as false, never thrown. The
 * review must not fail because a state write did not land — the
 * status-comment mirror still carries the state, and the next stage's
 * write carries it again.
 */
export async function persistDurableStageState(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  state: DurableStageState,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) {
    return false;
  }
  const url = stateUrl(ctx, "stage-state");
  const body = JSON.stringify({
    passed: state.passed || [],
    sub: state.sub || {},
    ...(state.attempts && Object.keys(state.attempts).length > 0
      ? { attempts: state.attempts }
      : {}),
  });
  for (let attempt = 0; attempt < STATE_WRITE_ATTEMPTS; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), STATE_TIMEOUT_MS);
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-BOOP-Runner-Token": ctx.dashboardToken,
        },
        body,
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.status >= 200 && res.status < 300) return true;
      if (res.status === 401) {
        (deps.errlog || deps.log)(
          "state",
          "durable state write rejected: check BOOP_DASHBOARD_TOKEN matches the receiver's secret",
          { url, status: res.status },
        );
        return false;
      }
      (deps.errlog || deps.log)("state", "durable state write failed", {
        url,
        status: res.status,
        attempt,
      });
    } catch (err) {
      (deps.errlog || deps.log)("state", "durable state write error", {
        url,
        err: String(err instanceof Error ? err.message : err),
        attempt,
      });
    }
    if (attempt < STATE_WRITE_ATTEMPTS - 1) {
      await sleep(200 * (attempt + 1));
    }
  }
  (deps.errlog || deps.log)("state", "durable state write exhausted retries", { url });
  return false;
}
