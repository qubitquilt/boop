import { fmtDuration } from "../lib/duration";

/**
 * Normalized live-polling state for a run across both consoles (#1050).
 *
 * - `"running"`  — a Job is actively executing (maps from `"running"` and legacy `"pending"`).
 * - `"queued"`   — waiting in the tenant queue for a concurrency slot.
 * - `"parked"`   — paused/parked waiting to resume; no Job is emitting spans.
 * - `"terminal"` — finished (`succeeded`, `failed`, `canceled`, or unknown terminal status).
 */
export type RunLiveState = "running" | "queued" | "parked" | "terminal";

/** State-adaptive run-status polling intervals (ms). */
export const RUN_POLL_INTERVAL_MS = {
  running: 5_000,
  queued: 15_000,
  parked: 30_000,
} as const;

/** Default fallback execution deadline (60 min) when the run carries no explicit timeout. */
export const DEFAULT_RUNNING_DEADLINE_MS = 60 * 60_000;

/** Default fallback waiting deadline (2 h) for queued/parked runs when no explicit deadline is present. */
export const DEFAULT_WAITING_DEADLINE_MS = 2 * 60 * 60_000;

/** Map a wire run status into the four-way live-polling state. */
export function toRunLiveState(status: string | null | undefined): RunLiveState {
  switch (status) {
    case "running":
    case "pending":
      return "running";
    case "queued":
      return "queued";
    case "parked":
      return "parked";
    default:
      return "terminal";
  }
}

/** True while a run can still transition (queued, parked, or running). */
export function isLiveRunState(state: RunLiveState): boolean {
  return state !== "terminal";
}

/** State-adaptive run-status poll interval in ms, or null once terminal. */
export function runStatusPollIntervalMs(state: RunLiveState): number | null {
  switch (state) {
    case "running":
      return RUN_POLL_INTERVAL_MS.running;
    case "queued":
      return RUN_POLL_INTERVAL_MS.queued;
    case "parked":
      return RUN_POLL_INTERVAL_MS.parked;
    case "terminal":
      return null;
  }
}

export type RunDeadlineInput = {
  /** Explicit wall-clock deadline (ISO timestamp or epoch ms), if the run carries one. */
  deadlineAt?: string | number | null;
  /** Run's own timeout budget in seconds (e.g. `active_deadline_seconds`), if present. */
  activeDeadlineSeconds?: number | null;
  /** Run's own timeout budget in milliseconds, if present. */
  timeoutMs?: number | null;
  /** Run execution start timestamp (`started_at`), if present. */
  startedAt?: string | null;
  /** Run enqueue timestamp (`enqueued_at`), if present. */
  enqueuedAt?: string | null;
  /** Normalized live state, used to pick the anchor and fallback window. */
  liveState: RunLiveState;
  /** Reference epoch ms when no timestamp anchor is parseable. Defaults to Date.now(). */
  now?: number;
};

function parseTimestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Derive a wall-clock polling deadline (epoch ms) from the run's own
 * deadline or timeout budget, falling back to a state-appropriate window
 * anchored on `startedAt` / `enqueuedAt` (or `now` when absent).
 */
export function resolveRunDeadlineMs(input: RunDeadlineInput): number {
  const explicitDeadline = parseTimestampMs(input.deadlineAt);
  if (explicitDeadline !== null) return explicitDeadline;

  const now = input.now ?? Date.now();
  const startedMs = parseTimestampMs(input.startedAt);
  const enqueuedMs = parseTimestampMs(input.enqueuedAt);

  const anchor =
    input.liveState === "running"
      ? (startedMs ?? enqueuedMs ?? now)
      : input.liveState === "queued" || input.liveState === "parked"
        ? (enqueuedMs ?? startedMs ?? now)
        : now;

  let budgetMs: number;
  if (typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    budgetMs = input.timeoutMs;
  } else if (
    typeof input.activeDeadlineSeconds === "number" &&
    Number.isFinite(input.activeDeadlineSeconds) &&
    input.activeDeadlineSeconds > 0
  ) {
    budgetMs = input.activeDeadlineSeconds * 1000;
  } else {
    budgetMs =
      input.liveState === "running"
        ? DEFAULT_RUNNING_DEADLINE_MS
        : DEFAULT_WAITING_DEADLINE_MS;
  }

  return anchor + budgetMs;
}

export type LiveStateNotice = {
  heading: string;
  detail?: string;
};

/** Status copy for non-running live states (`queued` and `parked`). */
export function liveStateStatusCopy(
  liveState: RunLiveState,
  context?: {
    enqueuedAt?: string | null;
    waitingOn?: string | null;
    now?: number | null;
  },
): LiveStateNotice | null {
  if (liveState === "queued") {
    const parts: string[] = [];
    if (context?.waitingOn) parts.push(`Waiting on ${context.waitingOn}.`);
    const enqueuedMs = parseTimestampMs(context?.enqueuedAt);
    if (enqueuedMs !== null && context?.now != null) {
      parts.push(`Queued for ${fmtDuration(Math.max(0, context.now - enqueuedMs))}.`);
    }
    parts.push("Timeline updates will start automatically once execution begins.");
    return {
      heading: "Queued — waiting for an available review slot.",
      detail: parts.join(" "),
    };
  }
  if (liveState === "parked") {
    const detail = context?.waitingOn
      ? `Waiting on ${context.waitingOn}. Execution updates will resume automatically when the run continues.`
      : "Execution updates will resume automatically when the run continues.";
    return {
      heading: "Parked — waiting to resume.",
      detail,
    };
  }
  return null;
}

/** Explicit notice shown when a run stays live past its derived polling deadline. */
export function deadlineExceededCopy(liveState: RunLiveState): string {
  switch (liveState) {
    case "queued":
      return "This run is still queued past its expected live window. Automatic updates have stopped; reload to check again.";
    case "parked":
      return "This run is still parked past its expected live window. Automatic updates have stopped; reload to check again.";
    case "running":
      return "This run is still running past its expected deadline. Automatic updates have stopped; reload to check again.";
    case "terminal":
      return "Automatic updates stopped after the run deadline.";
  }
}
