/**
 * BOOP-19: runner artifact capture + upload.
 *
 * The runner captures prompt + response + token usage of
 * every LLM call, the diff text on first read, and the
 * tool-invocation events. Each artifact lands in RustFS
 * via the BOOP-18 receiver endpoints; the index POST
 * happens at end-of-run.
 *
 * Three operations per artifact:
 *   1. POST /api/runs/<jobName>/artifacts/presign → URL
 *   2. PUT bytes to the URL
 *   3. POST /api/runs/<jobName>/artifacts/index → metadata
 *
 * Auth: the BOOP_DASHBOARD_TOKEN is the BOOP-13 per-Job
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
import { randomUUID } from "node:crypto";
import { serializeExpertFailure } from "./llm/errors.ts";
import { canonicalJson } from "./canonical.ts";
import type { Deps, FetchLike, LogFn } from "../types.ts";

const ARTIFACT_TIMEOUT_MS = 5000;
const ARTIFACT_RETRIES = 1;
const CIRCUIT_BREAKER_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Runner wiring (BOOP-19 hook side).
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

interface RunnerArtifacts {
  ctx: ArtifactCtx;
  state: ArtifactState;
  /** 222c: the diff text uploads once per run; subsequent reads skip. */
  diffCaptured: boolean;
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
  runnerArtifacts = { ctx, state: new ArtifactState(), diffCaptured: false };
  return runnerArtifacts;
}

export function resetRunnerArtifacts(): void {
  runnerArtifacts = null;
}

function runnerDeps(log: LogFn, errlog?: LogFn): ArtifactsDeps {
  return {
    fetchImpl: (globalThis as { fetch: FetchLike }).fetch,
    log,
    errlog: errlog ?? log,
  } as Pick<Deps, "fetchImpl" | "log" | "errlog">;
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
  void recordPromptResponse(
    envelope,
    ra.ctx,
    runnerDeps(log, errlog),
    ra.state,
    log,
  ).catch(() => {});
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
    stderr?: string;
  },
  log: LogFn = () => {},
  errlog: LogFn = () => {},
): void {
  const ra = getRunnerArtifacts();
  if (!ra) return;
  void recordToolInvocation(rec, ra.ctx, runnerDeps(log, errlog), ra.state).catch(() => {});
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
): void {
  const ra = getRunnerArtifacts();
  if (!ra || ra.diffCaptured || !diff) return;
  ra.diffCaptured = true;
  const bytes = new TextEncoder().encode(
    JSON.stringify({ diff, recorded_at: new Date().toISOString() }),
  );
  log("artifacts", "capture diff", { bytes: bytes.byteLength });
  void uploadArtifact(
    { kind: "diff", filename: "diff.json", bytes },
    ra.ctx,
    runnerDeps(log, errlog),
    ra.state,
  ).catch(() => {});
}

export type ArtifactKind =
  | "prompt"
  | "response"
  | "diff"
  | "tool_invocation"
  | "telemetry"
  // BOOP-124: the end-of-run structured summary. The
  // receiver parses its inline payload off the /index
  // POST and upserts pr_summaries, so the next review of
  // the same PR reads it back as prior context — the
  // production replacement for the local prMetaDir
  // narrative loop.
  | "summary"
  // BOOP-136: the persisted run.jsonl log the runner
  // uploads at end-of-run (tail-truncated), read back by
  // the admin log viewer.
  | "logs"
  // BOOP-433: the expert-failure bundle — the serialized
  // expert-failures-detail.json payload, uploaded at failure
  // time (the run()'s failure paths + the SIGTERM handler) so a
  // deadline-killed Job still publishes it. snake_case matches
  // tool_invocation, the other multi-word kind.
  | "expert_failure"
  // #1003: the freeze manifests. The runner uploads the canonical
  // input and resolved-configuration manifests under this kind, then
  // reports each digest and its read-back result through
  // POST /api/runs/{id}/manifests.
  | "manifest";

