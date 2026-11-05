import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StageTimeline, stageState, stageStatusLabel, type StageTimelineStage } from "./index";
import { ExecutionTrace } from "./execution-trace";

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

  test("matches artifacts by both scope and stage without repeating run artifacts", () => {
    const html = renderToStaticMarkup(
      <StageTimeline
        startedAt={startedAt}
        endedAt={endedAt}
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
});
