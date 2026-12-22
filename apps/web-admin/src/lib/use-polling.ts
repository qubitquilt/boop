"use client";

import { useEffect, useRef, useState } from "react";
import { adminFetch } from "@boop/api-client/admin";

// BOOP-139 / #1050: the polling hook web-admin uses for live run detail.
//
//   - self-scheduling await fetch -> setTimeout(tick), never
//     stacking requests
//   - wall-clock deadline (`deadlineAt`) derived from the run's own
//     timeout/deadline (falling back to `maxMs` when omitted), with an
//     explicit `deadlineExceeded` status flag instead of failing silently
//   - WCAG 2.2.2 `paused` support
//   - error backoff (2x interval)
//   - AbortController + cancelled flag on cleanup
//   - pauses while the document is hidden and resumes on visibilitychange
//
// `path === null` means idle, the same sentinel useApiData uses.

export type UsePollingResult<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  /** True when the run stayed live past its derived deadline and polling stopped. */
  deadlineExceeded: boolean;
  /** Wall-clock ms of the last successful fetch; null before the first one. */
  lastChecked: number | null;
};

export type UsePollingOptions = {
  intervalMs?: number;
  /** Explicit wall-clock deadline (epoch ms); preferred over `maxMs`. */
  deadlineAt?: number | null;
  /** Fallback duration cap (ms) when `deadlineAt` is not provided. */
  maxMs?: number;
  /** Pause automatic polling (WCAG 2.2.2). Default: false. */
  paused?: boolean;
};

export function usePolling<T>(
  path: string | null,
  options: UsePollingOptions = {},
): UsePollingResult<T> {
  const intervalMs = options.intervalMs ?? 5000;
  const maxMs = options.maxMs ?? 10 * 60_000;
  const deadlineAt = options.deadlineAt ?? null;
  const paused = options.paused ?? false;

  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null && !paused);
  const [deadlineExceeded, setDeadlineExceeded] = useState(false);
  const [lastChecked, setLastChecked] = useState<number | null>(null);

  const startedAt = useRef<number>(Date.now());
  const previousPath = useRef<string | null>(path);
  const deadlineAtRef = useRef<number | null>(deadlineAt);
  deadlineAtRef.current = deadlineAt;

  useEffect(() => {
    if (previousPath.current !== path) {
      previousPath.current = path;
      startedAt.current = Date.now();
      setDeadlineExceeded(false);
    }
    if (!path || paused) {
      setLoading(false);
      return;
    }

    const effectiveDeadline = () => deadlineAtRef.current ?? startedAt.current + maxMs;
    const controller = new AbortController();
    let cancelled = false;
    let inFlight = false;
    let hasChecked = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setLoading(true);

    const schedule = (delayMs: number) => {
      if (cancelled) return;
      if (Date.now() > effectiveDeadline()) {
        setDeadlineExceeded(true);
        setLoading(false);
        return;
      }
      timer = setTimeout(() => {
        void tick();
      }, delayMs);
    };

    const tick = async (): Promise<void> => {
      if (cancelled || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        schedule(intervalMs);
        return;
      }
      if (hasChecked && Date.now() > effectiveDeadline()) {
        if (!cancelled) {
          setDeadlineExceeded(true);
          setLoading(false);
        }
        return;
      }
      inFlight = true;
      try {
        const res = await adminFetch(path, { signal: controller.signal });
        const raw = await res.text();
        if (cancelled) return;
        hasChecked = true;
        setLoading(false);
        if (!res.ok) {
          setError(`boop api ${res.status}: ${raw.slice(0, 200)}`);
        } else {
          setData(JSON.parse(raw || "{}") as T);
          setError(null);
          setLastChecked(Date.now());
        }
        if (Date.now() > effectiveDeadline()) {
          setDeadlineExceeded(true);
          return;
        }
        setDeadlineExceeded(false);
        schedule(intervalMs);
      } catch (err) {
        if (cancelled || (err as Error).name === "AbortError") return;
        hasChecked = true;
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
        // Error backoff: 2x interval.
        schedule(intervalMs * 2);
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (typeof document === "undefined" || document.visibilityState !== "visible" || cancelled) {
        return;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      void tick();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    void tick();

    return () => {
      cancelled = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [path, intervalMs, maxMs, paused]);

  return { data, error, loading, deadlineExceeded, lastChecked };
}
