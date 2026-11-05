"use client";

import { useEffect, useRef, useState } from "react";
import type { ExecutionEvent } from "./execution-trace";

type EventPage = { events: ExecutionEvent[]; next_cursor: number; has_more: boolean };

/** Read bounded pages while a run view is mounted. */
export function useExecutionEvents(eventsUrl: string, running: boolean) {
  const [events, setEvents] = useState<ExecutionEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadMore, setLoadMore] = useState(0);
  const [now, setNow] = useState<number | null>(null);
  const cursor = useRef(0);
  const previousUrl = useRef(eventsUrl);

  useEffect(() => {
    if (previousUrl.current !== eventsUrl) {
      previousUrl.current = eventsUrl;
      cursor.current = 0;
      setEvents([]);
      setError(null);
      setHasMore(false);
    }
    const controller = new AbortController();
    let stopped = false;
    let inFlight = false;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped || inFlight || document.visibilityState === "hidden") return;
      if (running && Date.now() - started > 45 * 60_000) {
        setError("Live execution refresh stopped after the deadline.");
        return;
      }
      inFlight = true;
      try {
        setNow(Date.now());
        for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
          const before = cursor.current;
          const response = await fetch(`${eventsUrl}?after=${before}&limit=200`, {
            credentials: "include",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const page = await response.json() as EventPage;
          if (!Array.isArray(page.events) || !Number.isSafeInteger(page.next_cursor) || typeof page.has_more !== "boolean") {
            throw new Error("Invalid execution event page");
          }
          let last = before;
          for (const event of page.events) {
            if (!Number.isSafeInteger(event.sequence) || event.sequence <= last) throw new Error("Invalid execution event order");
            last = event.sequence;
          }
          if (page.next_cursor !== last || (page.has_more && last === before)) throw new Error("Invalid execution event cursor");
          if (stopped) return;
          cursor.current = page.next_cursor;
          if (page.events.length > 0) setEvents((current) => [...current, ...page.events]);
          setError(null);
          setHasMore(page.has_more);
          if (!page.has_more) break;
          if (pageNumber === 9) return;
        }
        if (running && !stopped) timer = setTimeout(tick, 5000);
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Unknown error");
        if (running) timer = setTimeout(tick, 10000);
      } finally {
        inFlight = false;
      }
    };
    const resume = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      if (timer) clearTimeout(timer);
      void tick();
    };
    document.addEventListener("visibilitychange", resume);
    void tick();
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", resume);
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [eventsUrl, running, loadMore]);

  return {
    events: previousUrl.current === eventsUrl ? events : [],
    error,
    hasMore,
    loadMore: () => setLoadMore((value) => value + 1),
    now,
  };
}
