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

import type { Ctx, Deps, FetchLike, State } from "../types.ts";
import { postWithRetry, runUrl } from "./dashboard.ts";

// The read is on the critical path of a review, so it is bounded the
// same way the other receiver reads are: a short timeout, a couple of
// attempts, and no unbounded wait.
const READ_TIMEOUT_MS = 5000;
const READ_ATTEMPTS = 2;

/**
 * DurableWriteOutcome is the three-way result of a durable write.
 *
 * "written" — the receiver has the state.
 * "failed" — the receiver was asked and did not take the state. The
 *   store is not holding the run's state, so the caller falls back to
 *   the status comment.
 * "unconfigured" — there is no store to write to. Nothing failed, so
 *   the caller must not demote a store that was never there.
 */
export type DurableWriteOutcome = "written" | "failed" | "unconfigured";

/**
 * DurableStageState is the durable state on the wire.
 *
 * The runner's own `State` spells the attempt counts `stageAttempts`
 * and the wire spells them `attempts`. Keeping the two apart is
 * deliberate: a caller that passed the wrong one would typecheck and
 * silently drop the retry budget.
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
  /**
   * #1005: the review attempt that produced this state. The receiver
   * tags the append-only stage event with it. Optional so a legacy caller
   * (and the BOOP-370 suites) keep sending the original shape.
   */
  attempt?: number;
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

/**
 * verdictKey is the key a stage's verdict is booked under: the macro
 * stage's own id for a macro stage, the host's key for a sub-stage.
 *
 * The host is null for a macro stage. A null says which kind of stage
 * this is; an empty string would say "the scope happens to be empty",
 * which reads the same as a sub-stage that lost its host.
 */
export function verdictKey(stage: string, macroId: string | null): string {
  return macroId === null ? stage : stageKey(macroId, stage);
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
  if (!ctx.dashboardUrl || !ctx.dashboardToken) {
    return null;
  }
  const url = runUrl(ctx, "stage-state");
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), READ_TIMEOUT_MS);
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
 * A failed write is logged and reported, never thrown. The review
 * must not fail because a state write did not land — the
 * status-comment mirror still carries the state, and the next stage's
 * write carries it again.
 *
 * The answer is three-way: "failed" means the store is not holding
 * the state and the caller falls back to the comment; "unconfigured"
 * means there was no store to write to, so nothing was lost and
 * nothing is demoted. A caller that reads it as a boolean gets it
 * wrong: all three answers are truthy.
 */
export async function persistDurableStageState(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  state: DurableStageState,
): Promise<DurableWriteOutcome> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) {
    return "unconfigured";
  }
  const body = JSON.stringify({
    passed: state.passed || [],
    sub: state.sub || {},
    ...(state.attempts && Object.keys(state.attempts).length > 0
      ? { attempts: state.attempts }
      : {}),
    ...(typeof state.attempt === "number" && state.attempt > 0
      ? { attempt: state.attempt }
      : {}),
  });
  // A 202 means the receiver has not persisted the run row yet, so
  // the write did not land. It must not count as a committed write.
  const written = await postWithRetry(
    runUrl(ctx, "stage-state"),
    body,
    ctx.dashboardToken,
    deps,
    "state",
    { requiresCommittedWrite: true },
  );
  return written ? "written" : "failed";
}


/**
 * DurableWriteResult is what a durable write did.
 *
 * `outcome` is the write's three-way answer. `budgetNotPersisted`
 * says the attempt count did not reach the store, so the budget
 * lives in this pod's memory alone: a pod death would reset it.
 */
export type DurableWriteResult = {
  outcome: DurableWriteOutcome;
  budgetNotPersisted: boolean;
};

/**
 * writeDurableStageState writes the run's stage state and owns what a
 * failed write means.
 *
 * Both writers of the durable state — the pass-time write in
 * `index.ts` and the attempt spend in the workflow — go through here,
 * so a new durable field is one edit, the failed-write policy is in
 * one place, and the outcome is read in one place.
 *
 * The parameter is the state the write reads, picked from the runner's
 * own `State`: a renamed field or a new one is a compile error here
 * rather than a payload that quietly carries the old map.
 */
export async function writeDurableStageState(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  // The state the write reads. The members are required, so a
  // caller that passes an empty object is a compile error rather
  // than a write of three empty maps.
  state: {
    passed: string[];
    sub: Record<string, string[]>;
    stageAttempts: Record<string, number>;
    attempt?: number;
  },
): Promise<DurableWriteResult> {
  const outcome = await persistDurableStageState(ctx, deps, {
    passed: state.passed,
    sub: state.sub,
    attempts: state.stageAttempts,
    ...(typeof state.attempt === "number" && state.attempt > 0
      ? { attempt: state.attempt }
      : {}),
  });
  if (outcome === "failed") {
    // The write did not land. The count is in this pod's memory and
    // nowhere else, so a pod that dies now hands the next one a
    // fresh budget. That is the write's own fact, not the unreadable
    // store's: the unreadable store sets `retryBudgetDegraded`, and
    // the two mean different things to an operator.
    (deps.errlog || deps.log)(
      "budget",
      "the retry budget could not be persisted; a pod death would reset it",
      { run: ctx.jobName },
    );
  }
  return {
    outcome,
    // The caller records it: the flag is the run's own state, and
    // the writer only reads the state it is given.
    budgetNotPersisted: outcome === "failed",
  };
}
