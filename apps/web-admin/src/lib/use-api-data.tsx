"use client";

import { useEffect, useState } from "react";
import { useAdminApi } from "./admin-api-client";

// BOOP-286: fetch-on-mount plumbing for the client tabs.
// Each tab gets {data, error, loading, reload} around one
// GET through the same-origin proxy.

export function useApiData<T>(path: string | null): {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
} {
  const api = useAdminApi();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    setLoading(true);
    api
      .get<T>(path)
      .then((d) => {
        if (alive) {
          setData(d);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [path, tick, api]);

  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

export const errorText: React.CSSProperties = { color: "var(--boop-accent-bad)" };
export const mutedText: React.CSSProperties = { color: "var(--boop-color-muted)" };
