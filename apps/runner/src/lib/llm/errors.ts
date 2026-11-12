// Error shaping shared by every model call.
//
// These helpers used to live in the OpenRouter SDK wrapper. They are
// backend-neutral: the wrapped Error keeps `statusCode` / `errorBody`
// so isPermanent402 (the credit-exhaustion fail-fast) and the artifact
// serializer read the same fields whichever provider produced the
// failure.

import { stampErrorContext } from "../openrouter/telemetry.ts";

const ABORT_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AbortError",
  "TimeoutError",
  "RequestTimeoutError",
]);

// BOOP-386: permanent 402 — account out of credits, never retry.
export function isPermanent402(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const e = err as { statusCode?: unknown; errorBody?: unknown; body?: unknown };
  if (e.statusCode !== 402) return false;
  const raw = String(e.errorBody ?? e.body ?? "");
  return raw.includes("limit_source") && raw.includes("openrouter_credits");
}

/**
 * BOOP-386: the one fail-fast guard the degradation consumers share.
 * A permanent 402 logs once, stamps `nonRetryable`, and throws; the
 * stage retry helper honours the stamp and does not burn the remaining
 * attempts on a dead account.
 */
export function rethrowIfPermanent402(
  err: unknown,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
  stage: string,
  extra?: Record<string, unknown>,
): void {
  if (!isPermanent402(err)) return;
  log(stage, "permanent 402 (credits exhausted); failing fast", {
    err: String(err instanceof Error ? err.message : err),
    errorName: err instanceof Error ? err.name : undefined,
    ...extra,
  });
  if (err != null && typeof err === "object") {
    (err as { nonRetryable?: boolean }).nonRetryable = true;
  }
  throw err;
}

export function isAbortError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "name" in err &&
    typeof (err as { name?: unknown }).name === "string" &&
    ABORT_ERROR_NAMES.has((err as { name: string }).name)
  );
}

export type WrappedError = Error & {
  statusCode?: number;
  errorContentType?: string;
  errorBody?: string;
  durationMs?: number;
  raw?: string;
  stackDetail?: string;
};

export function wrapSdkError(
  err: unknown,
  startedAt: number,
  label = "OpenRouter",
): WrappedError {
  const e = err as { statusCode?: number; message?: unknown; body?: unknown; contentType?: unknown; stack?: string };
  const status = e && typeof e === "object" && "statusCode" in e ? e.statusCode : undefined;
  const message = e && typeof e === "object" && "message" in e ? String(e.message) : String(err);
  const body = e && typeof e === "object" && "body" in e ? String(e.body).slice(0, 500) : undefined;
  const contentType =
    e && typeof e === "object" && "contentType" in e ? String(e.contentType) : undefined;
  const raw = (() => {
    try {
      return JSON.stringify(err, Object.getOwnPropertyNames(err as object));
    } catch {
      return undefined;
    }
  })();
  const stackDetail =
    e && typeof e === "object" && typeof e.stack === "string"
      ? e.stack.split("\n").slice(0, 5).join("\n")
      : undefined;
  const wrappedErr = new Error(
    `${label} completion failed${status ? ` (${status})` : ""}: ${message}`,
  ) as WrappedError;
  stampErrorContext(wrappedErr, status, contentType, body, Date.now() - startedAt);
  wrappedErr.raw = raw;
  wrappedErr.stackDetail = stackDetail;
  return wrappedErr;
}

export type SerializedExpertFailure = {
  schema: "boop-expert-failure/v1";
  name: string;
  error: {
    message: string;
    name: string;
    statusCode?: number;
    contentType?: string;
    body?: string;
    durationMs?: number;
    raw?: string;
    stackDetail?: string;
    retryAfterMs?: number;
  };
};

const SERIALIZED_BODY_CAP = 2_000;
const SERIALIZED_RAW_CAP = 4_000;

function parseRetryAfterMs(headers: unknown): number | null {
  if (
    !headers ||
    typeof headers !== "object" ||
    typeof (headers as { get?: unknown }).get !== "function"
  ) {
    return null;
  }
  const h = headers as { get(name: string): string | null };
  const ms = h.get("retry-after-ms");
  if (ms) {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const sec = h.get("retry-after");
  if (sec) {
    const n = Number(sec);
    if (Number.isFinite(n) && n >= 0) return Math.ceil(n * 1000);
    const d = Date.parse(sec);
    if (Number.isFinite(d)) {
      const delta = d - Date.now();
      if (delta > 0) return delta;
    }
  }
  return null;
}

/** BOOP-63: JSON-safe shape for the on-disk failure artifact. */
export function serializeExpertFailure(
  expertName: string,
  thrown: unknown,
): SerializedExpertFailure {
  const out: SerializedExpertFailure = {
    schema: "boop-expert-failure/v1",
    name: expertName,
    error: { message: "(unknown error)", name: "Error" },
  };
  if (thrown instanceof Error) {
    out.error.message = thrown.message;
    out.error.name = thrown.name;
    const t = thrown as unknown as {
      statusCode?: unknown;
      contentType?: unknown;
      errorBody?: unknown;
      errorContentType?: unknown;
      durationMs?: unknown;
      raw?: unknown;
      stackDetail?: unknown;
      headers?: unknown;
      stack?: unknown;
    };
    if (typeof t.statusCode === "number") out.error.statusCode = t.statusCode;
    if (typeof t.contentType === "string") out.error.contentType = t.contentType;
    else if (typeof t.errorContentType === "string") {
      out.error.contentType = t.errorContentType;
    }
    if (typeof t.errorBody === "string") {
      out.error.body =
        t.errorBody.length > SERIALIZED_BODY_CAP
          ? t.errorBody.slice(0, SERIALIZED_BODY_CAP) + "...(truncated)"
          : t.errorBody;
    }
    if (typeof t.durationMs === "number") out.error.durationMs = t.durationMs;
    if (typeof t.raw === "string") {
      out.error.raw =
        t.raw.length > SERIALIZED_RAW_CAP
          ? t.raw.slice(0, SERIALIZED_RAW_CAP) + "...(truncated)"
          : t.raw;
    }
    if (typeof t.stackDetail === "string") out.error.stackDetail = t.stackDetail;
    else if (typeof t.stack === "string") {
      out.error.stackDetail = t.stack.split("\n").slice(0, 5).join("\n");
    }
    const retryAfter = parseRetryAfterMs(t.headers);
    if (retryAfter !== null) out.error.retryAfterMs = retryAfter;
  } else if (typeof thrown === "string") {
    out.error.message = thrown;
  } else if (thrown && typeof thrown === "object") {
    try {
      const json = JSON.stringify(thrown);
      out.error.message =
        json && json.length > SERIALIZED_BODY_CAP
          ? json.slice(0, SERIALIZED_BODY_CAP) + "...(truncated)"
          : json;
    } catch {
      out.error.message = "[unserialisable object]";
    }
  } else if (thrown !== null && thrown !== undefined) {
    out.error.message = String(thrown);
  }
  return out;
}
