// Tests for the status-comment checklist: rendering, parsing
// (state lives in the comment body so resumed runs pick up where
// the dead pod left off), and the monotonic merge.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyChecklistToBody,
  CHECKLIST_END,
  CHECKLIST_ROWS,
  CHECKLIST_START,
  failureSweep,
  initialChecklistRows,
  mergeChecklist,
  parseChecklist,
  renderChecklist,
  type RenderedChecklistRow,
} from "./checklist.ts";
import { compareCodeUnit } from "./strings.ts";

function allPending(): RenderedChecklistRow[] {
  return initialChecklistRows();
}

function rowById(
  rows: RenderedChecklistRow[],
  id: (typeof CHECKLIST_ROWS)[number]["id"],
): RenderedChecklistRow {
  const found = rows.find((r) => r.id === id);
  assert.ok(found, `row ${id} missing from the checklist definition`);
  return found;
}

test("renderChecklist: initial rows render as an unchecked task list", () => {
  const out = renderChecklist(allPending());
  for (const row of CHECKLIST_ROWS) {
    assert.ok(out.includes(`- [ ] ${row.label}`), `missing unchecked row: ${row.label}`);
  }
  assert.match(out, /### Progress/);
});

test("the checklist rows are the pipeline, in stage order", () => {
  // The checklist is the run's only progress surface, so the rows
  // must mirror the macro stage order: cleanup (retire) runs LAST,
  // after the auto-fix pass. A row that does not map to a stage is a
  // false signal for the author.
  assert.deepEqual(
    CHECKLIST_ROWS.map((r) => r.id),
    [
      "prepare",
      "context",
      "plan",
      "lenses",
      "prior",
      "verify",
      "write",
      "summary",
      "inlines",
      "fix",
      "retire",
    ],
  );
});

test("renderChecklist: state variants render distinctly (no emoji)", () => {
  const rows = allPending().map((r) => {
    if (r.id === "prepare") return { ...r, state: "done" as const, detail: "commit abc1234" };
    if (r.id === "context") return { ...r, state: "done" as const, detail: "reviewing 7 of 11 changed files" };
    if (r.id === "plan") return { ...r, state: "in_progress" as const };
    if (r.id === "lenses") return { ...r, state: "done" as const, detail: "assertion-intent" };
    if (r.id === "prior") return { ...r, state: "done" as const, detail: "none (first review)" };
    if (r.id === "verify") return { ...r, state: "skipped" as const, detail: "no findings to verify" };
    return r;
  });
  const out = renderChecklist(rows);
  assert.match(out, /- \[x\] Prepare the repository — commit abc1234/);
  assert.match(out, /- \[x\] Read the diff and context — reviewing 7 of 11 changed files/);
  assert.match(out, /- \[ \] Plan the review — running/);
  assert.match(out, /- \[x\] Run review lenses — assertion-intent/);
  assert.match(out, /- \[x\] Check prior findings — none \(first review\)/);
  assert.match(
    out,
    /- \[ \] ~~Verify findings~~ — skipped \(no findings to verify\)/,
  );
  // No emoji anywhere on the progress surface.
  assert.doesNotMatch(out, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test("parseChecklist: round-trips a rendered section", () => {
  const rows = allPending().map((r) =>
    r.id === "prepare"
      ? { ...r, state: "done" as const }
      : r.id === "plan"
        ? { ...r, state: "in_progress" as const }
        : r,
  );
  const body = `header\n\n${renderChecklist(rows)}\n\n<!-- boop-state: {"passed":[],"sub":{}} -->\n`;
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  assert.equal(parsed.length, CHECKLIST_ROWS.length);
  assert.equal(rowById(parsed, "prepare").state, "done");
  assert.equal(rowById(parsed, "plan").state, "in_progress");
  assert.equal(rowById(parsed, "summary").state, "pending");
});

test("parseChecklist: returns null when the body has no checklist section", () => {
  assert.equal(parseChecklist("just some prose\n- a bullet"), null);
});

test("parseChecklist: reads done rows with detail and skipped rows", () => {
  const body = [
    CHECKLIST_START,
    "### Progress",
    "",
    "- [x] Check prior findings — 3 prior — 2 fixed, 1 still open",
    "- [ ] ~~Retire prior review~~ — skipped (first review)",
    CHECKLIST_END,
  ].join("\n");
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  const prior = rowById(parsed, "prior");
  assert.equal(prior.state, "done");
  assert.equal(prior.detail, "3 prior — 2 fixed, 1 still open");
  assert.equal(rowById(parsed, "retire").state, "skipped");
});

test("parseChecklist: reads the running suffix back as in_progress", () => {
  const body = [
    CHECKLIST_START,
    "### Progress",
    "",
    "- [x] Prepare the repository — commit abc1234",
    "- [ ] Run review lenses — running",
    "- [ ] Write the review",
    CHECKLIST_END,
  ].join("\n");
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  assert.equal(rowById(parsed, "lenses").state, "in_progress");
  assert.equal(rowById(parsed, "write").state, "pending");
});

test("mergeChecklist: null current starts from all-pending", () => {
  const merged = mergeChecklist(null, { prepare: { state: "done" } });
  assert.equal(rowById(merged, "prepare").state, "done");
  assert.equal(rowById(merged, "summary").state, "pending");
});

test("mergeChecklist: transitions are monotonic (done can never regress)", () => {
  const done = mergeChecklist(allPending(), { prepare: { state: "done" } });
  const regressed = mergeChecklist(done, { prepare: { state: "in_progress" } });
  assert.equal(rowById(regressed, "prepare").state, "done");
  const pending = mergeChecklist(done, { prepare: { state: "pending" } });
  assert.equal(rowById(pending, "prepare").state, "done");
});

test("mergeChecklist: skipped is terminal from pending and in_progress", () => {
  const skipped = mergeChecklist(allPending(), {
    retire: { state: "skipped", detail: "first review" },
  });
  assert.equal(rowById(skipped, "retire").state, "skipped");
  const running = mergeChecklist(allPending(), { lenses: { state: "in_progress" } });
  const skippedAfter = mergeChecklist(running, {
    lenses: { state: "skipped", detail: "every expert failed" },
  });
  assert.equal(rowById(skippedAfter, "lenses").state, "skipped");
});

test("mergeChecklist: detail updates at equal rank (verify learns final counts)", () => {
  const filtered = mergeChecklist(allPending(), {
    verify: { state: "done", detail: "5 findings kept, 1 rejected" },
  });
  const challenged = mergeChecklist(filtered, {
    verify: { state: "done", detail: "4 findings kept, 2 rejected" },
  });
  const verify = rowById(challenged, "verify");
  assert.equal(verify.state, "done");
  assert.equal(verify.detail, "4 findings kept, 2 rejected");
});

test("applyChecklistToBody: appends the section to a body with none", () => {
  const body = "**Reviewing `abc`** (review)\n\nUpdates appear here as the run progresses.";
  const out = applyChecklistToBody(body, allPending());
  assert.match(out, /- \[ \] Prepare the repository/);
  assert.ok(out.includes(CHECKLIST_START) && out.includes(CHECKLIST_END));
});

test("applyChecklistToBody: replaces an existing section in place", () => {
  const body = `header\n\n${renderChecklist(allPending())}\n\n<!-- boop-state: {"passed":[],"sub":{}} -->`;
  const advanced = allPending().map((r) =>
    r.id === "prepare" ? { ...r, state: "done" as const } : r,
  );
  const out = applyChecklistToBody(body, advanced);
  assert.equal(out.indexOf(CHECKLIST_START), body.indexOf(CHECKLIST_START));
  assert.match(out, /- \[x\] Prepare the repository/);
  assert.match(out, /<!-- boop-state: /);
});

test("applyChecklistToBody: returns the same string when nothing changed (skip-the-PATCH guard)", () => {
  const rows = allPending();
  const once = applyChecklistToBody("header\n", rows);
  const twice = applyChecklistToBody(once, rows);
  assert.equal(twice, once);
});

test("failureSweep: closes out only pending and in-progress rows", () => {
  // A failed run must not show "running" forever, and must
  // not retroactively fail completed rows.
  const rows = allPending().map((r) => {
    if (r.id === "prepare") return { ...r, state: "done" as const, detail: undefined };
    if (r.id === "prior") return { ...r, state: "done" as const, detail: "none (first review)" };
    if (r.id === "plan") return { ...r, state: "in_progress" as const };
    return r;
  });
  const sweep = failureSweep(rows);
  // Terminal rows get no update — done rows keep state + detail.
  // plan is in_progress in this fixture, so it is swept too.
  assert.equal(
    Object.keys(sweep).sort(compareCodeUnit).join(","),
    "context,fix,inlines,lenses,plan,retire,summary,verify,write",
  );
  assert.deepEqual(sweep.summary, { state: "skipped", detail: "run failed" });
  // null current → sweep every row (fresh comment, nothing done).
  const fresh = failureSweep(null);
  assert.equal(Object.keys(fresh).length, CHECKLIST_ROWS.length);
  // Rendering a swept row shows the failure, not a fake check.
  const merged = mergeChecklist(rows, sweep);
  const out = renderChecklist(merged);
  assert.match(out, /- \[x\] Check prior findings — none \(first review\)/);
  assert.match(out, /- \[ \] ~~Post the review summary~~ — skipped \(run failed\)/);
});

test("parseChecklist: ignores unknown rows so older formats merge cleanly", () => {
  const body = [
    CHECKLIST_START,
    "### Progress",
    "",
    "- [x] Some retired row — done",
    "- [x] Prepare the repository",
    CHECKLIST_END,
  ].join("\n");
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  // Retired rows vanish; known rows keep their state; the rest
  // of the rows come back pending.
  assert.equal(parsed.length, CHECKLIST_ROWS.length);
  assert.equal(rowById(parsed, "prepare").state, "done");
  assert.equal(rowById(parsed, "context").state, "pending");
});
