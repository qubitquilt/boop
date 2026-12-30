import type { LifecycleWaypoint, StageTimelineStage } from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";

export type TenantPhaseKey =
  | "queued"
  | "preparing"
  | "analyzing"
  | "publishing"
  | "completed";

export type TenantPhaseState =
  | "completed"
  | "current"
  | "failed"
  | "canceled"
  | "pending"
  | "skipped";

export type TenantPhase = {
  key: TenantPhaseKey;
  label: string;
  description: string;
  state: TenantPhaseState;
  durationMs: number | null;
  startedAt?: string;
  endedAt?: string;
};

export type TenantTimelineSummary = {
  headline: string;
  subline: string;
  completedCount: number;
  totalCount: number;
  progressPercent: number;
  tone: "succeeded" | "running" | "failed" | "canceled" | "waiting";
  totalDurationMs: number | null;
  hasStageData: boolean;
  phases: TenantPhase[];
};

export type TenantPhaseInput = {
  status: string;
  stages: StageTimelineStage[];
  waypoints: LifecycleWaypoint[];
  startedAt?: string;
  enqueuedAt?: string;
  endedAt?: string;
  durationMs?: number;
  now?: number | null;
};

type WorkPhaseKey = "preparing" | "analyzing" | "publishing";

const PREPARING_MACRO_STAGES = new Set(["handshake", "fetch", "clone", "gate"]);
const PUBLISHING_MACRO_STAGES = new Set(["summary", "inlines", "fix", "cleanup"]);

const PHASE_COPY: Record<WorkPhaseKey, { label: string; description: string }> = {
  preparing: {
    label: "Preparing",
    description: "Setting up the workspace and fetching changes",
  },
  analyzing: {
    label: "Analyzing",
    description: "Reviewing code changes and verifying findings",
  },
  publishing: {
    label: "Summarizing & posting",
    description: "Writing the summary and posting feedback",
  },
};

const WORK_PHASE_ORDER: readonly WorkPhaseKey[] = [
  "preparing",
  "analyzing",
  "publishing",
];

function classifyStage(stage: StageTimelineStage): WorkPhaseKey {
  if (!stage.scope) {
    if (PREPARING_MACRO_STAGES.has(stage.stage)) return "preparing";
    if (PUBLISHING_MACRO_STAGES.has(stage.stage)) return "publishing";
    if (stage.stage === "sniff") return "analyzing";
  }
  // Scoped sub-stages (e.g. `sniff/*`) and any unrecognized future stages
  // generalize cleanly into Analyzing without leaking internal identifiers.
  return "analyzing";
}

function parseMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

function pickPreferredStages(stages: StageTimelineStage[]): StageTimelineStage[] {
  const macro = stages.filter((s) => !s.scope);
  return macro.length > 0 ? macro : stages;
}

/**
 * Whether any phase owns stages whose own state will be current (active or
 * unfinished). The empty-phase fallback must not mark an earlier phase
 * current when a later phase already owns the active stage.
 */
function hasStageOwnedCurrent(
  bucketed: Record<WorkPhaseKey, StageTimelineStage[]>,
): boolean {
  return WORK_PHASE_ORDER.some((key) => {
    const preferred = pickPreferredStages(bucketed[key]);
    return (
      preferred.length > 0 &&
      !preferred.some((s) => s.status === "failed") &&
      !preferred.every((s) => s.status === "passed")
    );
  });
}

