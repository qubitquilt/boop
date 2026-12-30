import { describe, expect, test } from "bun:test";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import {
  RUN_POLL_INTERVAL_MS,
  clearLivePaused,
  useExecutionEvents,
  useLivePause,
  useRunStatusPolling,
  type ExecutionEvent,
  type RunLiveState,
} from "@boop/ui";
import { TimelineView } from "./_timeline-view";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ScheduledTimer = {
  id: number;
  delay: number;
  fn: () => void;
  cleared: boolean;
};

async function withFakeEnvironment(run: () => Promise<void> | void) {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalRAF = globalThis.requestAnimationFrame;
  const originalCancelRAF = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  clearLivePaused();
  installFakeTimers();
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    if (originalRAF === undefined) {
      delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
    } else {
      globalThis.requestAnimationFrame = originalRAF;
    }
    if (originalCancelRAF === undefined) {
      delete (globalThis as { cancelAnimationFrame?: typeof cancelAnimationFrame }).cancelAnimationFrame;
    } else {
      globalThis.cancelAnimationFrame = originalCancelRAF;
    }
    clearLivePaused();
  }
}

let timers: ScheduledTimer[] = [];
let nextTimerId = 1;

function installFakeTimers() {
  timers = [];
  nextTimerId = 1;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0) => {
    const entry: ScheduledTimer = {
      id: nextTimerId++,
      delay: Number(delay),
      fn: () => fn(),
      cleared: false,
    };
    timers.push(entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    const entry = timers.find((t) => t.id === (id as unknown as number));
    if (entry) entry.cleared = true;
  }) as typeof clearTimeout;
}

function activeTimers(): ScheduledTimer[] {
  return timers.filter((t) => !t.cleared);
}

async function runNextTimer() {
  const next = activeTimers()[0];
  if (!next) throw new Error("no active timer to run");
  next.cleared = true;
  await act(async () => {
    next.fn();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeEvent(sequence: number, overrides: Partial<ExecutionEvent> = {}): ExecutionEvent {
  return {
    sequence,
    event_id: `ev-${sequence}`,
    span_id: `span-${sequence}`,
    kind: "tool_call",
    status: "passed",
    scope: "sniff",
    stage: "narrate",
    name: "read_file",
    recorded_at: "2026-12-20T10:00:05.000Z",
    ...overrides,
  };
}

describe("useExecutionEvents live-state polling", () => {
  test("does not poll /events in queued or parked, polls in running, and resumes on queued -> running -> terminal", () =>
    withFakeEnvironment(async () => {
      const requestedUrls: string[] = [];
      let pageCall = 0;
      const mockFetch = (async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        pageCall += 1;
        if (pageCall === 1) {
          return jsonResponse({ events: [makeEvent(1)], next_cursor: 1, has_more: false });
        }
        return jsonResponse({ events: [makeEvent(2)], next_cursor: 2, has_more: false });
      }) as typeof fetch;

      const latest: { state: ReturnType<typeof useExecutionEvents> | null } = { state: null };
      function Harness({ liveState, paused = false }: { liveState: RunLiveState; paused?: boolean }) {
        latest.state = useExecutionEvents("/api/tenants/acme/runs/r1/events", liveState, {
          paused,
          deadlineAt: Date.now() + 60_000,
          fetcher: mockFetch,
        });
        return null;
      }

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness liveState="queued" />);
        await Promise.resolve();
      });
      expect(requestedUrls).toEqual([]);
      expect(activeTimers()).toHaveLength(0);

      // Parked also does not poll /events
      await act(async () => {
        renderer.update(<Harness liveState="parked" />);
        await Promise.resolve();
      });
      expect(requestedUrls).toEqual([]);
      expect(activeTimers()).toHaveLength(0);

      // Transition queued/parked -> running starts fetching and schedules 5s poll
      await act(async () => {
        renderer.update(<Harness liveState="running" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requestedUrls).toEqual(["/api/tenants/acme/runs/r1/events?after=0&limit=200"]);
      expect(latest.state?.events.map((e) => e.sequence)).toEqual([1]);
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.running]);

      // Pausing stops scheduled polling without clearing events
      await act(async () => {
        renderer.update(<Harness liveState="running" paused={true} />);
        await Promise.resolve();
      });
      expect(activeTimers()).toHaveLength(0);
      expect(latest.state?.events.map((e) => e.sequence)).toEqual([1]);

      // Transition to terminal does one final fetch from cursor=1 and schedules no timers
      await act(async () => {
        renderer.update(<Harness liveState="terminal" paused={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requestedUrls).toEqual([
        "/api/tenants/acme/runs/r1/events?after=0&limit=200",
        "/api/tenants/acme/runs/r1/events?after=1&limit=200",
      ]);
      expect(latest.state?.events.map((e) => e.sequence)).toEqual([1, 2]);
      expect(activeTimers()).toHaveLength(0);

      act(() => renderer.unmount());
    }));
});

describe("useRunStatusPolling adaptive intervals", () => {
  test("uses fast interval for running, slower for queued, slowest for parked, and stops on terminal", () =>
    withFakeEnvironment(async () => {
      const mockFetch = (async () => jsonResponse({ status: "queued" })) as typeof fetch;

      function Harness({ liveState, paused = false }: { liveState: RunLiveState; paused?: boolean }) {
        useRunStatusPolling("/api/tenants/acme/runs/r2", {
          liveState,
          paused,
          deadlineAt: Date.now() + 60_000,
          fetcher: mockFetch,
        });
        return null;
      }

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<Harness liveState="queued" />);
      });
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.queued]);

      await act(async () => {
        renderer.update(<Harness liveState="parked" />);
      });
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.parked]);

      await act(async () => {
        renderer.update(<Harness liveState="running" />);
      });
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.running]);

      await act(async () => {
        renderer.update(<Harness liveState="running" paused={true} />);
      });
      expect(activeTimers()).toHaveLength(0);

      await act(async () => {
        renderer.update(<Harness liveState="terminal" paused={false} />);
      });
      expect(activeTimers()).toHaveLength(0);

      act(() => renderer.unmount());
    }));
});

