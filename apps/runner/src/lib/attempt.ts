// #1005: the immutable review attempt.
//
// A review attempt is one pipeline execution, bound to the input,
// configuration and code digests it may resume. The runner acquires the
// newest attempt before its first stage:
//
//   - the receiver creates attempt 1 when the run has none;
//   - it resumes a running attempt whose digests match;
//   - it records `digest_mismatch` and answers 409 when a digest changed.
//
// A 409 is the stop signal: this pod executes no further stage. Every
// other failure is a degraded store, not a refusal — the runner keeps the
// behavior it had and does not turn an unreachable receiver into a failed
// review. The freeze boundary binds the input digest through the same
// acquisition once the inputs have been resolved.
//
// The digests reuse the freeze manifest builders. The input digest is the
// canonical manifest with the capture timestamp removed, and the
// configuration digest covers the resolved configuration without the run
// coordinates, so two pods that capture the same inputs at different
// times agree. The code digest is the PR head SHA: a commit is already an
// immutable content address.

import { runUrl } from "./dashboard.ts";
import {
  attemptDigest,
  buildConfigurationManifest,
  buildInputManifest,
  configurationManifestDigest,
} from "./freeze.ts";
import { scopeDepsFrom, scopeForRun } from "./diff_scope.ts";
import type { Ctx, Deps, FetchLike, State } from "../types.ts";

const ATTEMPT_TIMEOUT_MS = 5000;
const ATTEMPT_ATTEMPTS = 2;

/** The statuses the receiver's attempt state machine accepts. */
export type AttemptStatus = "running" | "passed" | "failed" | "digest_mismatch";

/** The attempt a pod acquired or was refused. */
export type ReviewAttempt = {
  attempt: number;
  status: AttemptStatus;
  inputDigest: string;
  configurationDigest: string;
  codeDigest: string;
  resumed: boolean;
  // #1006: the attempt whose frozen inputs this execution re-used, the
  // source digests, and both attempts' provider/model values. Empty
  // fields mean the receiver did not supply them (a first attempt, or an
  // unreachable source read); the comparison declines rather than
  // inventing them.
  sourceRunID?: string;
  sourceAttempt?: number;
  sourceInputDigest?: string;
  sourceConfigurationDigest?: string;
  sourceCodeDigest?: string;
  sourceModel?: string;
  sourceProvider?: string;
  model?: string;
  provider?: string;
};

export type AttemptAcquisition =
  | { kind: "acquired"; attempt: ReviewAttempt }
  // The recorded attempt is present when the receiver's 409 body parsed.
  // The status code is the refusal either way: a body we cannot read must
  // not be read as permission to run.
  | { kind: "digest_mismatch"; attempt?: ReviewAttempt; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "unconfigured" };

type AttemptWire = {
  attempt?: unknown;
  status?: unknown;
  input_digest?: unknown;
  configuration_digest?: unknown;
  code_digest?: unknown;
  resumed?: unknown;
  mismatch?: unknown;
  source_run_id?: unknown;
  source_attempt?: unknown;
  source_input_digest?: unknown;
  source_configuration_digest?: unknown;
  source_code_digest?: unknown;
  source_model?: unknown;
  source_provider?: unknown;
  model?: unknown;
  provider?: unknown;
};

const STATUSES: readonly AttemptStatus[] = ["running", "passed", "failed", "digest_mismatch"];

