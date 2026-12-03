// The local review's terminal progress model.
//
// The runner already emits the stage transitions that feed the admin
// stage waterfall. This module turns those transitions, plus a small
// set of structured runner logs, into one presentation-neutral state.
// The OpenTUI renderer and the plain-text renderer consume the same
// state, so a terminal can never claim a stage the runner did not
// report.

import { MERGE_SIGNAL_DERIVED } from "../lib/review-log-events.ts";

export const MACRO_STAGE_DEFINITIONS = [
  { id: "handshake", label: "Prepare" },
  { id: "fetch", label: "Repository" },
  { id: "sniff", label: "Review" },
  { id: "summary", label: "Write summary" },
  { id: "inlines", label: "Inline findings" },
  { id: "fix", label: "Auto-fix" },
  { id: "cleanup", label: "Retire prior review" },
] as const;

export type MacroStageId = (typeof MACRO_STAGE_DEFINITIONS)[number]["id"];

export type LocalStageStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "skipped";

export type StageEventStatus =
  | "unknown"
  | "running"
  | "passed"
  | "failed"
  | "retrying";

export type ReviewMeta = {
  pr: string;
  head: string;
  base: string;
  model: string;
  files: number | null;
  streamsDir?: string;
};

export type StageEvent = {
  id: string;
  scope: string;
  status: StageEventStatus;
  ended: boolean;
  attempts: number;
};

export type ProgressStage = {
  id: string;
  label: string;
  scope: string;
  status: LocalStageStatus;
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
  attempts: number;
};

export type ProgressWarning = {
  stage: string;
  message: string;
  detail?: string;
};

export type ActivityEvent = {
  atMs: number;
  level: string;
  stage: string;
  message: string;
  expert?: string;
};

export type RunnerLogRecord = {
  level?: string;
  stage?: string;
  msg?: string;
  [key: string]: unknown;
};

export type ProgressState = {
  meta: ReviewMeta;
  startedAtMs: number;
  macros: MacroStageId[];
  stages: Record<string, ProgressStage>;
  activeSubstage: ProgressStage | null;
  substageHistory: ProgressStage[];
  activity: ActivityEvent[];
  warnings: ProgressWarning[];
  latestEvent: string;
  completedExperts: string[];
  failedExperts: string[];
  expertTotal: number;
  findings: number;
  verdict: string | null;
  coverage: string | null;
  openBlocking: number;
};

const MACRO_IDS = new Set<string>(MACRO_STAGE_DEFINITIONS.map((s) => s.id));

