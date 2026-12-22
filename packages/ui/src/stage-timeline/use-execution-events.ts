"use client";

import { useEffect, useRef, useState } from "react";
import type { ExecutionEvent } from "./execution-trace";
import {
  resolveRunDeadlineMs,
  RUN_POLL_INTERVAL_MS,
  type RunLiveState,
} from "./live-state";

type EventPage = { events: ExecutionEvent[]; next_cursor: number; has_more: boolean };

export type UseExecutionEventsOptions = {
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
  /** Poll interval in ms while `liveState === "running"`. Default: 5000. */
  pollIntervalMs?: number;
  /** Optional custom fetch implementation (primarily for tests). */
  fetcher?: typeof fetch;
};

/**
 * Read bounded execution-event pages for a run (#1050).
 *
 * - `"running"`  — fetches immediately and polls every 5s (unless `paused`) until
 *                  the run-derived deadline or a state transition.
 * - `"queued"`   — does NOT fetch or poll `/events` (no Job is emitting spans).
 * - `"parked"`   — does NOT fetch or poll `/events`; preserves any previously loaded
 *                  spans and resumes from the saved cursor when returning to `"running"`.
 * - `"terminal"` — performs a one-shot fetch (to load recorded spans or catch final
 *                  spans after a `running -> terminal` transition) and never polls.
 */
export function useExecutionEvents(
  eventsUrl: string,
  liveState: RunLiveState,
  options: UseExecutionEventsOptions = {},
) {
  const {
    paused = false,
    deadlineAt,
    activeDeadlineSeconds,
    timeoutMs,
    startedAt,
    enqueuedAt,
    pollIntervalMs = RUN_POLL_INTERVAL_MS.running,
    fetcher,
  } = options;

  const [events, setEvents] = useState<ExecutionEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [deadlineExceeded, setDeadlineExceeded] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadMoreCount, setLoadMoreCount] = useState(0);
  const [now, setNow] = useState<number | null>(null);

  const cursor = useRef(0);
  const previousUrl = useRef(eventsUrl);
  const mountNowRef = useRef<number>(Date.now());
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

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
    if (previousUrl.current !== eventsUrl) {
      previousUrl.current = eventsUrl;
      cursor.current = 0;
      mountNowRef.current = Date.now();
      setEvents([]);
      setError(null);
      setDeadlineExceeded(false);
      setHasMore(false);
    }

    // No Job is emitting execution spans while queued or parked.
    if (liveState === "queued" || liveState === "parked") {
      return;
    }

    // Respect WCAG 2.2.2 pause while running (except explicit loadMore clicks).
    if (liveState === "running" && paused && loadMoreCount === 0) {
      return;
    }

    const controller = new AbortController();
    let stopped = false;
    let inFlight = false;
    let hasFetchedThisCycle = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const shouldPoll = liveState === "running" && !paused;

    const tick = async () => {
      if (stopped || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      if (shouldPoll && hasFetchedThisCycle && Date.now() > deadlineRef.current) {
        setDeadlineExceeded(true);
        return;
      }

      inFlight = true;
      try {
        setNow(Date.now());
        const doFetch = fetcherRef.current ?? fetch;
        for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
          const before = cursor.current;
          const response = await doFetch(`${eventsUrl}?after=${before}&limit=200`, {
            credentials: "include",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const page = (await response.json()) as EventPage;
          if (
            !Array.isArray(page.events) ||
            !Number.isSafeInteger(page.next_cursor) ||
            typeof page.has_more !== "boolean"
          ) {
            throw new Error("Invalid execution event page");
          }
          let last = before;
          for (const event of page.events) {
            if (!Number.isSafeInteger(event.sequence) || event.sequence <= last) {
              throw new Error("Invalid execution event order");
            }
            last = event.sequence;
          }
          if (page.next_cursor !== last || (page.has_more && last === before)) {
            throw new Error("Invalid execution event cursor");
          }
          if (stopped) return;
          cursor.current = page.next_cursor;
          if (page.events.length > 0) setEvents((current) => [...current, ...page.events]);
          setError(null);
          setHasMore(page.has_more);
          if (!page.has_more) break;
          if (pageNumber === 9) return;
        }
        hasFetchedThisCycle = true;
        if (shouldPoll && !stopped) {
          if (Date.now() > deadlineRef.current) {
            setDeadlineExceeded(true);
            return;
          }
          setDeadlineExceeded(false);
          timer = setTimeout(() => {
            void tick();
          }, pollIntervalMs);
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        hasFetchedThisCycle = true;
        setError(err instanceof Error ? err.message : "Unknown error");
        if (shouldPoll) {
          if (Date.now() > deadlineRef.current) {
            setDeadlineExceeded(true);
            return;
          }
          timer = setTimeout(() => {
            void tick();
          }, pollIntervalMs * 2);
        }
      } finally {
        inFlight = false;
      }
    };

    const resume = () => {
      if (typeof document === "undefined" || document.visibilityState !== "visible" || stopped) {
        return;
      }
      if (!shouldPoll) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void tick();
    };

    if (shouldPoll && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", resume);
    }

    void tick();

    return () => {
      stopped = true;
      if (shouldPoll && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", resume);
      }
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [eventsUrl, liveState, paused, loadMoreCount, pollIntervalMs]);

  return {
    events: previousUrl.current === eventsUrl ? events : [],
    error,
    deadlineExceeded,
    hasMore,
    loadMore: () => setLoadMoreCount((value) => value + 1),
    now,
  };
}