function isAttemptStatus(value: unknown): value is AttemptStatus {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

/**
 * configurationDigest is the resolved-configuration manifest's stable
 * content address. A build failure is null, not a failed review: the
 * caller degrades to "no attempt" and keeps the pipeline running.
 */
export function configurationDigest(ctx: Ctx, deps: Deps): string | null {
  try {
    return configurationManifestDigest(buildConfigurationManifest(ctx, deps, "").manifest);
  } catch {
    return null;
  }
}

/** codeDigest is the PR head SHA, the immutable address of the code. */
export function codeDigest(ctx: Ctx): string {
  return ctx.prHeadSha ?? "";
}

/**
 * acquireReviewAttempt asks the receiver for the newest attempt.
 *
 * `inputDigest` is empty before the freeze boundary and set by the
 * freeze-time call. `configurationDigest`/`codeDigest` may be supplied to
 * re-use the values the first acquisition already computed.
 */
export async function acquireReviewAttempt(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  options: {
    inputDigest?: string;
    configurationDigest?: string;
    codeDigest?: string;
  } = {},
): Promise<AttemptAcquisition> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return { kind: "unconfigured" };
  const configuration = options.configurationDigest ?? configurationDigest(ctx, deps as Deps);
  const code = options.codeDigest ?? codeDigest(ctx);
  if (!configuration || !code) {
    (deps.errlog || deps.log)("attempt", "digest unavailable; running without an immutable attempt", {
      run: ctx.jobName,
      hasConfiguration: Boolean(configuration),
      hasCode: Boolean(code),
    });
    return { kind: "unavailable", reason: "digest unavailable" };
  }
  const url = runUrl(ctx, "attempts");
  const env = (deps as Deps).env ?? {};
  const body = JSON.stringify({
    ...(options.inputDigest ? { input_digest: options.inputDigest } : {}),
    configuration_digest: configuration,
    code_digest: code,
    // #1006: provider/model ride the attempt row so the A/B report can
    // name the variation without a second call-ledger read.
    ...(ctx.openrouterModel ? { model: ctx.openrouterModel } : {}),
    provider: env.BOOP_LLM_PROVIDER || "openrouter",
  });
  let lastReason = "attempt acquisition did not answer";
  for (let attempt = 0; attempt < ATTEMPT_ATTEMPTS; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ATTEMPT_TIMEOUT_MS);
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-BOOP-Runner-Token": ctx.dashboardToken,
        },
        body,
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.status === 200 || res.status === 409) {
        const text = await res.text();
        const parsed = parseAttemptWire(text);
        if (!parsed) {
          if (res.status === 409) {
            // A refusal is a refusal even when the body is unreadable.
            return {
              kind: "digest_mismatch",
              reason: "review attempt digests do not match the running attempt; refusing to resume",
            };
          }
          lastReason = "attempt response malformed";
          (deps.errlog || deps.log)("attempt", "attempt response malformed", { url, status: res.status });
          return { kind: "unavailable", reason: lastReason };
        }
        if (res.status === 409 || parsed.status === "digest_mismatch") {
          return {
            kind: "digest_mismatch",
            attempt: parsed.attempt,
            reason: mismatchReason(parsed, attemptWireMismatch(text)),
          };
        }
        return { kind: "acquired", attempt: parsed.attempt };
      }
      lastReason = `attempt acquisition answered ${res.status}`;
      if (res.status === 401 || res.status === 202 || res.status < 500) {
        (deps.errlog || deps.log)("attempt", lastReason, { url, status: res.status, attempt });
        return { kind: "unavailable", reason: lastReason };
      }
      (deps.errlog || deps.log)("attempt", "attempt acquisition failed", {
        url,
        status: res.status,
        attempt,
      });
    } catch (err) {
      lastReason = String(err instanceof Error ? err.message : err);
      (deps.errlog || deps.log)("attempt", "attempt acquisition error", { url, err: lastReason, attempt });
    }
  }
  return { kind: "unavailable", reason: lastReason };
}

function parseAttemptWire(text: string): { attempt: ReviewAttempt; status: AttemptStatus } | null {
  let parsed: AttemptWire;
  try {
    parsed = JSON.parse(text) as AttemptWire;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.attempt !== "number" || !Number.isInteger(parsed.attempt) || parsed.attempt < 1) {
    return null;
  }
  if (!isAttemptStatus(parsed.status)) return null;
  return {
    attempt: {
      attempt: parsed.attempt,
      status: parsed.status,
      inputDigest: typeof parsed.input_digest === "string" ? parsed.input_digest : "",
      configurationDigest: typeof parsed.configuration_digest === "string" ? parsed.configuration_digest : "",
      codeDigest: typeof parsed.code_digest === "string" ? parsed.code_digest : "",
      resumed: parsed.resumed === true,
      sourceRunID: typeof parsed.source_run_id === "string" ? parsed.source_run_id : "",
      sourceAttempt: typeof parsed.source_attempt === "number" ? parsed.source_attempt : 0,
      sourceInputDigest: typeof parsed.source_input_digest === "string" ? parsed.source_input_digest : "",
      sourceConfigurationDigest:
        typeof parsed.source_configuration_digest === "string" ? parsed.source_configuration_digest : "",
      sourceCodeDigest: typeof parsed.source_code_digest === "string" ? parsed.source_code_digest : "",
      sourceModel: typeof parsed.source_model === "string" ? parsed.source_model : "",
      sourceProvider: typeof parsed.source_provider === "string" ? parsed.source_provider : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
      provider: typeof parsed.provider === "string" ? parsed.provider : "",
    },
    status: parsed.status,
  };
}

