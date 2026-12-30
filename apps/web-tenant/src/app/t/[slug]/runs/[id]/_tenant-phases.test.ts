import { describe, expect, test } from "bun:test";
import type { LifecycleWaypoint, StageTimelineStage } from "@boop/ui";
import { buildTenantTimelineSummary } from "./_tenant-phases";

function stage(overrides: Partial<StageTimelineStage> = {}): StageTimelineStage {
  return {
    stage: "handshake",
    status: "passed",
    started_at: "2026-09-01T12:00:00Z",
    ended_at: "2026-09-01T12:00:05Z",
    duration_ms: 5000,
    ...overrides,
  };
}

describe("buildTenantTimelineSummary", () => {
  test("maps a succeeded run (with scoped sub-stages) into 5 generalized phases without double-counting or leaking raw names", () => {
    const stages: StageTimelineStage[] = [
      stage({ stage: "handshake", started_at: "2026-09-01T12:00:00Z", ended_at: "2026-09-01T12:00:05Z", duration_ms: 5000 }),
      stage({ stage: "fetch", started_at: "2026-09-01T12:00:05Z", ended_at: "2026-09-01T12:00:20Z", duration_ms: 15000 }),
      stage({ stage: "sniff", started_at: "2026-09-01T12:00:20Z", ended_at: "2026-09-01T12:04:30Z", duration_ms: 250000 }),
      stage({ stage: "narrate", scope: "sniff", started_at: "2026-09-01T12:03:00Z", ended_at: "2026-09-01T12:04:30Z", duration_ms: 90000 }),
      stage({ stage: "summary", started_at: "2026-09-01T12:04:30Z", ended_at: "2026-09-01T12:04:50Z", duration_ms: 20000 }),
    ];
    const waypoints: LifecycleWaypoint[] = [
      { key: "received", label: "Received", state: "completed", at: "2026-09-01T11:59:50Z" },
      { key: "routed", label: "Routed", state: "completed", at: "2026-09-01T11:59:51Z" },
      { key: "enqueued", label: "Enqueued", state: "completed", at: "2026-09-01T11:59:52Z" },
      { key: "job_submitted", label: "Job submitted", state: "completed", at: "2026-09-01T12:00:00Z" },
      { key: "completed", label: "Completed", state: "completed", at: "2026-09-01T12:05:00Z" },
    ];

    const summary = buildTenantTimelineSummary({
      status: "succeeded",
      stages,
      waypoints,
      startedAt: "2026-09-01T12:00:00Z",
      endedAt: "2026-09-01T12:05:00Z",
      durationMs: 300000,
    });

    expect(summary.tone).toBe("succeeded");
    expect(summary.headline).toBe("Completed in 5m 0s");
    expect(summary.progressPercent).toBe(100);
    expect(summary.hasStageData).toBe(true);
    expect(summary.phases.map((p) => p.key)).toEqual([
      "queued",
      "preparing",
      "analyzing",
      "publishing",
      "completed",
    ]);
    expect(summary.phases.every((p) => p.state === "completed")).toBe(true);

    const byKey = new Map(summary.phases.map((p) => [p.key, p]));
    expect(byKey.get("queued")?.durationMs).toBe(8000);
    expect(byKey.get("preparing")?.durationMs).toBe(20000);
    // Analyzing uses the macro `sniff` stage only (250s), not 250s + 90s.
    expect(byKey.get("analyzing")?.durationMs).toBe(250000);
    expect(byKey.get("publishing")?.durationMs).toBe(20000);

    const visibleText = summary.phases.map((p) => `${p.label} ${p.description}`).join(" ").toLowerCase();
    for (const forbidden of ["handshake", "sniff", "narrate", "kill-filter", "routed", "job submitted"]) {
      expect(visibleText).not.toContain(forbidden);
    }
  });

  test("handles queued run with no stages", () => {
    const summary = buildTenantTimelineSummary({
      status: "queued",
      stages: [],
      waypoints: [{ key: "enqueued", label: "Enqueued", state: "current", at: "2026-09-01T12:00:00Z" }],
      enqueuedAt: "2026-09-01T12:00:00Z",
      now: Date.parse("2026-09-01T12:00:25Z"),
    });

    expect(summary.tone).toBe("waiting");
    expect(summary.headline).toBe("Queued for review");
    expect(summary.phases.find((p) => p.key === "queued")?.state).toBe("current");
    expect(summary.phases.find((p) => p.key === "queued")?.durationMs).toBe(25000);
    expect(summary.phases.find((p) => p.key === "preparing")?.state).toBe("pending");
    expect(summary.phases.find((p) => p.key === "completed")?.state).toBe("pending");
  });

  test("handles running run mid-analysis with completed preparing phase", () => {
    const stages: StageTimelineStage[] = [
      stage({ stage: "handshake", status: "passed" }),
      stage({ stage: "fetch", status: "passed", started_at: "2026-09-01T12:00:05Z", ended_at: "2026-09-01T12:00:15Z", duration_ms: 10000 }),
      stage({ stage: "sniff", status: "running", started_at: "2026-09-01T12:00:15Z", ended_at: undefined, duration_ms: undefined }),
      stage({ stage: "kill-filter", scope: "sniff", status: "running", started_at: "2026-09-01T12:00:45Z", ended_at: undefined, duration_ms: undefined }),
    ];

    const summary = buildTenantTimelineSummary({
      status: "running",
      stages,
      waypoints: [],
      startedAt: "2026-09-01T12:00:00Z",
      now: Date.parse("2026-09-01T12:01:15Z"),
    });

    expect(summary.tone).toBe("running");
    expect(summary.headline).toBe("Analyzing: in progress");
    expect(summary.phases.find((p) => p.key === "preparing")?.state).toBe("completed");
    expect(summary.phases.find((p) => p.key === "analyzing")?.state).toBe("current");
    expect(summary.phases.find((p) => p.key === "analyzing")?.durationMs).toBe(60000);
    expect(summary.phases.find((p) => p.key === "publishing")?.state).toBe("pending");
  });

  test("marks downstream phases skipped when a run fails mid-analysis", () => {
    const stages: StageTimelineStage[] = [
      stage({ stage: "handshake", status: "passed" }),
      stage({ stage: "sniff", status: "failed", started_at: "2026-09-01T12:00:05Z", ended_at: "2026-09-01T12:01:05Z", duration_ms: 60000 }),
    ];

    const summary = buildTenantTimelineSummary({
      status: "failed",
      stages,
      waypoints: [],
      startedAt: "2026-09-01T12:00:00Z",
      endedAt: "2026-09-01T12:01:05Z",
      durationMs: 65000,
    });

    expect(summary.tone).toBe("failed");
    expect(summary.headline).toBe("Stopped during Analyzing");
    expect(summary.phases.find((p) => p.key === "preparing")?.state).toBe("completed");
    expect(summary.phases.find((p) => p.key === "analyzing")?.state).toBe("failed");
    expect(summary.phases.find((p) => p.key === "publishing")?.state).toBe("skipped");
    expect(summary.phases.find((p) => p.key === "completed")?.state).toBe("failed");
    expect(summary.phases.find((p) => p.key === "completed")?.label).toBe("Failed");
  });

  test("handles parked run mid-execution", () => {
    const summary = buildTenantTimelineSummary({
      status: "parked",
      stages: [stage({ stage: "handshake", status: "passed" })],
      waypoints: [],
      startedAt: "2026-09-01T12:00:00Z",
    });

    expect(summary.tone).toBe("waiting");
    expect(summary.headline).toBe("Waiting to resume");
    expect(summary.subline).toBe("Paused at Analyzing");
    expect(summary.phases.find((p) => p.key === "analyzing")?.state).toBe("current");
  });

  test("handles legacy terminal runs with no stage rows without fabricating phases", () => {
    const summary = buildTenantTimelineSummary({
      status: "succeeded",
      stages: [],
      waypoints: [{ key: "completed", label: "Completed", state: "completed", at: "2026-09-01T12:02:00Z" }],
      durationMs: 120000,
    });

    expect(summary.hasStageData).toBe(false);
    expect(summary.progressPercent).toBe(100);
    expect(summary.phases.map((p) => p.key)).toEqual(["queued", "completed"]);
    expect(summary.headline).toBe("Completed in 2m 0s");
  });

  test("marks only the phase owning the active stage current when earlier phases have no rows", () => {
    const summary = buildTenantTimelineSummary({
      status: "running",
      stages: [
        stage({ stage: "sniff", status: "running", started_at: "2026-09-01T12:00:00Z", ended_at: undefined, duration_ms: undefined }),
      ],
      waypoints: [],
      now: Date.parse("2026-09-01T12:00:30Z"),
    });

    expect(summary.headline).toBe("Analyzing: in progress");
    expect(summary.phases.filter((p) => p.state === "current").map((p) => p.key)).toEqual(["analyzing"]);
    expect(summary.phases.find((p) => p.key === "preparing")?.state).toBe("pending");
  });

  test("generalizes unknown future stage ids into Analyzing without leaking them", () => {
    const summary = buildTenantTimelineSummary({
      status: "running",
      stages: [stage({ stage: "secret-internal-step-xyz", status: "running", ended_at: undefined, duration_ms: undefined })],
      waypoints: [],
    });

    expect(summary.phases.find((p) => p.key === "analyzing")?.state).toBe("current");
    expect(summary.phases.filter((p) => p.state === "current").map((p) => p.key)).toEqual(["analyzing"]);
    expect(summary.phases.find((p) => p.key === "preparing")?.state).toBe("pending");
    expect(summary.headline).toBe("Analyzing: in progress");
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("secret-internal-step-xyz");
  });
});