export function stageLabel(id: string): string {
  const macro = MACRO_STAGE_DEFINITIONS.find((stage) => stage.id === id);
  if (macro) return macro.label;
  return id
    .split("-")
    .map((part) => {
      if (part === "pr" || part === "ste" || part === "ci") {
        return part.toUpperCase();
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function initialProgressState(
  meta: ReviewMeta,
  now: number = Date.now(),
): ProgressState {
  const stages: Record<string, ProgressStage> = {};
  for (const definition of MACRO_STAGE_DEFINITIONS) {
    stages[definition.id] = {
      id: definition.id,
      label: definition.label,
      scope: "",
      status: "pending",
      startedAtMs: null,
      endedAtMs: null,
      durationMs: null,
      attempts: 0,
    };
  }
  return {
    meta,
    startedAtMs: now,
    macros: MACRO_STAGE_DEFINITIONS.map((stage) => stage.id),
    stages,
    activeSubstage: null,
    substageHistory: [],
    activity: [],
    warnings: [],
    latestEvent: "starting",
    completedExperts: [],
    failedExperts: [],
    expertTotal: 0,
    findings: 0,
    verdict: null,
    coverage: null,
    openBlocking: 0,
  };
}

function applyStatus(stage: ProgressStage, status: StageEventStatus): void {
  switch (status) {
    case "running":
    case "retrying":
      stage.status = "running";
      return;
    case "passed":
      stage.status = "passed";
      return;
    case "failed":
      stage.status = "failed";
      return;
    case "unknown":
      return;
  }
}

export function applyStageEvent(
  state: ProgressState,
  event: StageEvent,
  now: number = Date.now(),
): ProgressState {
  const key = event.scope ? `${event.scope}/${event.id}` : event.id;
  const existing = state.stages[key];
  const stage: ProgressStage = existing
    ? { ...existing }
    : {
        id: event.id,
        label: stageLabel(event.id),
        scope: event.scope,
        status: "pending",
        startedAtMs: null,
        endedAtMs: null,
        durationMs: null,
        attempts: 0,
      };

  applyStatus(stage, event.status);
  if (event.attempts > 0) stage.attempts = event.attempts;
  if (stage.startedAtMs === null && stage.status === "running") {
    stage.startedAtMs = now;
  }
  if (event.ended || stage.status === "passed" || stage.status === "failed") {
    stage.endedAtMs = now;
    stage.durationMs =
      stage.startedAtMs === null ? 0 : Math.max(0, now - stage.startedAtMs);
  }
  state.stages[key] = stage;

  if (event.scope) {
    state.activeSubstage = stage;
    const historyIndex = state.substageHistory.findIndex(
      (item) => item.scope === event.scope && item.id === event.id,
    );
    if (historyIndex >= 0) state.substageHistory[historyIndex] = stage;
    else state.substageHistory.push(stage);
    state.latestEvent = `${stage.label} · ${event.status}`;
  } else if (MACRO_IDS.has(event.id)) {
    state.latestEvent = `${stage.label} · ${event.status}`;
  }
  return state;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function warningForLog(record: RunnerLogRecord): ProgressWarning | null {
  const stage = typeof record.stage === "string" ? record.stage : "review";
  const message = typeof record.msg === "string" ? record.msg : "unknown warning";
  const level = typeof record.level === "string" ? record.level.toUpperCase() : "INFO";

  // The local recorder intentionally has no receiver artifact runtime.
  // That local-only fact is not a review degradation.
  if (message === "artifacts runtime absent; freeze manifest not recorded") {
    return null;
  }

  const lowered = message.toLowerCase();
  const looksLikeFailure =
    /\b(failed|failure|unavailable|timed out|timeout|degraded|threw|error)\b/.test(
      lowered,
    );
  const expectedSkip =
    lowered.includes("flag off") ||
    lowered.includes("stage skipped") ||
    lowered.includes("skip (local review)");
  if (!looksLikeFailure || expectedSkip) return null;
  if (level !== "ERROR" && !looksLikeFailure) return null;

  const err = record.err;
  return {
    stage,
    message,
    ...(typeof err === "string" && err ? { detail: err } : {}),
  };
}

function activityForLog(
  record: RunnerLogRecord,
  now: number,
): ActivityEvent | null {
  const stage = typeof record.stage === "string" ? record.stage : "";
  const message = typeof record.msg === "string" ? record.msg : "";
  if (!stage || !message) return null;
  if (
    stage === "workflow" ||
    stage === "status" ||
    message.includes("outcome criteria evaluated")
  ) {
    return null;
  }
  const level = typeof record.level === "string" ? record.level : "INFO";
  const expert = typeof record.expert === "string" ? record.expert : undefined;
  return {
    atMs: now,
    level,
    stage,
    message,
    ...(expert ? { expert } : {}),
  };
}

export function applyRunnerLog(
  state: ProgressState,
  record: RunnerLogRecord,
  now: number = Date.now(),
): ProgressState {
  const stage = typeof record.stage === "string" ? record.stage : "";
  const message = typeof record.msg === "string" ? record.msg : "";

  if (stage === "dispatch" && message === "picked experts") {
    const names = stringArray(record.names);
    state.expertTotal = Math.max(state.expertTotal, names.length);
    state.latestEvent = `dispatch · ${names.length} experts selected`;
  } else if (stage === "dispatch" && message === "experts returned") {
    const names = stringArray(record.names);
    state.expertTotal = Math.max(state.expertTotal, names.length);
    state.latestEvent = `experts returned · ${names.length}`;
  } else if (
    stage === "expert" &&
    message.endsWith("resumed from snapshot")
  ) {
    const expert = typeof record.expert === "string" ? record.expert : "expert";
    if (record.recovered === true) {
      state.completedExperts = unique([...state.completedExperts, expert]);
      state.failedExperts = state.failedExperts.filter((name) => name !== expert);
      const count = typeof record.findingCount === "number" ? record.findingCount : 0;
      state.findings += count;
      state.latestEvent = `${expert} · resumed ${count} finding(s)`;
    } else if (record.recovered === false) {
      state.completedExperts = state.completedExperts.filter((name) => name !== expert);
      state.failedExperts = unique([...state.failedExperts, expert]);
      state.latestEvent = `${expert} · resumed without a recovered result`;
    } else {
      state.latestEvent = `${expert} · resumed from snapshot`;
    }
  } else if (stage === "expert" && message === "starting") {
    const expert = typeof record.expert === "string" ? record.expert : "expert";
    state.latestEvent = `${expert} · started`;
  } else if (stage === "expert" && message === "completed") {
    const expert = typeof record.expert === "string" ? record.expert : "expert";
    state.completedExperts = unique([...state.completedExperts, expert]);
    state.failedExperts = state.failedExperts.filter((name) => name !== expert);
    const count = typeof record.findings === "number" ? record.findings : 0;
    state.findings += count;
    state.latestEvent = `${expert} · completed · ${count} findings`;
  } else if (stage === "expert" && message === "failed") {
    const expert = typeof record.expert === "string" ? record.expert : "expert";
    state.failedExperts = unique([...state.failedExperts, expert]);
    state.latestEvent = `${expert} · failed`;
  } else if (stage === "classify" && message === "classified PR") {
    const type = typeof record.type === "string" ? record.type : "change";
    const confidence =
      typeof record.confidence === "string" ? record.confidence : "unknown";
    state.latestEvent = `classified · ${type} (${confidence})`;
  } else if (stage === "summary" && message === MERGE_SIGNAL_DERIVED) {
    const verdict = typeof record.verdict === "string" ? record.verdict : "complete";
    state.verdict = verdict;
    state.coverage =
      typeof record.coverage === "string" ? record.coverage : state.coverage;
    state.openBlocking =
      typeof record.open_blocking === "number" ? record.open_blocking : 0;
    state.latestEvent = `summary · ${verdict}`;
  }

  const activity = activityForLog(record, now);
  if (activity) {
    state.activity.push(activity);
    if (state.activity.length > 80) state.activity.shift();
  }

  const warning = warningForLog(record);
  if (warning) {
    const key = `${warning.stage}:${warning.message}:${warning.detail || ""}`;
    if (
      !state.warnings.some(
        (item) => `${item.stage}:${item.message}:${item.detail || ""}` === key,
      )
    ) {
      state.warnings.push(warning);
      state.latestEvent = `${warning.stage} · ${warning.message}`;
    }
  }
  return state;
}

export function formatDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "—";
  const ms = Math.max(0, durationMs);
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const totalSeconds = Math.floor(ms / 1_000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function elapsedMs(state: ProgressState, now: number = Date.now()): number {
  return Math.max(0, now - state.startedAtMs);
}

export function formatStageRow(
  stage: ProgressStage,
  now: number = Date.now(),
): string {
  const mark =
    stage.status === "passed"
      ? "✓"
      : stage.status === "failed"
        ? "✗"
        : stage.status === "running"
          ? "●"
          : stage.status === "skipped"
            ? "○"
            : "○";
  const duration =
    stage.durationMs ??
    (stage.status === "running" && stage.startedAtMs !== null
      ? Math.max(0, now - stage.startedAtMs)
      : null);
  const attempts = stage.attempts > 1 ? ` · ${stage.attempts} attempts` : "";
  return `${mark} ${stage.label}${attempts} · ${formatDuration(duration)}`;
}
