import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  StageTimeline,
  groupStagesHierarchy,
  stageState,
  stageStatusLabel,
  type StageTimelineStage,
} from "./index";
import { ExecutionTrace } from "./execution-trace";
import { RunLifecycleStrip, type LifecycleWaypoint } from "./lifecycle-strip";
import { LiveToggle } from "./live-toggle";

const startedAt = "2026-01-01T00:00:00.000Z";
const endedAt = "2026-01-01T00:01:00.000Z";

function stage(overrides: Partial<StageTimelineStage> = {}): StageTimelineStage {
  return { stage: "review", started_at: startedAt, ...overrides };
}

describe("stage timeline", () => {
  test("keeps missing outcomes unknown and terminal stages closed", () => {
    expect(stageStatusLabel(stage())).toBe("unknown");
    expect(stageStatusLabel(stage({ status: "retrying" }))).toBe("retrying");
    expect(stageState(stage({ status: "passed" }))).toBe("closed");
    expect(stageState(stage({ status: "unknown" }))).toBe("unknown");
  });

  test("does not claim an unfinished span is running after the run ends", () => {
    const html = renderToStaticMarkup(<ExecutionTrace runActive={false} events={[{
      sequence: 1, event_id: "event", span_id: "span", kind: "tool_call", status: "running",
      scope: "", stage: "review", name: "read_file", recorded_at: startedAt,
    }]} />);
    expect(html).toContain("outcome not recorded");
  });

  test("renders queued status copy instead of an empty trace", () => {
    const html = renderToStaticMarkup(
      <StageTimeline
        stages={[]}
        startedAt=""
        enqueuedAt={startedAt}
        now={Date.parse(endedAt)}
        liveState="queued"
      />,
    );
    expect(html).toContain('data-testid="stage-timeline-empty"');
    expect(html).toContain("Queued — waiting for an available review slot.");
    expect(html).toContain("Queued for 1m 0s.");
    expect(html).not.toContain("No stage rows recorded for this run.");
  });

  test("renders parked status copy for empty and populated timelines", () => {
    const emptyHtml = renderToStaticMarkup(
      <StageTimeline stages={[]} startedAt="" liveState="parked" />,
    );
    expect(emptyHtml).toContain("Parked — waiting to resume.");
    expect(emptyHtml).not.toContain("No stage rows recorded for this run.");

    const populatedHtml = renderToStaticMarkup(
      <StageTimeline
        stages={[stage({ stage: "clone", status: "passed", ended_at: endedAt })]}
        startedAt={startedAt}
        liveState="parked"
      />,
    );
    expect(populatedHtml).toContain('data-testid="stage-timeline-status"');
    expect(populatedHtml).toContain("Parked — waiting to resume.");
    expect(populatedHtml).toContain('data-testid="stage-row-clone"');
  });

  test("matches artifacts by both scope and stage without repeating run artifacts", () => {
    const html = renderToStaticMarkup(
      <StageTimeline
        startedAt={startedAt}
        endedAt={endedAt}
        liveState="terminal"
        stages={[
          stage({ stage: "narrate", status: "passed", ended_at: endedAt }),
          stage({ stage: "narrate", scope: "sniff", status: "failed", ended_at: endedAt }),
        ]}
        artifacts={[
          { id: 1, kind: "macro-artifact", size_bytes: 1, stage: "narrate" },
          { id: 2, kind: "scoped-artifact", size_bytes: 1, stage: "narrate", scope: "sniff" },
          { id: 3, kind: "run-artifact", size_bytes: 1 },
        ]}
      />,
    );
    const firstRow = html.indexOf('data-testid="stage-row-narrate"');
    const secondRow = html.indexOf('data-testid="stage-row-narrate"', firstRow + 1);
    expect(html.slice(firstRow, secondRow)).toContain("macro-artifact");
    expect(html.slice(firstRow, secondRow)).not.toContain("scoped-artifact");
    expect(html.slice(secondRow)).toContain("scoped-artifact");
    expect(html).not.toContain("run-artifact");
    expect(html).toContain('data-stage-status="passed"');
    expect(html).toContain('data-stage-status="failed"');
    expect(html).toContain('data-testid="stage-bar-narrate"');
  });

  test("LiveToggle exposes WCAG 2.2.2 pause/resume semantics, focus ring, touch target, and terminal disabled state", () => {
    const activeHtml = renderToStaticMarkup(
      <LiveToggle liveState="running" paused={false} onToggle={() => {}} />,
    );
    expect(activeHtml).toContain('data-testid="live-toggle"');
    expect(activeHtml).toContain('data-boop-touch=""');
    expect(activeHtml).toContain("focus-visible:ring-3");
    expect(activeHtml).toContain('aria-pressed="true"');
    expect(activeHtml).toContain('role="status"');
    expect(activeHtml).toContain('aria-live="polite"');
    expect(activeHtml).toContain("Live updates active.");

    const pausedHtml = renderToStaticMarkup(
      <LiveToggle liveState="queued" paused={true} onToggle={() => {}} />,
    );
    expect(pausedHtml).toContain('aria-pressed="false"');
    expect(pausedHtml).toContain("Live (paused)");
    expect(pausedHtml).toContain("Live updates paused.");

    const terminalHtml = renderToStaticMarkup(
      <LiveToggle liveState="terminal" paused={false} onToggle={() => {}} />,
    );
    expect(terminalHtml).toContain("disabled");
    expect(terminalHtml).toContain('aria-pressed="false"');
    expect(terminalHtml).toContain("Run completed. Live updates stopped.");
  });

  test("RunLifecycleStrip renders semantic ordered list, aria-current step, relative times, and admin-only payload disclosure", () => {
    const waypoints: LifecycleWaypoint[] = [
      {
        key: "received",
        label: "Received",
        state: "completed",
        at: "2026-01-01T00:00:00.000Z",
        payload: { delivery_id: "deliv-1", hmac_outcome: "verified" },
      },
      {
        key: "enqueued",
        label: "Enqueued",
        state: "completed",
        at: "2026-01-01T00:00:02.000Z",
      },
      {
        key: "running",
        label: "Running",
        state: "current",
        at: "2026-01-01T00:00:05.000Z",
        payload: { stage_count: 3 },
      },
    ];

    // Tenant mode (default showPayload=false): semantic <ol>/<li>, aria-current="step" on running, no payload disclosure.
    const tenantHtml = renderToStaticMarkup(
      <RunLifecycleStrip waypoints={waypoints} now={Date.parse("2026-01-01T00:00:15.000Z")} />,
    );
    expect(tenantHtml).toContain("<nav");
    expect(tenantHtml).toContain("<ol");
    expect(tenantHtml).toContain('data-testid="run-lifecycle-strip"');
    expect(tenantHtml).toContain('data-testid="lifecycle-waypoint-received"');
    expect(tenantHtml).toContain('data-testid="lifecycle-waypoint-enqueued"');
    expect(tenantHtml).toContain('data-testid="lifecycle-waypoint-running"');
    expect(tenantHtml).toContain('aria-current="step"');
    expect(tenantHtml).toContain("15s ago");
    expect(tenantHtml).toContain("10s ago");
    expect(tenantHtml).not.toContain("deliv-1");
    expect(tenantHtml).not.toContain("<details");

    // Admin mode (showPayload=true): renders accessible disclosure with touch target and --ring focus ring.
    const adminHtml = renderToStaticMarkup(
      <RunLifecycleStrip waypoints={waypoints} showPayload />,
    );
    expect(adminHtml).toContain('data-testid="lifecycle-payload-received"');
    expect(adminHtml).toContain('data-boop-touch=""');
    expect(adminHtml).toContain("focus-visible:ring-3");
    expect(adminHtml).toContain("focus-visible:ring-ring");
    expect(adminHtml).toContain("deliv-1");
    expect(adminHtml).toContain("+2.0s");
    expect(adminHtml).toContain("+5.0s");

    // Empty waypoints renders nothing.
    expect(renderToStaticMarkup(<RunLifecycleStrip waypoints={[]} />)).toBe("");
  });

  test("RunLifecycleStrip renders admin payloads outside the ordered list", () => {
    const html = renderToStaticMarkup(
      <RunLifecycleStrip
        showPayload
        waypoints={[
          {
            key: "received",
            label: "Received",
            state: "completed",
            at: "2026-01-01T00:00:00.000Z",
            payload: { delivery_id: "deliv-1", hmac_outcome: "verified" },
          },
          {
            key: "completed",
            label: "Completed",
            state: "completed",
            at: "2026-01-01T00:01:00.000Z",
          },
        ]}
      />,
    );
    const olEnd = html.indexOf("</ol>");
    const payloadPos = html.indexOf('data-testid="lifecycle-payload-received"');
    expect(olEnd).toBeGreaterThan(-1);
    expect(payloadPos).toBeGreaterThan(olEnd);
    expect(html).toContain("2 fields");
  });

  test("groupStagesHierarchy nests scoped sub-stages under their macro stage and keeps orphans top-level", () => {
    const groups = groupStagesHierarchy([
      stage({ stage: "clone", status: "passed" }),
      stage({ stage: "sniff", status: "passed" }),
      stage({ stage: "select", scope: "sniff", status: "passed" }),
      stage({ stage: "narrate", scope: "sniff", status: "failed" }),
      stage({ stage: "orphan", scope: "missing-macro", status: "passed" }),
    ]);

    expect(groups.map((g) => g.stage.stage)).toEqual(["clone", "sniff", "orphan"]);
    expect(groups[0]?.children).toEqual([]);
    expect(groups[1]?.children.map((c) => c.stage)).toEqual(["select", "narrate"]);
    expect(groups[2]?.children).toEqual([]);
  });

  test("groupStagesHierarchy inserts orphan sub-stages at their recorded index and nests forward-referenced children", () => {
    const groups = groupStagesHierarchy([
      stage({ stage: "clone", status: "passed" }),
      stage({ stage: "early-orphan", scope: "missing-macro", status: "passed" }),
      stage({ stage: "select", scope: "sniff", status: "passed" }),
      stage({ stage: "sniff", status: "passed" }),
      stage({ stage: "late-orphan", scope: "another-missing", status: "passed" }),
      stage({ stage: "summary", status: "passed" }),
    ]);

    expect(groups.map((g) => g.stage.stage)).toEqual([
      "clone",
      "early-orphan",
      "sniff",
      "late-orphan",
      "summary",
    ]);
    expect(groups[2]?.children.map((c) => c.stage)).toEqual(["select"]);
    expect(groups[1]?.children).toEqual([]);
    expect(groups[3]?.children).toEqual([]);
  });

  test("StageTimeline collapses passed sub-stages by default, auto-expands failed ones, and shows summary metrics", () => {
    const collapsedHtml = renderToStaticMarkup(
      <StageTimeline
        startedAt={startedAt}
        endedAt={endedAt}
        liveState="terminal"
        stages={[
          stage({ stage: "sniff", status: "passed", ended_at: endedAt, duration_ms: 60000 }),
          stage({ stage: "select", scope: "sniff", status: "passed", ended_at: endedAt, duration_ms: 5000 }),
        ]}
      />,
    );
    expect(collapsedHtml).toContain("1 stage · 1 sub-stage");
    expect(collapsedHtml).toContain("1m 0s");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('data-testid="stage-row-select"');

    const expandedHtml = renderToStaticMarkup(
      <StageTimeline
        startedAt={startedAt}
        endedAt={endedAt}
        liveState="terminal"
        stages={[
          stage({ stage: "sniff", status: "failed", ended_at: endedAt, duration_ms: 60000 }),
          stage({ stage: "narrate", scope: "sniff", status: "failed", ended_at: endedAt, duration_ms: 30000 }),
        ]}
      />,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('data-testid="stage-row-narrate"');
    expect(expandedHtml).toContain("2 failed");
  });
});
