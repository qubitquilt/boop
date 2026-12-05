import assert from "node:assert/strict";
import test from "node:test";

import {
  applyRunnerLog,
  applyStageEvent,
  formatDuration,
  initialProgressState,
  type ReviewMeta,
} from "./progress.ts";
import { REPO_SKILL_DISCOVERY_FAILED_MESSAGE } from "../lib/repo_context.ts";

const meta: ReviewMeta = {
  pr: "owner/repo#42",
  head: "abc123456789",
  base: "main",
  model: "openrouter/auto",
  files: 4,
};

test("stage events drive macro and active sub-stage state", () => {
  const state = initialProgressState(meta, 1_000);
  applyStageEvent(
    state,
    { id: "sniff", scope: "", status: "running", ended: false, attempts: 0 },
    1_100,
  );
  applyStageEvent(
    state,
    { id: "dispatch", scope: "sniff", status: "running", ended: false, attempts: 0 },
    1_200,
  );
  applyStageEvent(
    state,
    { id: "dispatch", scope: "sniff", status: "passed", ended: true, attempts: 2 },
    2_200,
  );

  assert.equal(state.stages.sniff?.status, "running");
  assert.equal(state.activeSubstage?.id, "dispatch");
  assert.equal(state.activeSubstage?.status, "passed");
  assert.equal(state.activeSubstage?.durationMs, 1_000);
  assert.equal(state.activeSubstage?.attempts, 2);
  assert.equal(state.substageHistory.length, 1);
  assert.equal(state.substageHistory[0]?.id, "dispatch");
});

test("runner logs track experts, findings, verdict, and warnings", () => {
  const state = initialProgressState(meta, 1_000);
  applyRunnerLog(state, {
    level: "INFO",
    stage: "dispatch",
    msg: "picked experts",
    names: ["api-surface", "readability"],
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "expert",
    msg: "completed",
    expert: "api-surface",
    findings: 3,
  });
  applyRunnerLog(state, {
    level: "ERROR",
    stage: "walkthrough",
    msg: "llm call failed",
    err: "model unavailable",
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "summary",
    msg: "merge signal derived",
    verdict: "approved",
    coverage: "complete",
    open_blocking: 0,
  });

  assert.equal(state.expertTotal, 2);
  assert.deepEqual(state.completedExperts, ["api-surface"]);
  assert.equal(state.findings, 3);
  assert.equal(state.warnings.length, 1);
  assert.equal(state.warnings[0]?.detail, "model unavailable");
  assert.equal(state.verdict, "approved");
  assert.equal(state.coverage, "complete");
  assert.ok(state.activity.length >= 4);
});

test("recovered resumed experts count as completed with their findings", () => {
  const state = initialProgressState(meta, 1_000);
  applyRunnerLog(state, {
    level: "INFO",
    stage: "dispatch",
    msg: "picked experts",
    names: ["api-surface", "readability"],
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "expert",
    msg: "api-surface resumed from snapshot",
    expert: "api-surface",
    recovered: true,
    findingCount: 2,
  });
  assert.deepEqual(state.completedExperts, ["api-surface"]);
  assert.equal(state.findings, 2);
});

test("a resumed expert without a recovered result stays failed", () => {
  const state = initialProgressState(meta, 1_000);
  applyRunnerLog(state, {
    level: "INFO",
    stage: "dispatch",
    msg: "picked experts",
    names: ["api-surface"],
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "expert",
    msg: "api-surface resumed from snapshot",
    expert: "api-surface",
    recovered: false,
    findingCount: 0,
  });
  assert.deepEqual(state.completedExperts, []);
  assert.deepEqual(state.failedExperts, ["api-surface"]);
});

test("expected local skips and local artifact absence are not warnings", () => {
  const state = initialProgressState(meta, 1_000);
  applyRunnerLog(state, {
    level: "ERROR",
    stage: "scope",
    msg: "artifacts runtime absent; freeze manifest not recorded",
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "fix",
    msg: "auto_fix flag off; stage skipped",
  });
  applyRunnerLog(state, {
    level: "INFO",
    stage: "status",
    msg: "checklist skip (local review)",
  });

  assert.equal(state.warnings.length, 0);
});

test("a failed fallback is not hidden by the word skipped", () => {
  // The line the repo-context stage emits when the discovery query
  // fails. It carries "skipped", so the warning rule has to keep
  // recognizing the failure word in it — otherwise a run that lost
  // every repository skill file reports no warning at all.
  //
  // The message is imported, not copied: a reword of the stage's log
  // line must fail this test loudly rather than silently drop the
  // warning.
  const state = initialProgressState(meta, 1_000);
  applyRunnerLog(state, {
    level: "INFO",
    stage: "repo-context",
    msg: REPO_SKILL_DISCOVERY_FAILED_MESSAGE,
  });

  assert.equal(state.warnings.length, 1);
  assert.equal(
    state.warnings[0]?.message,
    REPO_SKILL_DISCOVERY_FAILED_MESSAGE,
  );
});

test("formatDuration uses readable terminal units", () => {
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(250), "250ms");
  assert.equal(formatDuration(1_500), "1.5s");
  assert.equal(formatDuration(65_000), "1m 05s");
  assert.equal(formatDuration(3_725_000), "1h 02m");
});
