"use client";

import { useEffect, useState } from "react";

// A mounted-only clock for wait ages. Server and client must agree on
// the first paint, so callers render a static fallback until `now`
// is set, then show the elapsed time.
export function useNow(intervalMs = 5000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