function attemptWireMismatch(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as AttemptWire;
    return Array.isArray(parsed.mismatch)
      ? parsed.mismatch.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function mismatchReason(parsed: { attempt: ReviewAttempt }, mismatch: string[]): string {
  const what = mismatch.length > 0 ? mismatch.join(", ") : "input, configuration, or code";
  return `review attempt ${parsed.attempt.attempt} is bound to different ${what} digests; refusing to resume`;
}

/**
 * applyAttemptAcquisition records the answer on the run state and says
 * whether the pipeline may proceed. A mismatch is a refusal; an
 * unavailable store is a degraded run, not a refusal.
 */
export function applyAttemptAcquisition(
  state: State,
  acquisition: AttemptAcquisition,
  deps: Pick<Deps, "log" | "errlog">,
): boolean {
  if (acquisition.kind === "unconfigured") return true;
  if (acquisition.kind === "unavailable") {
    (deps.log || deps.errlog)("attempt", "running without an immutable attempt", {
      reason: acquisition.reason,
    });
    return true;
  }
  if (acquisition.kind === "digest_mismatch") {
    if (acquisition.attempt) state.reviewAttempt = acquisition.attempt;
    state.attemptMismatch = true;
    state.parseFailed = true;
    state.failureReason = acquisition.reason;
    (deps.errlog || deps.log)("attempt", acquisition.reason, {
      attempt: acquisition.attempt?.attempt ?? null,
      status: acquisition.attempt?.status ?? "digest_mismatch",
    });
    return false;
  }
  state.reviewAttempt = acquisition.attempt;
  deps.log("attempt", acquisition.attempt.resumed ? "resumed review attempt" : "acquired review attempt", {
    attempt: acquisition.attempt.attempt,
    status: acquisition.attempt.status,
  });
  return true;
}

/**
 * bindAttemptInput binds or verifies the input digest at the freeze
 * boundary. It returns false only for a digest mismatch, which sets the
 * run's terminal state; every other failure leaves the review running.
 */
export async function bindAttemptInput(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  state: State,
  inputDigest: string,
): Promise<boolean> {
  const result = await acquireReviewAttempt(ctx, deps as Deps, {
    inputDigest,
    configurationDigest: state.reviewAttempt?.configurationDigest,
    codeDigest: state.reviewAttempt?.codeDigest,
  });
  return applyAttemptAcquisition(state, result, deps);
}

/**
 * computeAttemptInputDigest builds the input manifest and returns the
 * stable attempt digest without recording artifacts. It is the digest the
 * freeze boundary binds; a caller that skipped `scope` still computes it
 * rather than trusting the attempt's previous inputs.
 */
export async function computeAttemptInputDigest(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  state: State,
): Promise<string | null> {
  try {
    const built = await buildInputManifest(ctx, deps as Deps, state, "");
    return attemptDigest(built.manifest);
  } catch (err) {
    (deps.errlog || deps.log)("attempt", "input digest build failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

/**
 * refuseUnboundAttempt stops a run whose attempt exists but whose input
 * digest cannot be established. Continuing would let a later pod resume
 * the attempt under different inputs, which is the fact the attempt is
 * supposed to pin.
 */
export function refuseUnboundAttempt(
  state: State,
  deps: Pick<Deps, "log" | "errlog">,
  reason: string,
): false {
  state.parseFailed = true;
  state.failureReason = reason;
  (deps.errlog || deps.log)("attempt", reason, { attempt: state.reviewAttempt?.attempt ?? null });
  return false;
}

/**
 * ensureAttemptInputBound verifies the attempt's input digest when the
 * `scope` sub-stage is skipped (a resumed pod, or a retrigger at `select`
 * or later). The scope is resolved through the same memoized resolver the
 * rest of the run uses, and the manifest is built without recording
 * artifacts. A run with no acquired attempt stays on the pre-#1005
 * degraded path; a run with an attempt that cannot establish its inputs
 * is refused.
 */
export async function ensureAttemptInputBound(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  state: State,
): Promise<boolean> {
  if (!state.reviewAttempt) return true;
  let inputDigest: string | null | undefined = state.freezeAttempt?.input;
  if (!inputDigest) {
    if (!ctx.scope) {
      const scope = await scopeForRun(ctx, scopeDepsFrom(deps as Deps, ctx));
      if (!scope) {
        return refuseUnboundAttempt(
          state,
          deps,
          "review attempt input digest could not be established: the review scope could not be resolved",
        );
      }
    }
    inputDigest = await computeAttemptInputDigest(ctx, deps, state);
  }
  if (!inputDigest) {
    return refuseUnboundAttempt(
      state,
      deps,
      "review attempt input digest could not be established; refusing to continue",
    );
  }
  return bindAttemptInput(ctx, deps, state, inputDigest);
}
