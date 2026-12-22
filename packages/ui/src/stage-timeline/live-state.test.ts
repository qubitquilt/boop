import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RUNNING_DEADLINE_MS,
  DEFAULT_WAITING_DEADLINE_MS,
  RUN_POLL_INTERVAL_MS,
  deadlineExceededCopy,
  isLiveRunState,
  liveStateStatusCopy,
  resolveRunDeadlineMs,
  runStatusPollIntervalMs,
  toRunLiveState,
} from "./live-state";
import { clearLivePaused, readLivePaused, writeLivePaused } from "./live-toggle";

describe("live-state contract", () => {
  test("maps wire statuses to the four live states", () => {
    expect(toRunLiveState("running")).toBe("running");
    expect(toRunLiveState("pending")).toBe("running");
    expect(toRunLiveState("queued")).toBe("queued");
    expect(toRunLiveState("parked")).toBe("parked");
    expect(toRunLiveState("succeeded")).toBe("terminal");
    expect(toRunLiveState("failed")).toBe("terminal");
    expect(toRunLiveState("canceled")).toBe("terminal");
    expect(toRunLiveState(undefined)).toBe("terminal");
    expect(toRunLiveState(null)).toBe("terminal");
  });

  test("identifies live vs terminal states", () => {
    expect(isLiveRunState("running")).toBe(true);
    expect(isLiveRunState("queued")).toBe(true);
    expect(isLiveRunState("parked")).toBe(true);
    expect(isLiveRunState("terminal")).toBe(false);
  });

  test("returns adaptive run-status poll intervals (fast running < slower queued < slowest parked, null terminal)", () => {
    const running = runStatusPollIntervalMs("running");
    const queued = runStatusPollIntervalMs("queued");
    const parked = runStatusPollIntervalMs("parked");
    const terminal = runStatusPollIntervalMs("terminal");

    expect(running).toBe(RUN_POLL_INTERVAL_MS.running);
    expect(queued).toBe(RUN_POLL_INTERVAL_MS.queued);
    expect(parked).toBe(RUN_POLL_INTERVAL_MS.parked);
    expect(terminal).toBeNull();
    expect(running! < queued!).toBe(true);
    expect(queued! < parked!).toBe(true);
  });

  test("derives deadline from explicit deadlineAt, activeDeadlineSeconds, timeoutMs, or state fallback", () => {
    const baseIso = "2026-12-20T10:00:00.000Z";
    const baseMs = Date.parse(baseIso);
    const explicitIso = "2026-12-20T10:25:00.000Z";

    // Explicit deadlineAt takes precedence
    expect(
      resolveRunDeadlineMs({
        liveState: "running",
        deadlineAt: explicitIso,
        activeDeadlineSeconds: 600,
        startedAt: baseIso,
      }),
    ).toBe(Date.parse(explicitIso));

    // Explicit timeoutMs
    expect(
      resolveRunDeadlineMs({
        liveState: "running",
        timeoutMs: 90_000,
        startedAt: baseIso,
      }),
    ).toBe(baseMs + 90_000);

    // Run-owned activeDeadlineSeconds
    expect(
      resolveRunDeadlineMs({
        liveState: "running",
        activeDeadlineSeconds: 1800,
        startedAt: baseIso,
      }),
    ).toBe(baseMs + 1800 * 1000);

    // Fallback for running anchors on startedAt
    expect(
      resolveRunDeadlineMs({
        liveState: "running",
        startedAt: baseIso,
        enqueuedAt: "2026-12-20T09:50:00.000Z",
      }),
    ).toBe(baseMs + DEFAULT_RUNNING_DEADLINE_MS);

    // Fallback for queued anchors on enqueuedAt
    const enqueuedIso = "2026-12-20T09:50:00.000Z";
    expect(
      resolveRunDeadlineMs({
        liveState: "queued",
        enqueuedAt: enqueuedIso,
      }),
    ).toBe(Date.parse(enqueuedIso) + DEFAULT_WAITING_DEADLINE_MS);

    // Fallback for parked with no timestamps anchors on now
    const now = 1_700_000_000_000;
    expect(
      resolveRunDeadlineMs({
        liveState: "parked",
        now,
      }),
    ).toBe(now + DEFAULT_WAITING_DEADLINE_MS);
  });

  test("produces status copy for queued and parked states with optional context", () => {
    const enqueuedAt = "2026-12-20T10:00:00.000Z";
    const now = Date.parse("2026-12-20T10:02:30.000Z");

    const queued = liveStateStatusCopy("queued", { enqueuedAt, waitingOn: "concurrency slot", now });
    expect(queued?.heading).toContain("Queued");
    expect(queued?.detail).toContain("Waiting on concurrency slot");
    expect(queued?.detail).toContain("Queued for 2m 30s");

    const parked = liveStateStatusCopy("parked");
    expect(parked?.heading).toContain("Parked");
    expect(parked?.detail).toContain("resume automatically");

    const parkedWithReason = liveStateStatusCopy("parked", { waitingOn: "dependency PR #42" });
    expect(parkedWithReason?.detail).toContain("Waiting on dependency PR #42");

    expect(liveStateStatusCopy("running")).toBeNull();
    expect(liveStateStatusCopy("terminal")).toBeNull();
  });

  test("produces explicit deadline-exceeded notices per live state", () => {
    expect(deadlineExceededCopy("queued")).toContain("queued");
    expect(deadlineExceededCopy("parked")).toContain("parked");
    expect(deadlineExceededCopy("running")).toContain("running");
  });

  test("persists pause state per run id across reads", () => {
    clearLivePaused();
    expect(readLivePaused("run-a")).toBe(false);
    writeLivePaused("run-a", true);
    expect(readLivePaused("run-a")).toBe(true);
    expect(readLivePaused("run-b")).toBe(false);
    writeLivePaused("run-a", false);
    expect(readLivePaused("run-a")).toBe(false);
    clearLivePaused();
  });
});
