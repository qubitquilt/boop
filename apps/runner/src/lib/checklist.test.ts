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

function allPending(): RenderedChecklistRow[] {
  return initialChecklistRows();
}

test("renderChecklist: initial rows render as an unchecked task list", () => {
  const out = renderChecklist(allPending());
  for (const row of CHECKLIST_ROWS) {
    assert.ok(out.includes(`- [ ] ${row.label}`), `missing unchecked row: ${row.label}`);
  }
  assert.match(out, /### Progress/);
});

test("renderChecklist: state variants render distinctly", () => {
  const rows: RenderedChecklistRow[] = [
    { id: "gather", label: "Gather context (diff, files, walkthrough)", state: "done" },
    { id: "prior", label: "Check prior findings", state: "done", detail: "none (first review)" },
    { id: "gate", label: "Requirements gate", state: "in_progress" },
    { id: "pattern", label: "Pattern + hierarchy check", state: "done", detail: "design-pattern" },
    {
      id: "correctness",
      label: "Correctness / safety / surface area review",
      state: "skipped",
      detail: "no expert dispatched",
    },
    { id: "inlines", label: "Post inline findings", state: "pending" },
    { id: "summary", label: "Final summary", state: "pending" },
  ];
  const out = renderChecklist(rows);
  assert.match(out, /- \[x\] Gather context \(diff, files, walkthrough\)/);
  assert.match(out, /- \[x\] Check prior findings — none \(first review\)/);
  assert.match(out, /- \[ \] Requirements gate — 👀 running/);
  assert.match(out, /- \[x\] Pattern \+ hierarchy check — design-pattern/);
  assert.match(
    out,
    /- \[ \] ~~Correctness \/ safety \/ surface area review~~ — skipped \(no expert dispatched\)/,
  );
});

test("parseChecklist: round-trips a rendered section", () => {
  const rows: RenderedChecklistRow[] = allPending().map((r) =>
    r.id === "gather"
      ? { ...r, state: "done" as const }
      : r.id === "gate"
        ? { ...r, state: "in_progress" as const }
        : r,
  );
  const body = `header\n\n${renderChecklist(rows)}\n\n<!-- boop-timeline -->\n- 🤝 paw-shaken in`;
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  assert.equal(parsed.length, CHECKLIST_ROWS.length);
  assert.equal(parsed[0]?.state, "done");
  assert.equal(parsed[2]?.state, "in_progress");
  assert.equal(parsed[5]?.state, "pending");
});

test("parseChecklist: returns null when the body has no checklist section", () => {
  assert.equal(parseChecklist("just a timeline\n- 🥎 fetched"), null);
});

test("parseChecklist: reads done rows with detail and skipped rows", () => {
  const body = [
    CHECKLIST_START,
    "### Progress",
    "",
    "- [x] Check prior findings — 3 prior — 2 fixed, 1 still open",
    "- [ ] ~~Pattern + hierarchy check~~ — skipped (no expert dispatched)",
    CHECKLIST_END,
  ].join("\n");
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  const prior = parsed.find((r) => r.id === "prior");
  assert.equal(prior?.state, "done");
  assert.equal(prior?.detail, "3 prior — 2 fixed, 1 still open");
  const pattern = parsed.find((r) => r.id === "pattern");
  assert.equal(pattern?.state, "skipped");
});

test("mergeChecklist: null current starts from all-pending", () => {
  const merged = mergeChecklist(null, { gather: { state: "done" } });
  const gather = merged.find((r) => r.id === "gather");
  assert.equal(gather?.state, "done");
  const summary = merged.find((r) => r.id === "summary");
  assert.equal(summary?.state, "pending");
});

test("mergeChecklist: transitions are monotonic (done can never regress)", () => {
  const done = mergeChecklist(allPending(), { gather: { state: "done" } });
  const regressed = mergeChecklist(done, { gather: { state: "in_progress" } });
  assert.equal(regressed.find((r) => r.id === "gather")?.state, "done");
  const pending = mergeChecklist(done, { gather: { state: "pending" } });
  assert.equal(pending.find((r) => r.id === "gather")?.state, "done");
});

test("mergeChecklist: skipped is terminal from pending and in_progress", () => {
  const skipped = mergeChecklist(allPending(), {
    pattern: { state: "skipped", detail: "no expert dispatched" },
  });
  assert.equal(skipped.find((r) => r.id === "pattern")?.state, "skipped");
  const running = mergeChecklist(allPending(), { pattern: { state: "in_progress" } });
  const skippedAfter = mergeChecklist(running, {
    pattern: { state: "skipped", detail: "expert failed" },
  });
  assert.equal(skippedAfter.find((r) => r.id === "pattern")?.state, "skipped");
});

test("mergeChecklist: detail updates at equal rank (gate learns kill-filter counts)", () => {
  const classified = mergeChecklist(allPending(), {
    gate: { state: "done", detail: "classified as feature (high confidence)" },
  });
  const filtered = mergeChecklist(classified, {
    gate: { state: "done", detail: "5 findings kept, 1 rejected" },
  });
  const gate = filtered.find((r) => r.id === "gate");
  assert.equal(gate?.state, "done");
  assert.equal(gate?.detail, "5 findings kept, 1 rejected");
});

test("applyChecklistToBody: inserts the section before the timeline marker", () => {
  const body = "🐾 **Boop's on the case!** (review)\n\n<!-- boop-timeline -->\n- 🤝 paw-shaken in";
  const out = applyChecklistToBody(body, allPending());
  const checklistAt = out.indexOf(CHECKLIST_START);
  const timelineAt = out.indexOf("<!-- boop-timeline -->");
  assert.ok(checklistAt >= 0);
  assert.ok(timelineAt > checklistAt);
  // The timeline content survives untouched.
  assert.match(out, /- 🤝 paw-shaken in/);
});

test("applyChecklistToBody: replaces an existing section in place", () => {
  const body = `header\n\n${renderChecklist(allPending())}\n\n<!-- boop-timeline -->`;
  const advanced = allPending().map((r) =>
    r.id === "gather" ? { ...r, state: "done" as const } : r,
  );
  const out = applyChecklistToBody(body, advanced);
  assert.equal(out.indexOf(CHECKLIST_START), body.indexOf(CHECKLIST_START));
  assert.match(out, /- \[x\] Gather context/);
  assert.match(out, /<!-- boop-timeline -->/);
});

test("failureSweep: closes out only pending and in-progress rows", () => {
  // A failed run must not show "👀 running" forever, and must
  // not retroactively fail completed rows.
  const rows: RenderedChecklistRow[] = allPending().map((r) => {
    if (r.id === "gather") return { ...r, state: "done" as const, detail: undefined };
    if (r.id === "prior") return { ...r, state: "done" as const, detail: "none (first review)" };
    if (r.id === "gate") return { ...r, state: "in_progress" as const };
    return r;
  });
  const sweep = failureSweep(rows);
  // Terminal rows get no update — done rows keep state + detail.
  // gate is in_progress in this fixture, so it is swept too.
  assert.equal(
    Object.keys(sweep).sort().join(","),
    "correctness,gate,inlines,pattern,summary",
  );
  assert.deepEqual(sweep.summary, { state: "skipped", detail: "run failed" });
  // null current → sweep every row (fresh comment, nothing done).
  const fresh = failureSweep(null);
  assert.equal(Object.keys(fresh).length, CHECKLIST_ROWS.length);
  // Rendering a swept row shows the failure, not a fake check.
  const merged = mergeChecklist(rows, sweep);
  const out = renderChecklist(merged);
  assert.match(out, /- \[x\] Check prior findings — none \(first review\)/);
  assert.match(out, /- \[ \] ~~Final summary~~ — skipped \(run failed\)/);
});

test("applyChecklistToBody: returns the same string when nothing changed (skip-the-PATCH guard)", () => {
  const rows = allPending();
  const once = applyChecklistToBody("header\n\n<!-- boop-timeline -->", rows);
  const twice = applyChecklistToBody(once, rows);
  assert.equal(twice, once);
});

test("applyChecklistToBody: appends a section to a body with no markers", () => {
  const out = applyChecklistToBody("just some text", allPending());
  assert.match(out, new RegExp(CHECKLIST_START));
  assert.match(out, /- \[ \] Gather context/);
});

test("parseChecklist: ignores unknown rows so older formats merge cleanly", () => {
  const body = [
    CHECKLIST_START,
    "### Progress",
    "",
    "- [x] Some retired row — done",
    "- [x] Gather context (diff, files, walkthrough)",
    CHECKLIST_END,
  ].join("\n");
  const parsed = parseChecklist(body);
  assert.ok(parsed);
  // Retired rows vanish; known rows keep their state; the rest
  // of the rows come back pending.
  assert.equal(parsed.length, CHECKLIST_ROWS.length);
  assert.equal(parsed[0]?.state, "done");
  assert.equal(parsed[1]?.state, "pending");
});
