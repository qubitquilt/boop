"use client";

import { useEffect, useRef, useState } from "react";
import { adminFetch } from "@boop/api-client/admin";

// BOOP-139: the polling hook web-admin previously lacked
// entirely. Ported from web-tenant's self-scheduling tick
// pattern (signup/done/page.tsx) — the repo's proven shape:
//
//   - self-scheduling await fetch -> setTimeout(tick), never
//     stacking requests
//   - hard deadline via a useRef start time
//   - error backoff (2x interval)
//   - AbortController + cancelled flag on cleanup
//   - pauses while the document is hidden — an admin console
//     left open must not poll all day
//
// `path === null` means idle, the same sentinel useApiData
// uses. Returns the useApiData shape plus lastChecked.

export type UsePollingResult<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  /** Wall-clock ms of the last successful fetch; null before the first one. */
  lastChecked: number | null;
};

export type UsePollingOptions = {
  intervalMs?: number;
  /** Hard deadline; polling stops (with an error) after this long. */
  maxMs?: number;
};

export function usePolling<T>(
  path: string | null,
  options: UsePollingOptions = {},
): UsePollingResult<T> {
  const intervalMs = options.intervalMs ?? 5000;
  const maxMs = options.maxMs ?? 10 * 60_000;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  const startedAt = useRef<number>(0);

  useEffect(() => {
    if (!path) return;
    startedAt.current = Date.now();
    const controller = new AbortController();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setLoading(true);

    const tick = async (): Promise<void> => {
      if (cancelled) return;
      // Hidden tab: skip the fetch this round, keep the loop
      // alive so it resumes when the console is visible again.
      if (document.visibilityState === "hidden") {
        timer = setTimeout(tick, intervalMs);
        return;
      }
      if (Date.now() - startedAt.current > maxMs) {
        if (!cancelled) setError("Polling stopped after the deadline.");
        return;
      }
      try {
        const res = await adminFetch(path, { signal: controller.signal });
        const raw = await res.text();
        if (cancelled) return;
        if (!res.ok) {
          setError(`boop api ${res.status}: ${raw.slice(0, 200)}`);
        } else {
          setData(JSON.parse(raw || "{}") as T);
          setError(null);
          setLastChecked(Date.now());
        }
        timer = setTimeout(tick, intervalMs);
      } catch (err) {
        if (cancelled || (err as Error).name === "AbortError") return;
        setError(err instanceof Error ? err.message : String(err));
        // Error backoff: 2x interval.
        timer = setTimeout(tick, intervalMs * 2);
      }
    };
    void tick();

    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [path, intervalMs, maxMs]);

  return { data, error, loading, lastChecked };
}
