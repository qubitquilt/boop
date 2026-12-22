"use client";

import { useEffect, useRef, useState } from "react";
import {
  isLiveRunState,
  resolveRunDeadlineMs,
  runStatusPollIntervalMs,
  type RunLiveState,
} from "./live-state";

export type UseRunStatusPollingOptions = {
  liveState: RunLiveState;
  /** Pause automatic polling (WCAG 2.2.2). Default: false. */
  paused?: boolean;
  /** Explicit wall-clock deadline (ISO string or epoch ms). */
  deadlineAt?: string | number | null;
  /** Run timeout budget in seconds (e.g. `active_deadline_seconds`). */
  activeDeadlineSeconds?: number | null;
  /** Run timeout budget in milliseconds. */
  timeoutMs?: number | null;
  /** Run execution start timestamp (`started_at`). */
  startedAt?: string | null;
  /** Run enqueue timestamp (`enqueued_at`). */
  enqueuedAt?: string | null;
  /** Optional interval overrides per live state (ms), primarily for tests. */
  intervalOverrides?: Partial<Record<Exclude<RunLiveState, "terminal">, number>>;
  /** Optional custom fetch implementation. */
  fetcher?: typeof fetch;
};

export type UseRunStatusPollingResult<T> = {
  data: T | null;
  error: string | null;
  deadlineExceeded: boolean;
  lastChecked: number | null;
};

/**
 * Poll a run's status endpoint across `queued`, `parked`, and `running`
 * at state-adaptive intervals, stopping immediately on `terminal`, when
 * paused, or once the run-derived deadline has elapsed.
 */
export function useRunStatusPolling<T>(
  url: string | null,
  options: UseRunStatusPollingOptions,
): UseRunStatusPollingResult<T> {
  const {
    liveState,
    paused = false,
    deadlineAt,
    activeDeadlineSeconds,
    timeoutMs,
    startedAt,
    enqueuedAt,
    intervalOverrides,
    fetcher,
  } = options;

  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deadlineExceeded, setDeadlineExceeded] = useState(false);
  const [lastChecked, setLastChecked] = useState<number | null>(null);

  const previousUrl = useRef<string | null>(url);
  const mountNowRef = useRef<number>(Date.now());
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const baseIntervalMs = runStatusPollIntervalMs(liveState);
  const intervalMs =
    liveState !== "terminal"
      ? (intervalOverrides?.[liveState] ?? baseIntervalMs)
      : null;

  const resolvedDeadlineMs = resolveRunDeadlineMs({
    deadlineAt,
    activeDeadlineSeconds,
    timeoutMs,
    startedAt,
    enqueuedAt,
    liveState,
    now: mountNowRef.current,
  });
  const deadlineRef = useRef(resolvedDeadlineMs);
  deadlineRef.current = resolvedDeadlineMs;

  useEffect(() => {
    if (previousUrl.current !== url) {
      previousUrl.current = url;
      mountNowRef.current = Date.now();
      setData(null);
      setError(null);
      setDeadlineExceeded(false);
      setLastChecked(null);
    }

    if (!url || !isLiveRunState(liveState) || paused || intervalMs === null) {
      if (!isLiveRunState(liveState)) setDeadlineExceeded(false);
      return;
    }

    const controller = new AbortController();
    let stopped = false;
    let inFlight = false;
    let hasChecked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (delayMs: number) => {
      if (stopped) return;
      if (Date.now() > deadlineRef.current) {
        setDeadlineExceeded(true);
        return;
      }
      timer = setTimeout(() => {
        void tick();
      }, delayMs);
    };

    const tick = async () => {
      if (stopped || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        schedule(intervalMs);
        return;
      }
      if (hasChecked && Date.now() > deadlineRef.current) {
        setDeadlineExceeded(true);
        return;
      }

      inFlight = true;
      try {
        const doFetch = fetcherRef.current ?? fetch;
        const response = await doFetch(url, {
          credentials: "include",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (stopped) return;
        hasChecked = true;
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const parsed = (await response.json()) as T;
        if (stopped) return;
        setData(parsed);
        setError(null);
        setLastChecked(Date.now());
        if (Date.now() > deadlineRef.current) {
          setDeadlineExceeded(true);
          return;
        }
        setDeadlineExceeded(false);
        schedule(intervalMs);
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        hasChecked = true;
        setError(err instanceof Error ? err.message : "Unknown error");
        schedule(intervalMs * 2);
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (typeof document === "undefined" || document.visibilityState !== "visible" || stopped) {
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void tick();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    if (Date.now() > deadlineRef.current) {
      void tick();
    } else {
      schedule(intervalMs);
    }

    return () => {
      stopped = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [url, liveState, paused, intervalMs]);

  return {
    data: previousUrl.current === url ? data : null,
    error,
    deadlineExceeded,
    lastChecked,
  };
}