function computePhaseBounds(
  stages: StageTimelineStage[],
  state: TenantPhaseState,
  now: number | null | undefined,
): { startedAt?: string; endedAt?: string; durationMs: number | null } {
  const preferred = pickPreferredStages(stages);
  if (preferred.length === 0) return { durationMs: null };

  let minStartMs: number | null = null;
  let minStartIso: string | undefined;
  let maxEndMs: number | null = null;
  let maxEndIso: string | undefined;
  let allHaveEnd = true;
  let summedDuration = 0;
  let hasSummedDuration = false;

  for (const s of preferred) {
    const startMs = parseMs(s.started_at);
    if (startMs !== null && (minStartMs === null || startMs < minStartMs)) {
      minStartMs = startMs;
      minStartIso = s.started_at;
    }
    const endMs = parseMs(s.ended_at);
    if (endMs !== null) {
      if (maxEndMs === null || endMs > maxEndMs) {
        maxEndMs = endMs;
        maxEndIso = s.ended_at;
      }
    } else {
      allHaveEnd = false;
    }
    if (typeof s.duration_ms === "number" && Number.isFinite(s.duration_ms) && s.duration_ms >= 0) {
      summedDuration += s.duration_ms;
      hasSummedDuration = true;
    }
  }

  let durationMs: number | null = null;
  if (minStartMs !== null && maxEndMs !== null && allHaveEnd && maxEndMs >= minStartMs) {
    durationMs = maxEndMs - minStartMs;
  } else if (hasSummedDuration) {
    durationMs = summedDuration;
  } else if (state === "current" && minStartMs !== null && now != null && Number.isFinite(now)) {
    durationMs = Math.max(0, now - minStartMs);
  }

  return {
    startedAt: minStartIso,
    endedAt: allHaveEnd ? maxEndIso : undefined,
    durationMs,
  };
}

function findEarliestWaypointTime(
  waypoints: LifecycleWaypoint[],
  keys: readonly string[],
): string | undefined {
  let bestIso: string | undefined;
  let bestMs: number | null = null;
  for (const wp of waypoints) {
    if (!keys.includes(wp.key)) continue;
    const ms = parseMs(wp.at);
    if (ms !== null && (bestMs === null || ms < bestMs)) {
      bestMs = ms;
      bestIso = wp.at;
    }
  }
  return bestIso;
}

function resolveTotalDurationMs(input: TenantPhaseInput): number | null {
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    return input.durationMs;
  }
  const start = parseMs(input.startedAt);
  const end = parseMs(input.endedAt);
  if (start !== null && end !== null && end >= start) {
    return end - start;
  }
  return null;
}

function isRunTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "canceled";
}

function buildQueuedPhase(input: TenantPhaseInput): TenantPhase {
  const { status, stages, waypoints, startedAt, enqueuedAt, now } = input;
  const queuedAt =
    enqueuedAt ||
    findEarliestWaypointTime(waypoints, ["enqueued"]) ||
    findEarliestWaypointTime(waypoints, ["received"]);
  const queuedMs = parseMs(queuedAt);
  const startedMs = parseMs(startedAt);
  const preStartFailed =
    stages.length === 0 &&
    waypoints.some(
      (wp) =>
        (wp.key === "received" || wp.key === "routed" || wp.key === "enqueued") &&
        wp.state === "failed",
    );

  let state: TenantPhaseState;
  if (status === "queued" || (status === "pending" && stages.length === 0)) {
    state = "current";
  } else if (preStartFailed && status === "failed") {
    state = "failed";
  } else if (status === "canceled" && stages.length === 0 && startedMs === null) {
    state = "canceled";
  } else {
    state = "completed";
  }

  let durationMs: number | null = null;
  if (queuedMs !== null && startedMs !== null && startedMs >= queuedMs && state === "completed") {
    durationMs = startedMs - queuedMs;
  } else if (state === "current" && queuedMs !== null && now != null && Number.isFinite(now)) {
    durationMs = Math.max(0, now - queuedMs);
  }

  return {
    key: "queued",
    label: "Queued",
    description:
      state === "current"
        ? "Waiting for an available review slot"
        : "Accepted and queued for execution",
    state,
    durationMs,
    startedAt: queuedAt,
    endedAt: state === "completed" ? startedAt : undefined,
  };
}

