/**
 * BOOP-222: runner artifact capture + upload.
 *
 * The runner captures prompt + response + token usage of
 * every LLM call, the diff text on first read, and the
 * tool-invocation events. Each artifact lands in RustFS
 * via the BOOP-221 receiver endpoints; the index POST
 * happens at end-of-run.
 *
 * Three operations per artifact:
 *   1. POST /api/runs/<jobName>/artifacts/presign → URL
 *   2. PUT bytes to the URL
 *   3. POST /api/runs/<jobName>/artifacts/index → metadata
 *
 * Auth: the BOOP_DASHBOARD_TOKEN is the BOOP-213 per-Job
 * HMAC token the receiver minted for this Job. It is the
 * single shared secret between the runner and the
 * receiver across every endpoint (telemetry, status,
 * findings, artifacts).
 *
 * Best-effort: a failed artifact upload never blocks the
 * review. The runner logs the failure and continues. A
 * per-run circuit-breaker opens after three consecutive
 * presign failures to skip subsequent calls (saving
 * 5-10s per attempt on the happy-path retry).
 */

import { setTimeout as sleep } from "node:timers/promises";
import type { Deps, FetchLike, LogFn } from "../types.ts";

const ARTIFACT_TIMEOUT_MS = 5000;
const ARTIFACT_RETRIES = 1;
const CIRCUIT_BREAKER_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Runner wiring (BOOP-222b-222e hook side).
//
// The call paths (openrouter/sdk.ts callOpenRouter, tools.ts
// run_command + git_diff, index.ts end-of-run) do not thread an
// artifact ctx/state through their existing signatures. These helpers
// resolve it from the per-Job env instead: the runner container always
// carries BOOP_JOB_NAME + BOOP_DASHBOARD_URL + BOOP_DASHBOARD_TOKEN,
// a fresh process handles exactly one Job (so a module singleton is
// the per-run state), and every helper no-ops when the env is absent
// — which is also every test's default, so tests that inject fake
// fetches never see an artifact call without opting in.
// ---------------------------------------------------------------------------

export interface ArtifactCtx {
  jobName: string;
  dashboardUrl: string;
  dashboardToken: string;
}

/**
 * ArtifactLedgerEntry is one row of the per-run ledger
 * (BOOP-222e): kind + filename + byte count + sha256 for
 * every artifact the run uploaded successfully. The end-of-run
 * flush serializes the ledger as the run's index bundle, so
 * the dashboard can enumerate the bundle without re-deriving
 * it from the receiver's rows.
 */
export interface ArtifactLedgerEntry {
  kind: ArtifactKind;
  filename: string;
  size_bytes: number;
  sha256: string;
}

interface RunnerArtifacts {
  ctx: ArtifactCtx;
  state: ArtifactState;
  /** 222c: the diff text uploads once per run; subsequent reads skip. */
  diffCaptured: boolean;
  /** 222e: artifacts uploaded this run, flushed as the index bundle. */
  ledger: ArtifactLedgerEntry[];
  /** In-flight captures, drained by the end-of-run flush (the review's F1). */
  pending: Promise<unknown>[];
}

let runnerArtifacts: RunnerArtifacts | null = null;

export function artifactCtxFromEnv(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): ArtifactCtx {
  return {
    jobName: env.BOOP_JOB_NAME || "",
    dashboardUrl: env.BOOP_DASHBOARD_URL || "",
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
  };
}

/** The per-run singleton shared by every capture path (222b-222e). */
export function getRunnerArtifacts(env = process.env): RunnerArtifacts | null {
  if (runnerArtifacts) return runnerArtifacts;
  const ctx = artifactCtxFromEnv(env as Record<string, string | undefined>);
  if (!ctx.jobName || !ctx.dashboardUrl || !ctx.dashboardToken) {
    return null;
  }
  runnerArtifacts = {
    ctx,
    state: new ArtifactState(),
    diffCaptured: false,
    ledger: [],
    pending: [],
  };
  return runnerArtifacts;
}