export interface ArtifactEnvelope {
  kind: ArtifactKind;
  filename?: string;
  bytes: Uint8Array;
  /**
   * BOOP-372: the stage the artifact belongs to. The scope is empty
   * for a macro stage and names the macro stage for a sub-stage.
   * An artifact with no stage belongs to the run as a whole.
   */
  stage?: string;
  scope?: string;
  /** Per-artifact retention override; omitted = bucket default. */
  retentionDays?: number;
  /**
   * BOOP-124: an optional parsed payload the receiver
   * should persist alongside the artifact row. Only the
   * summary kind uses it today — the receiver cannot read
   * bytes out of object storage, so the structured
   * summary rides inline on the /index POST.
   */
  indexPayload?: unknown;
  /** Number of entries in the end-of-run artifact ledger. */
  indexEntryCount?: number;
  /** Require the presigned object key to retain the event's exact filename. */
  verifyFilename?: boolean;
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
 * uploadArtifact attempts the presign → PUT → index chain
 * and reports whether the artifact is fully recorded (the
 * receiver received the /index POST). Reviewers of the 2026
 * wave found the entry-ledger needs this: an upload that
 * failed (breaker open, presign 5xx) must NOT stay in the
 * runtime's index, or the end-of-run batch advertises
 * objects RustFS never received.
 */
export async function uploadArtifact(
  envelope: ArtifactEnvelope,
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
): Promise<boolean> {
  return (await uploadArtifactResult(envelope, ctx, deps, state)).ok;
}

/** UploadOutcome is the boolean upload result plus the object key. */
export interface UploadOutcome {
  ok: boolean;
  key: string;
}

/**
 * uploadArtifactResult is uploadArtifact plus the presigned object key.
 * The freeze manifest read-back needs the key to mint a GET for the bytes
 * it just wrote; every other caller uses the boolean wrapper above.
 */
export async function uploadArtifactResult(
  envelope: ArtifactEnvelope,
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
): Promise<UploadOutcome> {
  if (state.circuitBreakerOpen()) {
    // The message the BOOP-19 exit criterion greps for.
    deps.log("artifacts", "RustFS circuit-breaker open, skipping artifacts for this run", {
      kind: envelope.kind,
    });
    return { ok: false, key: "" };
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) {
    return { ok: false, key: "" };
  }
  const base = `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(ctx.jobName)}/artifacts`;
  try {
    const presign = await postJson(deps, `${base}/presign`, ctx.dashboardToken, {
      kind: envelope.kind,
      filename: envelope.filename ?? `${envelope.kind}.json`,
      retention_days: envelope.retentionDays ?? 0,
    });
    if (!presign.url || !presign.key || (envelope.verifyFilename &&
        !presign.key.endsWith(`/${envelope.kind}/${envelope.filename}`))) {
      return { ok: false, key: "" };
    }
    await putBytes(deps, presign.url, envelope.bytes);
    await postJson(deps, `${base}/index`, ctx.dashboardToken, {
      kind: envelope.kind,
      key: presign.key,
      size_bytes: envelope.bytes.byteLength,
      sha256: await sha256Hex(envelope.bytes),
      // #1007: echo the retention the receiver applied at presign so
      // the blob-retention ledger records the object's actual
      // retain-until. An older receiver ignores the field.
      retention_days: presign.retention_days ?? 0,
      // BOOP-372: the stage the artifact belongs to. The receiver
      // links it to that stage, so the stage's artifacts can be
      // read on their own and as part of the run.
      ...(envelope.stage ? { stage: envelope.stage, scope: envelope.scope ?? "" } : {}),
      // BOOP-124: the summary's parsed payload rides inline so
      // the receiver can upsert pr_summaries without reading
      // bytes out of object storage. Absent for every other
      // kind — the JSON key is omitted, not null.
      ...(envelope.indexPayload !== undefined ? { summary: envelope.indexPayload } : {}),
      ...(envelope.indexEntryCount !== undefined ? { index_entry_count: envelope.indexEntryCount } : {}),
    });
    state.recordSuccess();
    return { ok: true, key: presign.key };
  } catch {
    state.recordFailure();
    try {
      (deps.errlog || deps.log)("artifacts", "upload failed", {
        kind: envelope.kind,
        failure_count: state.failureCount(),
      });
    } catch {
      // Logging is also best-effort.
    }
    return { ok: false, key: "" };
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

type PromptResponseEntry = {
  stage: string;
  prompt: unknown;
  response: unknown;
  tokenUsage: unknown;
  model?: string;
  temperature?: number | null;
  system?: string;
};

function encodePromptResponse(entry: PromptResponseEntry): { prompt: Uint8Array; response: Uint8Array } {
  const metadata = {
    stage: entry.stage,
    token_usage: entry.tokenUsage,
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(typeof entry.temperature === "number" ? { temperature: entry.temperature } : {}),
    recorded_at: new Date().toISOString(),
  };
  const encoder = new TextEncoder();
  return {
    prompt: encoder.encode(JSON.stringify({ ...metadata, ...(entry.system !== undefined ? { system: entry.system } : {}), prompt: entry.prompt })),
    response: encoder.encode(JSON.stringify({ ...metadata, response: entry.response })),
  };
}

/**
 * Record separate prompt and response JSON artifacts. Both carry call
 * metadata; the prompt alone carries the system and prompt content.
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
): Promise<void> {
  const bytes = encodePromptResponse(envelope);
  log("artifacts", "capture prompt/response", { stage: envelope.stage, bytes: bytes.prompt.byteLength });
  await uploadArtifact(
    {
      kind: "prompt",
      filename: `${envelope.stage}-prompt.json`,
      bytes: bytes.prompt,
    },
    ctx,
    deps,
    state,
  );
  await uploadArtifact(
    {
      kind: "response",
      filename: `${envelope.stage}-response.json`,
      bytes: bytes.response,
    },
    ctx,
    deps,
    state,
  );
}

/** Capture a tool invocation as an appended record. */
export async function recordToolInvocation(
  rec: {
    tool: string;
    args: unknown;
    exitCode: number;
    stdout: string;
    stderr?: string;
  },
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
): Promise<void> {
  const stdoutTrunc = rec.stdout.length > 65_536;
  const stderr = rec.stderr ?? "";
  const stderrTrunc = stderr.length > 65_536;
  const payload = {
    tool: rec.tool,
    args: rec.args,
    exit_code: rec.exitCode,
    stdout: stdoutTrunc ? `${rec.stdout.slice(0, 65_536)}\n[truncated]` : rec.stdout,
    stderr: stderrTrunc ? `${stderr.slice(0, 65_536)}\n[truncated]` : stderr,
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
  );
}

async function postJson(
  deps: ArtifactsDeps,
  url: string,
  token: string,
  body: unknown,
): Promise<any> {
  return await withRetry(deps, async (signal) => {
    const res = await (deps.fetchImpl as FetchLike)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BOOP-Runner-Token": token,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error("artifact request rejected");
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
): Promise<void> {
  await withRetry(deps, async (signal) => {
    const res = await (deps.fetchImpl as FetchLike)(url, { method: "PUT", body: bytes, signal });
    if (res.status < 200 || res.status >= 300) throw new Error("artifact PUT rejected");
  });
}

async function getJson(
  deps: ArtifactsDeps,
  url: string,
  token: string,
): Promise<{ url?: string }> {
  return await withRetry(deps, async (signal) => {
    const res = await (deps.fetchImpl as FetchLike)(url, {
      method: "GET",
      headers: { "X-BOOP-Runner-Token": token },
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error("read-back request rejected");
    }
    const text = await res.text();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === "object"
        ? (parsed as { url?: string })
        : {};
    } catch {
      return {};
    }
  });
}

/**
 * verifyReadBack reads a just-written manifest object back through the
 * receiver's presigned GET and compares its bytes to the digest the
 * runner is about to record. The comparison is on the bytes the runner
 * receives, not on a HEAD or an upload acknowledgement: this is the check
 * that makes "recorded" mean the blob is retrievable.
 */
async function verifyReadBack(
  ctx: { dashboardUrl: string; dashboardToken: string; jobName: string },
  deps: ArtifactsDeps,
  key: string,
  digest: string,
  size: number,
): Promise<boolean> {
  if (!key) return false;
  try {
    const base = `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(ctx.jobName)}/artifacts/presign-get`;
    const presign = await getJson(deps, `${base}?key=${encodeURIComponent(key)}`, ctx.dashboardToken);
    if (!presign.url) return false;
    const res = await (deps.fetchImpl as FetchLike)(presign.url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return false;
    const bytes = new TextEncoder().encode(await res.text());
    if (bytes.byteLength !== size) return false;
    return (await sha256Hex(bytes)) === digest;
  } catch {
    return false;
  }
}

async function withRetry<T>(deps: ArtifactsDeps, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= ARTIFACT_RETRIES; attempt++) {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { ac.abort(); reject(new Error("artifact request timed out")); }, ARTIFACT_TIMEOUT_MS);
      });
      return await Promise.race([Promise.resolve().then(() => op(ac.signal)), timeout]);
    } catch {
      try {
        deps.log("artifacts", "attempt failed", { attempt });
      } catch {
        // Logging cannot change a retry.
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (attempt < ARTIFACT_RETRIES) await sleep(200 * (attempt + 1));
  }
  throw new Error("artifact retry exhausted");
}

/**
 * sha256Hex computes the hex digest the receiver stores
 * alongside the artifact. Uses the Web Crypto API so the
 * runner does not need a native binding.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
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
 * ArtifactIndexEntry is one row of the end-of-run index:
 * the artifact list with byte counts and sha256s
 * (BOOP-19). Each individual uploadArtifact already
 * POSTs /index to the receiver; this entry is the
 * runner-side ledger the end-of-run batch rides.
 */
export interface ArtifactIndexEntry {
  kind: ArtifactKind;
  filename: string;
  bytes: number;
  sha256: string;
  recorded_at: string;
}

/**
 * ArtifactsRuntime is the object the runner's call sites
 * reach artifacts through (BOOP-19–e). One instance per
 * Job (built in index.ts at boot, attached to the shared
 * Deps bag, threaded into CallDeps via the existing
 * `...deps` spread). The methods enqueue the upload and
 * never throw: a RustFS outage degrades into stderr lines
 * + the circuit-breaker, never a broken review
 * (BOOP-19).
 */
export type ArtifactReference = { kind: "response" | "tool_invocation"; filename: string };
type CaptureOptions = { eventReference?: boolean; location?: { stage: string; scope: string } };

/** #1003: the read-back result of one freeze manifest upload. */
export type ManifestRecordResult = {
  verified: boolean;
  missing: boolean;
  digest: string;
  key: string;
};

export interface ArtifactsRuntime {
  /**
   * Capture prompt + response + usage for one LLM call.
   * The artifact filename is unique per call (a
   * timestamp qualify): stages that fire more than once
   * per run (STE polisher iterations, retried calls)
   * must not overwrite each other — the receiver keys
   * objects by `<jobName>/<kind>/<filename>`, so same
   * filenames collide in RustFS.
   */
  recordPromptResponse(entry: {
    stage: string;
    prompt: unknown;
    response: unknown;
    tokenUsage: unknown;
    model?: string;
    temperature?: number | null;
  }, options?: CaptureOptions): void | Promise<ArtifactReference | undefined>;
  /** Capture one tool invocation as it happens. */
  recordToolInvocation(entry: {
    tool: string;
    args: unknown;
    exitCode: number;
    stdout: string;
    stderr?: string;
  }, options?: CaptureOptions): void | Promise<ArtifactReference | undefined>;
  /**
   * Capture the diff text once per run (222c). A diff
   * exceeding the 50 KB tool cap arrives with
   * `truncated: true` — it is still recorded (the
   * truncated bytes are what the runner actually served
   * the model, so they are the replayable truth), with the
   * flag in the envelope so a reviewer knows the full diff
   * is on GitHub, not in the bundle.
   */
  recordDiff(diff: string, opts?: { truncated?: boolean }): void;
  /**
   * #1003: upload one canonical freeze manifest, read the object back, and
   * report the digest plus the read-back result. The caller records the
   * manifest before model work begins; a failed upload or a digest
   * mismatch is returned as `missing` and logged, never thrown.
   */
  recordManifest(entry: {
    kind: "input" | "configuration";
    bytes: Uint8Array;
    digest: string;
    inputCount: number;
    /** True when the manifest could not be built; record the failure explicitly. */
    missing?: boolean;
  }): Promise<ManifestRecordResult>;
  /**
   * BOOP-124: capture the end-of-run structured summary. The
   * artifact lands as `summary.json` under kind `summary`, and
   * the /index POST carries the parsed payload inline so the
   * receiver upserts pr_summaries. Best-effort like every
   * upload: a RustFS outage degrades to the artifact ledger
   * dropping the entry, never to a failed review.
   */
  recordSummary(payload: Record<string, unknown>): void;
  /**
   * BOOP-372: the stage the run is in. Every artifact captured
   * while it is set belongs to that stage. The scope is empty for a
   * macro stage and names the macro stage for a sub-stage.
   */
  setStage(stage: string | null, scope?: string): void;
  /** Tracked index entries so far. */
  indexEntries(): ArtifactIndexEntry[];
  /**
   * Await every pending upload, then post the batched
   * end-of-run index artifact (kind `telemetry`, the
   * catch-all upload kind), even when nothing was captured.
   */
  flush(): Promise<void>;
  /**
   * Upload the accumulated run log as the run's LAST
   * artifact (BOOP-136). Tail-truncated at 10 MB by
   * buildRunLogEnvelope; rides the same circuit breaker as
   * every upload. A no-op when the run has no log lines.
   */
  uploadRunLog(runLog: string[] | null | undefined, log?: LogFn): Promise<void>;
  /**
   * BOOP-433: upload the expert-failure bundle at failure time.
   * The runtime serializes each entry through
   * serializeExpertFailure (the same helper the artifact
   * writer's expert-failures-detail.json uses), so a raw
   * `{name, err}` pair can never reach the wire with its Error
   * fields dropped by JSON.stringify. Idempotent per runtime:
   * the failure paths and the SIGTERM handler may both call it;
   * only the first call uploads.
   */
  recordExpertFailure(
    experts: ReadonlyArray<{ name?: string; err: unknown }> | null | undefined,
  ): void;
}

/**
 * postRunLedger posts one #1003 ledger row. It is observability, not
 * correctness: a failed post logs and returns, never throws into the call
 * site. Unlike the artifact upload it does not consult the circuit breaker
 * — the ledger endpoint does not touch object storage, and the record of a
 * call that failed to store is most valuable exactly when uploads are
 * failing.
 */
async function postRunLedger(
  path: "manifests" | "model-calls" | "tool-calls",
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  body: Record<string, unknown>,
): Promise<void> {
  try {
    await postJson(
      deps,
      `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(ctx.jobName)}/${path}`,
      ctx.dashboardToken,
      body,
    );
  } catch {
    try {
      (deps.errlog || deps.log)("artifacts", `ledger post failed: ${path}`, {
        call_id: typeof body.call_id === "string" ? body.call_id : undefined,
      });
    } catch {
      // Logging cannot change the outcome.
    }
  }
}

/** usageNumber reads one numeric token/cost field from an unknown usage box. */
function usageNumber(usage: unknown, key: string): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const value = (usage as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * createArtifactsRuntime builds the per-Job runtime. The
 * ctx is the dashboard coordinates the per-Job token
 * anchors on; deps is the runner's shared fetch/log bag.
 * Built conditionally by index.ts — a runner without
 * dashboard wiring never constructs one, and every hook
 * point guards on the field being set.
 */
export function createArtifactsRuntime(
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
): ArtifactsRuntime {
  const state = new ArtifactState();
  const index: ArtifactIndexEntry[] = [];
  const pending: Promise<void>[] = [];
  let diffCaptured = false;
  // BOOP-433: the expert-failure bundle uploads at most once per
  // runtime. The run()'s failure paths and the SIGTERM handler can
  // both call recordExpertFailure; only the first call enqueues.
  let expertFailureSent = false;

  const enqueue = (op: Promise<void>): void => {
    pending.push(op);
    // Never let a rejected upload surface as an unhandled
    // rejection: uploadArtifact already swallows errors,
    // this is belt-and-suspenders for the wrapper code
    // itself.
    op.catch(() => {});
  };

  // recordArtifact registers the entry synchronously (so
  // indexEntries() reflects the capture immediately) and
  // enqueues the digest + upload; the enqueued promise
  // back-fills the entry's sha256 when it settles (222e).
  // recordArtifact registers the entry synchronously (so
  // indexEntries() reflects the capture immediately) and
  // enqueues the digest + upload. When the upload fails
  // (breaker open, presign 5xx) the entry is REMOVED from
  // the ledger — the end-of-run index must only advertise
  // objects RustFS actually holds.
  // BOOP-372: the stage the run is in. Every artifact captured
  // while it is set belongs to that stage.
  let currentStage: string | null = null;
  let currentScope = "";

  const recordArtifact = (kind: ArtifactKind, filename: string, bytes: Uint8Array, indexPayload?: unknown, verifyFilename = false, location?: CaptureOptions["location"]): Promise<boolean> => {
    const stage = location?.stage ?? currentStage;
    const scope = location?.scope ?? currentScope;
    const entry: ArtifactIndexEntry = {
      kind,
      filename,
      bytes: bytes.byteLength,
      sha256: "",
      recorded_at: new Date().toISOString(),
    };
    index.push(entry);
    const task = (async () => {
      let ok = false;
      try {
        ok = await uploadArtifact(
          {
            kind,
            filename,
            bytes,
            indexPayload,
            verifyFilename,
            ...(stage ? { stage, scope } : {}),
          },
          ctx,
          deps,
          state,
        );
        if (ok) entry.sha256 = await sha256Hex(bytes);
      } catch {
        ok = false;
      }
      if (!ok) {
        const idx = index.indexOf(entry);
        if (idx >= 0) index.splice(idx, 1);
      }
      return ok;
    })();
    enqueue(task.then(() => {}));
    return task;
  };

  // recordArtifactWithPayload is the BOOP-124 spelling the
  // summary upload uses; a thin alias so the call sites read
  // their intent.
  const recordArtifactWithPayload = (
    kind: ArtifactKind,
    filename: string,
    bytes: Uint8Array,
    indexPayload: unknown,
  ): void => { void recordArtifact(kind, filename, bytes, indexPayload); };

  // artifactTimestamp makes repeated calls to the same
  // stage unique: `<jobName>/<kind>/<filename>` is the
  // receiver's object key, so `$stage-$ts-prompt.json`
  // never overwrites a prior iteration's bundle
  // (2026 review, BOOP-19 finding 1). Monotonic per
  // runtime via a process counter — Date.now() alone can
  // collide across two calls in the same millisecond.
  let artifactSeq = 0;
  const artifactStamp = (): string => `${Date.now().toString(36)}${(artifactSeq++).toString(36)}`;

  return {
    recordPromptResponse(entry, options) {
      const bytes = encodePromptResponse(entry);
      const stamp = artifactStamp();
      const callId = `${entry.stage}-${stamp}`;
      const stage = options?.location?.stage ?? currentStage ?? entry.stage;
      const scope = options?.location?.scope ?? currentScope;
      const promptFilename = `${entry.stage}-${stamp}-prompt.json`;
      const responseFilename = options?.eventReference ? `model-${randomUUID()}-response.json` : `${entry.stage}-${stamp}-response.json`;
      const promptTask = recordArtifact(
        "prompt", promptFilename, bytes.prompt, undefined, false, options?.location,
      );
      const responseTask = recordArtifact(
        "response", responseFilename, bytes.response, undefined, options?.eventReference, options?.location,
      );
      const result = (async () => {
        const [promptOk, responseOk] = await Promise.all([promptTask, responseTask]);
        const [requestSha256, responseSha256] = await Promise.all([
          sha256Hex(bytes.prompt),
          sha256Hex(bytes.response),
        ]);
        const inputTokens = usageNumber(entry.tokenUsage, "prompt_tokens");
        const outputTokens = usageNumber(entry.tokenUsage, "completion_tokens");
        const costUsd = usageNumber(entry.tokenUsage, "cost");
        await postRunLedger("model-calls", ctx, deps, {
          call_id: callId,
          stage,
          scope,
          model: entry.model ?? "",
          request_filename: promptFilename,
          response_filename: responseFilename,
          request_sha256: requestSha256,
          response_sha256: responseSha256,
          request_missing: !promptOk,
          response_missing: !responseOk,
          ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
          ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
          ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        });
        return responseOk ? { kind: "response" as const, filename: responseFilename } : undefined;
      })();
      enqueue(result.then(() => {}));
      return result;
    },
    recordToolInvocation(entry, options) {
      const trunc = (s = ""): { value: string; truncated: boolean } =>
        s.length > 65_536 ? { value: `${s.slice(0, 65_536)}\n[truncated]`, truncated: true } : { value: s, truncated: false };
      const so = trunc(entry.stdout);
      const se = trunc(entry.stderr);
      const payload = {
        tool: entry.tool,
        args: entry.args,
        exit_code: entry.exitCode,
        stdout: so.value,
        stderr: se.value,
        stdout_truncated: so.truncated,
        stderr_truncated: se.truncated,
        recorded_at: new Date().toISOString(),
      };
      // FU-3: same-millisecond tool calls need the same
      // monotonic qualification recordPromptResponse got —
      // Date.now() alone can collide inside one ms and the
      // receiver keys objects by `<jobName>/<kind>/<filename>`,
      // so a collision silently overwrites the first record.
      const stamp = artifactStamp();
      const callId = `tool-${stamp}`;
      const filename = options?.eventReference ? `tool-${randomUUID()}.json` : `${entry.tool}-${stamp}.json`;
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const upload = recordArtifact(
        "tool_invocation", filename, bytes, undefined, options?.eventReference, options?.location,
      );
      const result = (async () => {
        const ok = await upload;
        const [argsSha256, outputSha256] = await Promise.all([
          sha256Hex(new TextEncoder().encode(canonicalJson(entry.args))),
          sha256Hex(bytes),
        ]);
        await postRunLedger("tool-calls", ctx, deps, {
          call_id: callId,
          stage: options?.location?.stage ?? currentStage ?? "tool",
          scope: options?.location?.scope ?? currentScope,
          tool: entry.tool,
          output_filename: filename,
          args_sha256: argsSha256,
          output_sha256: outputSha256,
          missing_bytes: !ok,
          exit_code: entry.exitCode,
        });
        return ok ? { kind: "tool_invocation" as const, filename } : undefined;
      })();
      enqueue(result.then(() => {}));
      return result;
    },
    async recordManifest(entry) {
      if (entry.missing) {
        (deps.errlog || deps.log)("freeze", "manifest could not be built; recording missing bytes", {
          kind: entry.kind,
        });
        await postRunLedger("manifests", ctx, deps, {
          kind: entry.kind,
          digest: entry.digest,
          key: "",
          size_bytes: 0,
          input_count: entry.inputCount,
          verified: false,
          missing: true,
        });
        return { verified: false, missing: true, digest: entry.digest, key: "" };
      }
      const filename = `${entry.kind}-${entry.digest}.json`;
      const uploaded = await uploadArtifactResult(
        { kind: "manifest", filename, bytes: entry.bytes },
        ctx,
        deps,
        state,
      );
      let verified = false;
      if (uploaded.ok) {
        verified = await verifyReadBack(ctx, deps, uploaded.key, entry.digest, entry.bytes.byteLength);
      }
      const missing = !uploaded.ok || !verified;
      if (!uploaded.ok) {
        (deps.errlog || deps.log)("freeze", "manifest upload failed; recording missing bytes", {
          kind: entry.kind,
          digest: entry.digest,
        });
      } else if (!verified) {
        (deps.errlog || deps.log)("freeze", "manifest read-back mismatch; recording missing bytes", {
          kind: entry.kind,
          digest: entry.digest,
          key: uploaded.key,
        });
      }
      await postRunLedger("manifests", ctx, deps, {
        kind: entry.kind,
        digest: entry.digest,
        key: uploaded.key,
        size_bytes: entry.bytes.byteLength,
        input_count: entry.inputCount,
        verified,
        missing,
      });
      return { verified, missing, digest: entry.digest, key: uploaded.key };
    },
    recordDiff(diff, opts) {
      if (diffCaptured || !diff) return;
      diffCaptured = true;
      const truncated = opts?.truncated === true;
      void recordArtifact(
        "diff",
        "diff.json",
        new TextEncoder().encode(JSON.stringify({ diff, truncated, recorded_at: new Date().toISOString() })),
      );
    },
    setStage(stage, scope) {
      currentStage = stage;
      currentScope = scope ?? "";
    },
    recordSummary(payload) {
      if (!payload || typeof payload !== "object") return;
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      void recordArtifactWithPayload("summary", "summary.json", bytes, payload);
    },
    indexEntries: () => [...index],
    async flush() {
      // Settle every queued upload before posting the
      // batch. The per-artifact /index POSTs already ran
      // through uploadArtifact; the batch here is the
      // 222e end-of-run ledger with byte counts + digest.
      await Promise.all(pending);
      const batch = {
        job_name: ctx.jobName,
        artifacts: index,
        recorded_at: new Date().toISOString(),
      };
      await uploadArtifact(
        {
          kind: "telemetry",
          filename: "artifact-index.json",
          bytes: new TextEncoder().encode(JSON.stringify(batch)),
          indexEntryCount: batch.artifacts.length,
        },
        ctx,
        deps,
        state,
      );
    },
    async uploadRunLog(runLog, log) {
      const envelope = buildRunLogEnvelope(runLog, log);
      if (!envelope) return;
      await uploadArtifact(envelope, ctx, deps, state);
    },
    recordExpertFailure(experts) {
      if (!Array.isArray(experts) || experts.length === 0) return;
      if (expertFailureSent) return;
      expertFailureSent = true;
      try {
        // Same shape the artifact writer materializes to
        // expert-failures-detail.json (BOOP-63), so an operator
        // reading the uploaded bundle sees what a completed run's
        // on-disk bundle would have shown.
        const payload = experts.map((f) =>
          serializeExpertFailure(f?.name || "(unnamed)", f?.err),
        );
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        void recordArtifact("expert_failure", "expert-failures-detail.json", bytes);
      } catch (err) {
        // Failure-path discipline (BOOP-433 review F1): an encode
        // error here must never abort run()'s remaining failure
        // handling — degrade to a log line.
        const emit = deps.errlog || deps.log;
        emit("artifacts", "expert-failure bundle encode failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}

/**
 * postRunnerArtifactsIfAny is the BOOP-19 entry point
 * the runner's end-of-run path calls
 * (index.ts postRunnerTelemetryIfAny). It awaits every
 * pending artifact upload, then posts the batched index —
 * the artifact list with byte counts and sha256s.
 */
export function postRunnerArtifactsIfAny(
  runtime: ArtifactsRuntime | null | undefined,
): Promise<void> {
  if (!runtime) return Promise.resolve();
  return runtime.flush();
}

// --- BOOP-136: the persisted run log ------------------------------------

/**
 * Hard cap on the run.jsonl artifact. runLog is unbounded
 * today; a runaway run (retry loops, verbose tool output)
 * must not turn into a runaway artifact.
 */
export const RUN_LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * buildRunLogEnvelope encodes the accumulated runLog lines as
 * the `logs` artifact body, tail-truncated at 10 MB: if the
 * buffer exceeds the cap, the LAST lines that fit are kept
 * (the end is where failures live) and one JSON marker line is
 * prepended counting the dropped prefix. Returns null when the
 * run has no log lines — the caller skips silently.
 */
export function buildRunLogEnvelope(
  runLog: string[] | null | undefined,
  log: LogFn = () => {},
): ArtifactEnvelope | null {
  if (!Array.isArray(runLog) || runLog.length === 0) return null;
  const encoder = new TextEncoder();
  const full = encoder.encode(runLog.join("\n") + "\n");
  let bytes = full;
  if (full.byteLength > RUN_LOG_MAX_BYTES) {
    let budget = RUN_LOG_MAX_BYTES;
    let keepFrom = runLog.length;
    while (keepFrom > 0) {
      const lineBytes = encoder.encode(runLog[keepFrom - 1] ?? "").byteLength + 1;
      if (lineBytes > budget) break;
      budget -= lineBytes;
      keepFrom -= 1;
    }
    const dropped = keepFrom;
    const kept = runLog.slice(keepFrom);
    const marker = JSON.stringify({
      level: "INFO",
      stage: "logs",
      msg: `run.jsonl truncated, dropped first ${dropped} lines`,
    });
    bytes = encoder.encode(marker + "\n" + kept.join("\n") + "\n");
    // The truncation decision goes to stdout so it stays visible
    // even when the artifact upload itself fails.
    log("artifacts", "run.jsonl truncated", {
      dropped_lines: dropped,
      kept_lines: kept.length,
      cap_bytes: RUN_LOG_MAX_BYTES,
    });
  }
  return { kind: "logs", filename: "run.jsonl", bytes };
}
