"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { cn } from "../lib/utils";
import { isLiveRunState, type RunLiveState } from "./live-state";

const STORAGE_PREFIX = "boop:run-live-paused:";
const memoryPauseStore = new Map<string, boolean>();

/** Read the persisted paused state for one run (survives tab switches). */
export function readLivePaused(runId: string): boolean {
  const fromMemory = memoryPauseStore.get(runId);
  if (fromMemory !== undefined) return fromMemory;
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      const stored = window.sessionStorage.getItem(`${STORAGE_PREFIX}${runId}`);
      if (stored === "1") {
        memoryPauseStore.set(runId, true);
        return true;
      }
      if (stored === "0") {
        memoryPauseStore.set(runId, false);
        return false;
      }
    }
  } catch {
    // sessionStorage unavailable (private browsing or SSR).
  }
  return false;
}

/** Persist the paused state for one run across tab switches. */
export function writeLivePaused(runId: string, paused: boolean): void {
  memoryPauseStore.set(runId, paused);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(`${STORAGE_PREFIX}${runId}`, paused ? "1" : "0");
    }
  } catch {
    // Ignore storage quota or security errors; memory store still holds the value.
  }
}

/** Clear persisted pause state (for tests). */
export function clearLivePaused(runId?: string): void {
  if (runId === undefined) {
    memoryPauseStore.clear();
    try {
      if (typeof window !== "undefined" && window.sessionStorage) {
        const keysToRemove: string[] = [];
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const key = window.sessionStorage.key(i);
          if (key?.startsWith(STORAGE_PREFIX)) keysToRemove.push(key);
        }
        for (const key of keysToRemove) window.sessionStorage.removeItem(key);
      }
    } catch {
      // Ignore storage errors.
    }
    return;
  }
  memoryPauseStore.delete(runId);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.removeItem(`${STORAGE_PREFIX}${runId}`);
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Shared pause/resume state for a run detail page (WCAG 2.2.2).
 * Persists across tab switches via sessionStorage + module memory.
 */
export function useLivePause(runId: string) {
  const [paused, setPausedState] = useState<boolean>(() => readLivePaused(runId));

  useEffect(() => {
    setPausedState(readLivePaused(runId));
  }, [runId]);

  const setPaused = useCallback(
    (next: boolean) => {
      writeLivePaused(runId, next);
      setPausedState(next);
    },
    [runId],
  );

  const togglePaused = useCallback(() => {
    setPausedState((current) => {
      const next = !current;
      writeLivePaused(runId, next);
      return next;
    });
  }, [runId]);

  return { paused, setPaused, togglePaused };
}

export type LiveToggleProps = {
  liveState: RunLiveState;
  paused: boolean;
  onToggle: () => void;
  deadlineExceeded?: boolean;
  className?: string;
  testId?: string;
};

function liveAnnouncement(
  liveState: RunLiveState,
  paused: boolean,
  deadlineExceeded: boolean,
): string {
  if (liveState === "terminal") return "Run completed. Live updates stopped.";
  if (deadlineExceeded) return "Live updates stopped after the run deadline.";
  if (paused) return "Live updates paused.";
  if (liveState === "queued") return "Live updates active while queued.";
  if (liveState === "parked") return "Live updates active while parked.";
  return "Live updates active.";
}

/**
 * Visible "Live" pause/resume toggle control for auto-updating run views
 * (WCAG 2.2.2). Announces state changes to screen readers and disables
 * automatically once the run becomes terminal.
 */
export function LiveToggle({
  liveState,
  paused,
  onToggle,
  deadlineExceeded = false,
  className,
  testId,
}: LiveToggleProps): ReactNode {
  const live = isLiveRunState(liveState);
  const active = live && !paused && !deadlineExceeded;
  const announcement = liveAnnouncement(liveState, paused, deadlineExceeded);

  const label = !live
    ? "Live (done)"
    : deadlineExceeded
      ? "Live (stopped)"
      : paused
        ? "Live (paused)"
        : "Live";

  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <button
        type="button"
        data-boop-touch=""
        data-testid={testId ?? "live-toggle"}
        aria-pressed={active}
        disabled={!live}
        onClick={onToggle}
        title={
          !live
            ? "Run has finished"
            : paused
              ? "Resume live updates"
              : "Pause live updates"
        }
        className={cn(
          "inline-flex min-h-8 items-center gap-2 rounded-sm border border-input bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            active
              ? liveState === "running"
                ? "bg-status-running-fg motion-safe:animate-pulse"
                : "bg-status-pending-fg"
              : "bg-muted-foreground",
          )}
        />
        <span>{label}</span>
      </button>
      <span
        role="status"
        aria-live="polite"
        data-testid={`${testId ?? "live-toggle"}-status`}
        className="sr-only"
      >
        {announcement}
      </span>
    </span>
  );
}
