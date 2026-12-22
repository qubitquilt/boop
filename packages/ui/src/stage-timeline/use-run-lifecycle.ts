"use client";

import { useEffect, useState } from "react";
import type { LifecycleWaypoint } from "./lifecycle-strip";

type LifecycleResponseShape = {
  run_id?: string;
  status?: string;
  waypoints?: LifecycleWaypoint[];
};

export type UseRunLifecycleResult = {
  waypoints: LifecycleWaypoint[];
  loading: boolean;
  error: string | null;
};

/**
 * Fetches the run's lifecycle waypoints from either the tenant or admin
 * `/lifecycle` endpoint. Re-fetches whenever `refreshKey` (typically the
 * run's live status or stage count) changes so the strip stays in sync
 * with the page's existing live polling without adding a second timer.
 */
export function useRunLifecycle(
  lifecycleUrl: string | undefined,
  refreshKey?: string | number,
): UseRunLifecycleResult {
  const [waypoints, setWaypoints] = useState<LifecycleWaypoint[]>([]);
  const [loading, setLoading] = useState<boolean>(Boolean(lifecycleUrl));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!lifecycleUrl) {
      setWaypoints([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch(lifecycleUrl, {
          credentials: "include",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.json()) as LifecycleResponseShape;
        if (cancelled) return;
        if (!Array.isArray(body.waypoints)) {
          throw new Error("invalid lifecycle response");
        }
        setWaypoints(body.waypoints);
        setError(null);
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load lifecycle");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [lifecycleUrl, refreshKey]);

  return { waypoints, loading, error };
}
