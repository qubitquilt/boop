"use client";

import { useEffect, useState } from "react";

// A shared ticking clock for time-against-render math (running
// ages, heartbeat staleness). Null until mounted — server and
// client must agree on the first paint, so anything that reads
// Date.now() at render time gates on this and renders its
// static fallback during SSR (the hydration-mismatch lesson:
// "running · 4m" computed at two different instants is two
// different HTML trees).

export function useNow(intervalMs = 5000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