describe("TimelineView end-to-end transitions & pause persistence", () => {
  test("transitions queued -> running -> terminal, never fetches /events or span details, and disables Live toggle on terminal", () =>
    withFakeEnvironment(async () => {
      const requestedUrls: string[] = [];
      let statusStep = 0;

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        statusStep += 1;
        if (statusStep === 1) {
          return jsonResponse({
            id: "run-1050",
            status: "running",
            started_at: new Date().toISOString(),
            stages: [{ stage: "sniff", scope: "", status: "running", attempts: 1, started_at: new Date().toISOString() }],
          });
        }
        return jsonResponse({
          id: "run-1050",
          status: "succeeded",
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_ms: 45000,
          stages: [{ stage: "sniff", scope: "", status: "passed", attempts: 1, started_at: new Date().toISOString(), ended_at: new Date().toISOString(), duration_ms: 45000 }],
        });
      }) as typeof fetch;

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(
          <TimelineView
            runId="run-1050"
            runUrl="/api/tenants/acme/runs/run-1050"
            initialStatus="queued"
            initialStages={[]}
            enqueuedAt={new Date().toISOString()}
          />,
        );
        await Promise.resolve();
      });

      // Queued: shows queued copy, schedules queued status poll (15s)
      const statusBanner = renderer.root.findByProps({ "data-testid": "timeline-live-status" });
      const statusText = statusBanner
        .findAll((node) => typeof node.children[0] === "string")
        .map((node) => node.children.join(""))
        .join(" ");
      expect(statusText).toContain("Queued — waiting for an available review slot.");
      expect(requestedUrls).toEqual([]);
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.queued]);

      // Trigger queued status poll -> returns "running"
      await runNextTimer();
      expect(requestedUrls).toEqual(["/api/tenants/acme/runs/run-1050"]);
      expect(requestedUrls.some((url) => url.includes("/events"))).toBe(false);
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-analyzing" }).props["data-phase-state"]).toBe("current");

      // Only run-status poll (5s) is scheduled (no /events polling)
      expect(activeTimers().map((t) => t.delay)).toEqual([RUN_POLL_INTERVAL_MS.running]);

      // Trigger next run-status poll -> returns "succeeded" (terminal)
      await runNextTimer();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // All timers stopped, Live toggle stays visible and is disabled, zero /events fetches
      expect(activeTimers()).toHaveLength(0);
      expect(requestedUrls.some((url) => url.includes("/events"))).toBe(false);
      const toggle = renderer.root.findByProps({ "data-testid": "live-toggle" });
      expect(toggle.props.disabled).toBe(true);
      const toggleStatus = renderer.root.findByProps({ "data-testid": "live-toggle-status" });
      expect(toggleStatus.children).toEqual(["Run completed. Live updates stopped."]);

      act(() => renderer.unmount());
    }));

  test("pause state persists across unmount/remount (tab switches) and stops polling", () =>
    withFakeEnvironment(async () => {
      const requestedUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return jsonResponse({ status: "queued", stages: [] });
      }) as typeof fetch;

      const props = {
        runId: "run-pause-persist",
        runUrl: "/api/tenants/acme/runs/run-pause-persist",
        initialStatus: "queued" as const,
        initialStages: [],
        enqueuedAt: new Date().toISOString(),
      };

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(<TimelineView {...props} />);
        await Promise.resolve();
      });
      expect(activeTimers()).toHaveLength(1);

      // Click Live toggle to pause
      const toggle = renderer.root.findByProps({ "data-testid": "live-toggle" });
      await act(async () => {
        toggle.props.onClick();
        await Promise.resolve();
      });
      expect(activeTimers()).toHaveLength(0);
      expect(renderer.root.findByProps({ "data-testid": "live-toggle" }).props["aria-pressed"]).toBe(false);

      // Simulate switching away to another tab (unmount) and back (remount)
      act(() => renderer.unmount());
      await act(async () => {
        renderer = create(<TimelineView {...props} />);
        await Promise.resolve();
      });

      // Still paused — no timers scheduled, aria-pressed remains false
      expect(activeTimers()).toHaveLength(0);
      expect(renderer.root.findByProps({ "data-testid": "live-toggle" }).props["aria-pressed"]).toBe(false);
      expect(requestedUrls).toEqual([]);

      // Resume via Live toggle -> polling resumes
      await act(async () => {
        renderer.root.findByProps({ "data-testid": "live-toggle" }).props.onClick();
        await Promise.resolve();
      });
      expect(activeTimers()).toHaveLength(1);
      expect(renderer.root.findByProps({ "data-testid": "live-toggle" }).props["aria-pressed"]).toBe(true);

      act(() => renderer.unmount());
    }));

  test("shows an explicit status notice and stops polling when past the run deadline", () =>
    withFakeEnvironment(async () => {
      globalThis.fetch = (async () =>
        jsonResponse({ id: "run-expired", status: "queued", stages: [] })) as typeof fetch;

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(
          <TimelineView
            runId="run-expired"
            runUrl="/api/tenants/acme/runs/run-expired"
            initialStatus="queued"
            initialStages={[]}
            deadlineAt={Date.now() - 1000}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const notice = renderer.root.findByProps({ "data-testid": "timeline-deadline" });
      expect(notice.props.role).toBe("status");
      expect(String(notice.children[0])).toContain("past its expected live window");
      expect(activeTimers()).toHaveLength(0);

      act(() => renderer.unmount());
    }));

  test("useLivePause isolates pause state per run id", () =>
    withFakeEnvironment(() => {
      const latest: { a: ReturnType<typeof useLivePause> | null; b: ReturnType<typeof useLivePause> | null } = {
        a: null,
        b: null,
      };
      function Pair() {
        latest.a = useLivePause("run-1");
        latest.b = useLivePause("run-2");
        return null;
      }
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(<Pair />);
      });
      expect(latest.a?.paused).toBe(false);
      expect(latest.b?.paused).toBe(false);
      act(() => {
        latest.a?.togglePaused();
      });
      expect(latest.a?.paused).toBe(true);
      expect(latest.b?.paused).toBe(false);
      act(() => renderer.unmount());
    }));

  test("fetches lifecycleUrl and renders generalized phases without raw stage names, execution traces, or admin payloads", () =>
    withFakeEnvironment(async () => {
      const requested: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith("/lifecycle")) {
          return jsonResponse({
            run_id: "run-life",
            status: "succeeded",
            waypoints: [
              { key: "received", label: "Received", state: "completed", at: "2026-12-20T10:00:00.000Z" },
              { key: "enqueued", label: "Enqueued", state: "completed", at: "2026-12-20T10:00:01.000Z" },
              { key: "completed", label: "Completed", state: "completed", at: "2026-12-20T10:01:00.000Z" },
            ],
          });
        }
        return jsonResponse({});
      }) as typeof fetch;

      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(
          <TimelineView
            runId="run-life"
            runUrl="/api/tenants/acme/runs/run-life"
            lifecycleUrl="/api/tenants/acme/runs/run-life/lifecycle"
            initialStatus="succeeded"
            initialStages={[
              { stage: "handshake", status: "passed", started_at: "2026-12-20T10:00:02.000Z", ended_at: "2026-12-20T10:00:05.000Z", duration_ms: 3000 },
              { stage: "sniff", status: "passed", started_at: "2026-12-20T10:00:05.000Z", ended_at: "2026-12-20T10:00:50.000Z", duration_ms: 45000 },
              { stage: "narrate", scope: "sniff", status: "passed", started_at: "2026-12-20T10:00:30.000Z", ended_at: "2026-12-20T10:00:50.000Z", duration_ms: 20000 },
              { stage: "summary", status: "passed", started_at: "2026-12-20T10:00:50.000Z", ended_at: "2026-12-20T10:01:00.000Z", duration_ms: 10000 },
            ]}
            startedAt="2026-12-20T10:00:02.000Z"
            endedAt="2026-12-20T10:01:00.000Z"
            durationMs={58000}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(requested).toEqual(["/api/tenants/acme/runs/run-life/lifecycle"]);
      expect(renderer.root.findByProps({ "data-testid": "tenant-timeline-summary" })).toBeDefined();
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-queued" })).toBeDefined();
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-preparing" })).toBeDefined();
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-analyzing" })).toBeDefined();
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-publishing" })).toBeDefined();
      expect(renderer.root.findByProps({ "data-testid": "tenant-phase-completed" }).props["aria-current"]).toBe("step");
      expect(renderer.root.findAllByType("details")).toHaveLength(0);
      expect(renderer.root.findAllByProps({ "data-testid": "execution-trace" })).toHaveLength(0);

      const text = JSON.stringify(renderer.toJSON()).toLowerCase();
      expect(text).not.toContain("handshake");
      expect(text).not.toContain("sniff");
      expect(text).not.toContain("narrate");

      act(() => renderer.unmount());
    }));
});