function buildTerminalPhase(input: TenantPhaseInput): TenantPhase {
  const { status, endedAt, waypoints } = input;
  const completedAt =
    endedAt || findEarliestWaypointTime(waypoints, ["completed", "failed", "canceled"]);

  if (status === "succeeded") {
    return {
      key: "completed",
      label: "Completed",
      description: "Review finished",
      state: "completed",
      durationMs: null,
      endedAt: completedAt,
    };
  }
  if (status === "failed") {
    return {
      key: "completed",
      label: "Failed",
      description: "Review did not complete",
      state: "failed",
      durationMs: null,
      endedAt: completedAt,
    };
  }
  if (status === "canceled") {
    return {
      key: "completed",
      label: "Canceled",
      description: "Review was canceled",
      state: "canceled",
      durationMs: null,
      endedAt: completedAt,
    };
  }
  return {
    key: "completed",
    label: "Completed",
    description: "Waiting for review to finish",
    state: "pending",
    durationMs: null,
  };
}

export function buildTenantTimelineSummary(input: TenantPhaseInput): TenantTimelineSummary {
  const { status, stages, now } = input;
  const hasStageData = stages.length > 0;
  const terminal = isRunTerminal(status);
  const totalDurationMs = resolveTotalDurationMs(input);
  const queuedPhase = buildQueuedPhase(input);
  const terminalPhase = buildTerminalPhase(input);

  // Legacy terminal runs without stage rows only show Queued + terminal state
  // rather than fabricating progress for phases that were never recorded.
  if (terminal && !hasStageData) {
    const phases = [queuedPhase, terminalPhase];
    const tone: TenantTimelineSummary["tone"] =
      status === "succeeded"
        ? "succeeded"
        : status === "failed"
          ? "failed"
          : "canceled";
    const headline =
      status === "succeeded"
        ? totalDurationMs !== null
          ? `Completed in ${fmtDuration(totalDurationMs)}`
          : "Completed"
        : status === "failed"
          ? "Review failed"
          : "Review canceled";
    return {
      headline,
      subline:
        totalDurationMs !== null && status !== "succeeded"
          ? `Stopped after ${fmtDuration(totalDurationMs)}`
          : "High-level review outcome",
      completedCount: status === "succeeded" ? phases.length : phases.filter((p) => p.state === "completed").length,
      totalCount: phases.length,
      progressPercent: status === "succeeded" ? 100 : 50,
      tone,
      totalDurationMs,
      hasStageData: false,
      phases,
    };
  }

  const bucketed: Record<WorkPhaseKey, StageTimelineStage[]> = {
    preparing: [],
    analyzing: [],
    publishing: [],
  };
  for (const stage of stages) {
    bucketed[classifyStage(stage)].push(stage);
  }

  const rawStates: Record<WorkPhaseKey, TenantPhaseState> = {
    preparing: "pending",
    analyzing: "pending",
    publishing: "pending",
  };

  const stageOwnedCurrent = hasStageOwnedCurrent(bucketed);
  let assignedFallbackCurrent = false;
  let stopped = false;

  for (const key of WORK_PHASE_ORDER) {
    const phaseStages = pickPreferredStages(bucketed[key]);
    if (stopped) {
      rawStates[key] = terminal ? "skipped" : "pending";
      continue;
    }

    if (phaseStages.length === 0) {
      if (status === "succeeded") {
        rawStates[key] = "completed";
      } else if (status === "failed" || status === "canceled") {
        rawStates[key] = "skipped";
      } else if (status === "running" && !assignedFallbackCurrent && !stageOwnedCurrent) {
        rawStates[key] = "current";
        assignedFallbackCurrent = true;
      } else if (status === "parked" && !assignedFallbackCurrent && stages.length === 0) {
        rawStates[key] = "current";
        assignedFallbackCurrent = true;
      } else {
        rawStates[key] = "pending";
      }
      continue;
    }

    const hasFailed = phaseStages.some((s) => s.status === "failed");
    const hasActive = phaseStages.some(
      (s) => s.status === "running" || s.status === "retrying",
    );
    const allPassed = phaseStages.every((s) => s.status === "passed");

    if (hasFailed) {
      rawStates[key] = "failed";
      stopped = true;
    } else if (hasActive && !terminal) {
      rawStates[key] = "current";
      assignedFallbackCurrent = true;
    } else if (allPassed) {
      rawStates[key] = "completed";
    } else if (status === "succeeded") {
      rawStates[key] = "completed";
    } else if (status === "failed") {
      rawStates[key] = "failed";
      stopped = true;
    } else if (status === "canceled") {
      rawStates[key] = "canceled";
      stopped = true;
    } else if (!terminal) {
      rawStates[key] = "current";
      assignedFallbackCurrent = true;
    } else {
      rawStates[key] = "pending";
    }
  }

  // If a run is parked mid-execution with completed phases and none marked
  // current yet, mark the first pending phase as current.
  if (status === "parked" && !assignedFallbackCurrent && !stopped) {
    const firstPending = WORK_PHASE_ORDER.find((key) => rawStates[key] === "pending");
    if (firstPending) {
      rawStates[firstPending] = "current";
    }
  }

  const workPhases: TenantPhase[] = WORK_PHASE_ORDER.map((key) => {
    const state = rawStates[key];
    const bounds = computePhaseBounds(bucketed[key], state, now);
    return {
      key,
      label: PHASE_COPY[key].label,
      description: PHASE_COPY[key].description,
      state,
      durationMs: bounds.durationMs,
      startedAt: bounds.startedAt,
      endedAt: bounds.endedAt,
    };
  });

  const phases: TenantPhase[] = [queuedPhase, ...workPhases, terminalPhase];
  const totalCount = phases.length;
  const completedCount = phases.filter((p) => p.state === "completed").length;
  const currentPhase = phases.find((p) => p.state === "current");
  const failedPhase = workPhases.find((p) => p.state === "failed");

  let progressPercent = Math.round((completedCount / totalCount) * 100);
  if (status === "succeeded") {
    progressPercent = 100;
  } else if (currentPhase && progressPercent < 95) {
    progressPercent = Math.min(95, progressPercent + Math.round(50 / totalCount));
  }

  let tone: TenantTimelineSummary["tone"];
  let headline: string;
  let subline: string;

  if (status === "succeeded") {
    tone = "succeeded";
    headline =
      totalDurationMs !== null
        ? `Completed in ${fmtDuration(totalDurationMs)}`
        : "Completed";
    subline = `All ${totalCount} phases finished`;
  } else if (status === "failed") {
    tone = "failed";
    headline = failedPhase
      ? `Stopped during ${failedPhase.label}`
      : "Review failed";
    subline =
      totalDurationMs !== null
        ? `Failed after ${fmtDuration(totalDurationMs)}`
        : "See the Summary tab for available results";
  } else if (status === "canceled") {
    tone = "canceled";
    headline = "Review canceled";
    subline =
      totalDurationMs !== null
        ? `Canceled after ${fmtDuration(totalDurationMs)}`
        : "This review stopped before completing";
  } else if (status === "parked") {
    tone = "waiting";
    headline = "Waiting to resume";
    subline = currentPhase
      ? `Paused at ${currentPhase.label}`
      : `${completedCount} of ${totalCount} phases complete`;
  } else if (status === "queued" || (status === "pending" && stages.length === 0)) {
    tone = "waiting";
    headline = "Queued for review";
    subline = "Waiting for an available review slot";
  } else {
    tone = "running";
    headline = currentPhase
      ? `${currentPhase.label}: in progress`
      : "Review in progress";
    subline = `${completedCount} of ${totalCount} phases complete`;
  }

  return {
    headline,
    subline,
    completedCount,
    totalCount,
    progressPercent,
    tone,
    totalDurationMs,
    hasStageData,
    phases,
  };
}