export function resetRunnerArtifacts(): void {
  runnerArtifacts = null;
}

function runnerDeps(log: LogFn, errlog?: LogFn, fetchImpl?: unknown): ArtifactsDeps {
  return {
    // Callers that have an injected transport (Deps.fetchImpl)
    // thread it in; the rest (sdk.ts's CallDeps carries no
    // fetch) rely on the runner's global fetch, which is the
    // production shape for every call path.
    fetchImpl: fetchImpl ?? (globalThis as { fetch: FetchLike }).fetch,
    log,
    errlog: errlog ?? log,
  } as Pick<Deps, "fetchImpl" | "log" | "errlog">;
}

// trackPending registers one in-flight capture so the end-of-run
// flush (222e) can drain before it serializes the ledger — without
 // it, the run's final prompt/response rows and the last
// run_command record race the awaited index bundle and such can
// land after the flush. Entries self-remove on settle; upload
// failures are already swallowed inside uploadArtifact, so
// allSettled semantics are enough.
function trackPending(ra: RunnerArtifacts, p: Promise<unknown>): void {
  ra.pending.push(p);
  void p.catch(() => {}).finally(() => {
    const i = ra.pending.indexOf(p);
    if (i >= 0) ra.pending.splice(i, 1);
  });
}

/**
 * drainRunnerArtifacts awaits the captures still in flight so the
 * end-of-run index bundle sees the complete ledger (the review
 * flagged F1: the last stage's prompt/response and the final
 * run_command upload are typically still in flight when the flush
 * serializes). Passes are capped — each upload can chain at most
 * one retry inside uploadArtifact, so two passes are the ceiling;
 * the third is a pure safety net against future capture-side
 * chaining. Unsettleable promises (failed uploads) are fine:
 * allSettled semantics keep the flush best-effort (222f).
 */
export async function drainRunnerArtifacts(ra: RunnerArtifacts): Promise<void> {
  for (let pass = 0; pass < 3 && ra.pending.length > 0; pass++) {
    const inFlight = ra.pending.splice(0, ra.pending.length);
    await Promise.allSettled(inFlight);
  }
}

/**
 * captureRunnerPromptResponse is the 222b hook callOpenRouter fires
 * after every SDK call returns. Best-effort + fire-and-forget: the
 * upload (and any retry it earns) must not extend the stage's wall
 * time, and uploadArtifact already swallows failures into the
 * circuit-breaker. A runner without the artifact env (tests, local
 * runs) no-ops.
 */
export function captureRunnerPromptResponse(
  envelope: {
    stage: string;
    prompt: unknown;
    response: unknown;
    tokenUsage: unknown;
    model?: string;
    temperature?: number | null;
    system?: string;
  },
  log: LogFn = () => {},
  errlog: LogFn = () => {},
): void {
  const ra = getRunnerArtifacts();
  if (!ra) return;
  trackPending(
    ra,
    recordPromptResponse(
      envelope,
      ra.ctx,
      runnerDeps(log, errlog),
      ra.state,
      log,
      ra.ledger,
    ).catch(() => {}),
  );
}

/**
 * captureRunnerToolInvocation is the 222d hook the run_command tool
 * fires after each execution, before the result returns to the model.
 */
export function captureRunnerToolInvocation(
  rec: {
    tool: string;
    args: unknown;
    exitCode: number;
    stdout: string;
    stderr: string;
  },
  log: LogFn = () => {},
  errlog: LogFn = () => {},
  fetchImpl?: unknown,
): void {
  const ra = getRunnerArtifacts();
  if (!ra) return;
  trackPending(
    ra,
    recordToolInvocation(rec, ra.ctx, runnerDeps(log, errlog, fetchImpl), ra.state, ra.ledger).catch(
      () => {},
    ),
  );
}

/**
 * captureRunnerDiff is the 222c hook: the diff text is stored once per
 * run, at `<artifactBase>/diff.json`, the first time the full diff is
 * read. Later reads of the same diff skip (the flag).
 */
