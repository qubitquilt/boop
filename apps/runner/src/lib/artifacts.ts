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

export type ArtifactKind =
  | "prompt"
  | "response"
  | "diff"
  | "tool_invocation"
  | "telemetry";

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

export async function uploadArtifact(
  envelope: ArtifactEnvelope,
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
): Promise<void> {
  if (state.circuitBreakerOpen()) {
    deps.log("artifacts", "skip (circuit-breaker open)", { kind: envelope.kind });
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken || !ctx.jobName) {
    return;
  }
  const base = `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(ctx.jobName)}/artifacts`;
  try {
    const presign = await postJson(deps, `${base}/presign`, ctx.dashboardToken, {
      kind: envelope.kind,
      filename: envelope.filename ?? `${envelope.kind}.json`,
      retention_days: envelope.retentionDays ?? 0,
    });
    if (!presign.url) {
      return;
    }
    await putBytes(deps, presign.url, envelope.bytes, deps.log);
    await postJson(deps, `${base}/index`, ctx.dashboardToken, {
      kind: envelope.kind,
      key: presign.key,
      size_bytes: envelope.bytes.byteLength,
      sha256: await sha256Hex(envelope.bytes),
    });
    state.recordSuccess();
  } catch (err) {
    state.recordFailure();
    const emit = deps.errlog || deps.log;
    emit("artifacts", "upload failed", {
      kind: envelope.kind,
      err: err instanceof Error ? err.message : String(err),
      failure_count: state.failureCount(),
    });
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
  },
  ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  deps: ArtifactsDeps,
  state: ArtifactState,
  log: LogFn,
): Promise<void> {
  const payload = {
    stage: envelope.stage,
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
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

/**
 * postRunnerArtifactsIfAny is the BOOP-222f entry point
 * the runner's end-of-run path calls. It aggregates any
 * pending artifact index entries and posts a single
 * index batch. Today the index is implicit (each
 * uploadArtifact already POSTs /index), so this helper
 * is a no-op placeholder retained for the future
 * batch-shaped index.
 */
export function postRunnerArtifactsIfAny(
  _ctx: { jobName: string; dashboardUrl: string; dashboardToken: string },
  _deps: ArtifactsDeps,
  _state: ArtifactState,
): Promise<void> {
  return Promise.resolve();
}