export function captureRunnerDiff(
  diff: string,
  log: LogFn = () => {},
  errlog: LogFn = () => {},
  fetchImpl?: unknown,
): void {
  const ra = getRunnerArtifacts();
  if (!ra || ra.diffCaptured || !diff) return;
  ra.diffCaptured = true;
  const bytes = new TextEncoder().encode(
    JSON.stringify({ diff, recorded_at: new Date().toISOString() }),
  );
  log("artifacts", "capture diff", { bytes: bytes.byteLength });
  trackPending(
    ra,
    uploadArtifact(
      { kind: "diff", filename: "diff.json", bytes },
      ra.ctx,
      runnerDeps(log, errlog, fetchImpl),
      ra.state,
      ra.ledger,
    ).catch(() => {}),
  );
}

export type ArtifactKind =
  | "prompt"
  | "response"
  | "diff"
  | "tool_invocation"
  | "telemetry"
  // BOOP-222e: the end-of-run index bundle. The receiver's
  // kind whitelist carries `index` alongside the artifact
  // kinds so the dashboard's artifact list (BOOP-281d)
  // distinguishes the run index from telemetry.
  | "index";

export interface ArtifactEnvelope {
  kind: ArtifactKind;
  filename?: string;
  bytes: Uint8Array;
  /** Per-artifact retention override; omitted = bucket default. */
  retentionDays?: number;
}

interface PresignResponse {
  url: string;
  key: string;
  retention_days: number;
  expires_at: string;
}

export class ArtifactCircuitOpen extends Error {
  constructor() {
    super("artifacts: circuit-breaker open");
    this.name = "ArtifactCircuitOpen";
  }
}

type ArtifactsDeps = Pick<Deps, "fetchImpl" | "log" | "errlog">;

/**
 * uploadArtifact walks the BOOP-221 three-step contract:
 * presign → PUT bytes → index metadata. Best-effort: every
 * failure is swallowed into the circuit-breaker state and the
 * caller's log, so an offline RustFS never blocks the review.
 *
 * Circuit-breaker caveat (222f best-effort semantics): the
 * breaker check-then-act here is not atomic across the awaits —
 * two concurrently fired uploads can both start after the
 * breaker has opened. That is benign by design: artifact
 * uploads must never block or corrupt the review. The ledger
 * append itself is synchronous (no awaits between the push and
 * the bookkeeping around it), so concurrent captures cannot
 * interleave a partial ledger entry.
 * @returns true when the artifact landed (presign → PUT → index
 * all succeeded); callers use this to decide ledger clears.
 */
export async function uploadArtifact(
  envelope: ArtifactEnvelope,
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
  ledger?: ArtifactLedgerEntry[],
): Promise<boolean> {
  if (state.circuitBreakerOpen()) {
    deps.log("artifacts", "skip (circuit-breaker open)", { kind: envelope.kind });
    return false;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) {
    return false;
  }
  const base = `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(ctx.jobName)}/artifacts`;
  const filename = envelope.filename ?? `${envelope.kind}.json`;
  try {
    const presign = await postJson(deps, `${base}/presign`, ctx.dashboardToken, {
      kind: envelope.kind,
      filename,
      retention_days: envelope.retentionDays ?? 0,
    });
    if (!presign.url) {
      return false;
    }
    await putBytes(deps, presign.url, envelope.bytes, deps.log);
    const sha256 = await sha256Hex(envelope.bytes);
    await postJson(deps, `${base}/index`, ctx.dashboardToken, {
      kind: envelope.kind,
      key: presign.key,
      size_bytes: envelope.bytes.byteLength,
      sha256,
    });
    state.recordSuccess();
    // The ledger append is synchronous (no awaits between
    // bookkeeping calls), so two concurrent uploads cannot
    // interleave a partial entry despite the fire-and-forget
    // capture helpers.
    ledger?.push({
      kind: envelope.kind,
      filename,
      size_bytes: envelope.bytes.byteLength,
      sha256,
    });
    return true;
  } catch (err) {
    state.recordFailure();
    const emit = deps.errlog || deps.log;
    emit("artifacts", "upload failed", {
      kind: envelope.kind,
      err: err instanceof Error ? err.message : String(err),
      failure_count: state.failureCount(),
    });
    return false;
  }
}

/**
 * ArtifactState tracks the per-run circuit-breaker. Three
 * consecutive failures open the breaker for the rest of
 * the Job; a successful upload resets the count. The
 * breaker clears at end-of-run (a fresh Job gets a fresh
 * state).
 */
export class ArtifactState {
  private failures = 0;
  private breakerOpen = false;

  circuitBreakerOpen(): boolean {
    return this.breakerOpen;
  }

  failureCount(): number {
    return this.failures;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.breakerOpen = false;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= CIRCUIT_BREAKER_THRESHOLD) {
      this.breakerOpen = true;
    }
  }
}

/**
 * Capture a complete prompt + response + token usage
 * payload as a single JSON artifact. The runner calls
 * this after every LLM call returns, before handing the
 * response back to the caller.
 */
export async function recordPromptResponse(
  envelope: {
    stage: string;
    prompt: unknown;
    response: unknown;
    tokenUsage: unknown;
    /** Replayability (222b): the model the call dispatched to. */
    model?: string;
    /** Replayability (222b): the per-stage temperature override. */
    temperature?: number | null;
    /** Replayability (222b): the system prompt, when the stage used one. */
    system?: string;
  },
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
  log: LogFn,
  ledger?: ArtifactLedgerEntry[],
): Promise<void> {
  const payload = {
    stage: envelope.stage,
    ...(envelope.model !== undefined ? { model: envelope.model } : {}),
    ...(envelope.temperature !== undefined ? { temperature: envelope.temperature } : {}),
    ...(envelope.system !== undefined ? { system: envelope.system } : {}),
    prompt: envelope.prompt,
    response: envelope.response,
    token_usage: envelope.tokenUsage,
    recorded_at: new Date().toISOString(),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  log("artifacts", "capture prompt/response", { stage: envelope.stage, bytes: bytes.byteLength });
  await uploadArtifact(
    {
      kind: "prompt",
      filename: `${envelope.stage}-prompt.json`,
      bytes,
    },
    ctx,
    deps,
    state,
    ledger,
  );
  await uploadArtifact(
    {
      kind: "response",
      filename: `${envelope.stage}-response.json`,
      bytes,
    },
    ctx,
    deps,
    state,
    ledger,
  );
}

/** Capture a tool invocation as an appended record. */
export async function recordToolInvocation(
  rec: {
    tool: string;
    args: unknown;
    exitCode: number;
    stdout: string;
    stderr: string;
  },
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
  ledger?: ArtifactLedgerEntry[],
): Promise<void> {
  const stdoutTrunc = rec.stdout.length > 65_536;
  const stderrTrunc = rec.stderr.length > 65_536;
  const payload = {
    tool: rec.tool,
    args: rec.args,
    exit_code: rec.exitCode,
    stdout: stdoutTrunc ? `${rec.stdout.slice(0, 65_536)}\n[truncated]` : rec.stdout,
    stderr: stderrTrunc ? `${rec.stderr.slice(0, 65_536)}\n[truncated]` : rec.stderr,
    stdout_truncated: stdoutTrunc,
    stderr_truncated: stderrTrunc,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  await uploadArtifact(
    {
      kind: "tool_invocation",
      filename: `${rec.tool}.json`,
      bytes,
    },
    ctx,
    deps,
    state,
    ledger,
  );
}

async function postJson(
  deps: ArtifactsDeps,
  url: string,
  token: string,
  body: unknown,
): Promise<any> {
  return await withRetry(deps, url, async () => {
    const res = await (deps.fetchImpl as FetchLike)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BOOP-Runner-Token": token,
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      throw new Error("auth rejected");
    }
    if (res.status >= 500 || res.status === 0) {
      throw new Error(`server ${res.status}`);
    }
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  });
}

async function putBytes(
  deps: ArtifactsDeps,
  url: string,
  bytes: Uint8Array,
  log: LogFn,
): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= ARTIFACT_RETRIES; attempt++) {
    try {
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "PUT",
        body: bytes,
      });
      if (res.status >= 200 && res.status < 300) {
        return;
      }
      lastErr = new Error(`PUT ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < ARTIFACT_RETRIES) {
      await sleep(200 * (attempt + 1));
    }
  }
  log("artifacts", "PUT exhausted retries", {
    url,
    err: lastErr instanceof Error ? lastErr.message : String(lastErr),
  });
  throw lastErr instanceof Error ? lastErr : new Error("PUT failed");
}

async function withRetry(
  deps: ArtifactsDeps,
  url: string,
  op: () => Promise<any>,
): Promise<any> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= ARTIFACT_RETRIES; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ARTIFACT_TIMEOUT_MS);
      try {
        return await op();
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err;
      deps.log("artifacts", "attempt failed", {
        url,
        attempt,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (attempt < ARTIFACT_RETRIES) {
      await sleep(200 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("retry exhausted");
}

/**
 * sha256Hex computes the hex digest the receiver stores
 * alongside the artifact. Uses the Web Crypto API so the
 * runner does not need a native binding.
 */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const crypto = globalThis.crypto;
  if (!crypto || !crypto.subtle) {
    return "";
  }
  try {
    // @types/node >= 26 narrows `crypto.subtle.digest`'s input to
    // BufferSource backed by an exact ArrayBuffer; every other era
    // (and DOM lib) accepts Uint8Array directly. Cast through
    // `unknown` so both type eras compile without a dependency lock.
    const input = new Uint8Array(
      bytes.buffer as ArrayBuffer,
      bytes.byteOffset,
      bytes.byteLength,
    ) as unknown as Parameters<typeof crypto.subtle.digest>[1];
    const digest = await crypto.subtle.digest("SHA-256", input);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

/**
 * postRunnerArtifactsIfAny is the BOOP-222e end-of-run
 * entry point the runner calls at the same three sites as
 * postRunnerTelemetryIfAny. Per-artifact /index POSTs are
 * implicit (each successful uploadArtifact already posts
 * one); this flush additionally posts the run's ledger —
 * the artifact list with byte counts and sha256s the
 * ticket's exit criterion names — as a single
 * `kind: "index"` bundle (artifact_index.json) through the
 * same presign → PUT → index path. A caller without a
 * ledger, with an empty ledger, or with the circuit-breaker
 * open is a no-op. Best-effort per 222f: on a failed flush
 * the ledger is retained (the next call retries); it is
 * cleared only after the bundle lands.
 */
export async function postRunnerArtifactsIfAny(
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
  ledger?: ArtifactLedgerEntry[],
): Promise<void> {
  if (!ledger || ledger.length === 0 || state.circuitBreakerOpen()) {
    return;
  }
  const bundle = {
    job_name: ctx.jobName,
    artifact_count: ledger.length,
    artifacts: ledger,
    recorded_at: new Date().toISOString(),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  deps.log("artifacts", "flush run index bundle", {
    artifact_count: ledger.length,
    bytes: bytes.byteLength,
  });
  // Serialize the bundle from the ledger FIRST; the flush's
  // own upload then appends its ("index") entry during the
  // upload, and the clear happens only after success — so the
  // flush never indexes a ledger that includes itself, and a
  // failed flush leaves the retry payload intact.
  const ok = await uploadArtifact(
    { kind: "index", filename: "artifact_index.json", bytes },
    ctx,
    deps,
    state,
    ledger,
  );
  if (ok) {
    ledger.length = 0;
  }
}
