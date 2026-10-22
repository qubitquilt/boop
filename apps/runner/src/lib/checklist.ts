// Progress checklist for the status comment.
//
// The status comment is the run's only progress surface. It
// renders a GitHub task-list section that mirrors the actual
// pipeline and advances as stages start and finish:
//
//   - [x] Prepare the repository — commit a4fafff
//   - [x] Read the diff and context — reviewing 7 of 11 changed files
//   - [x] Classify the change — feature (medium confidence)
//   - [x] Run review lenses — assertion-intent, api-surface
//   - [x] Check prior findings — none (first review)
//   - [x] Verify findings — 3 kept, 2 rejected
//   - [x] Write the review — high confidence
//   - [ ] Retire prior review — skipped (first review)
//   - [x] Post the review summary
//   - [x] Post inline findings — 2 posted
//   - [ ] Auto-fix findings — skipped (not enabled)
//
// State lives IN THE COMMENT BODY (between the boop-checklist
// markers), not in runner memory: the section is parsed from
// the current comment on every update, so a resumed run picks
// up exactly where the dead pod left off (QUB-92 contract).
//
// Transitions are monotonic: pending → in_progress → done,
// with skipped as a terminal state from pending/in_progress.
// A late, out-of-order, or duplicated stage completion can
// never un-check a row. Details (the text after " — ") may be
// rewritten as the run learns more.

export const CHECKLIST_START = "<!-- boop-checklist -->";
export const CHECKLIST_END = "<!-- /boop-checklist -->";

export type ChecklistRowState = "pending" | "in_progress" | "done" | "skipped";

// The rows, in display order. Labels are the merge key when
// parsing a checklist section back out of a comment body —
// keep them stable.
export const CHECKLIST_ROWS = [
  { id: "prepare", label: "Prepare the repository" },
  { id: "context", label: "Read the diff and context" },
  { id: "classify", label: "Classify the change" },
  { id: "lenses", label: "Run review lenses" },
  { id: "prior", label: "Check prior findings" },
  { id: "verify", label: "Verify findings" },
  { id: "write", label: "Write the review" },
  { id: "summary", label: "Post the review summary" },
  { id: "inlines", label: "Post inline findings" },
  { id: "fix", label: "Auto-fix findings" },
  { id: "retire", label: "Retire prior review" },
] as const;

export type ChecklistRowId = (typeof CHECKLIST_ROWS)[number]["id"];

export type RenderedChecklistRow = {
  id: ChecklistRowId;
  label: string;
  state: ChecklistRowState;
  detail?: string;
};

// A stage's contribution to the checklist: which rows move and
// to what. Rows absent from the update keep their current state.
export type ChecklistUpdate = {
  state: ChecklistRowState;
  detail?: string;
};
export type ChecklistUpdates = Partial<Record<ChecklistRowId, ChecklistUpdate>>;

const STATE_RANK: Record<ChecklistRowState, number> = {
  pending: 0,
  in_progress: 1,
  done: 2,
  skipped: 2,
};

const LABEL_TO_ID = new Map<string, ChecklistRowId>(
  CHECKLIST_ROWS.map((r) => [r.label, r.id]),
);

export function initialChecklistRows(): RenderedChecklistRow[] {
  return CHECKLIST_ROWS.map((r) => ({ id: r.id, label: r.label, state: "pending" }));
}

function renderRow(r: RenderedChecklistRow): string {
  switch (r.state) {
    case "done":
      return `- [x] ${r.label}${r.detail ? ` — ${r.detail}` : ""}`;
    case "in_progress":
      return `- [ ] ${r.label} — running`;
    case "skipped":
      return `- [ ] ~~${r.label}~~ — skipped (${r.detail || "not applicable"})`;
    default:
      return `- [ ] ${r.label}`;
  }
}

export function renderChecklist(rows: RenderedChecklistRow[]): string {
  return [CHECKLIST_START, "### Progress", "", ...rows.map(renderRow), CHECKLIST_END].join("\n");
}

// parseChecklist reads the rows back out of a comment body.
// Returns null when the body carries no section (fresh
// comment). Rows it cannot match by label are ignored — an
// older-format section merges down to the rows it shares
// with the current definition.
export function parseChecklist(
  body: string,
): RenderedChecklistRow[] | null {
  const start = body.indexOf(CHECKLIST_START);
  if (start < 0) return null;
  const end = body.indexOf(CHECKLIST_END, start);
  const section = body.slice(
    start + CHECKLIST_START.length,
    end < 0 ? body.length : end,
  );
  const byId = new Map<ChecklistRowId, RenderedChecklistRow>();
  for (const line of section.split("\n")) {
    const m = /^- \[([ xX])\] (.*)$/.exec(line.trim());
    if (!m) continue;
    const checked = m[1] === "x" || m[1] === "X";
    let rest = m[2] ?? "";
    // Skipped rows render as ~~label~~ — skipped (reason).
    const skippedMatch = /^~~(.+?)~~ — skipped \((.*)\)$/.exec(rest);
    let skipped = false;
    if (skippedMatch) {
      skipped = true;
      rest = skippedMatch[1] ?? "";
    }
    // Detail rides after an em-dash separator (" — "). The
    // in-progress suffix ("running") IS the state marker — parse
    // it back into in_progress rather than treating it as a
    // detail.
    let label = rest;
    let detail: string | undefined;
    let inProgress = false;
    const sep = rest.indexOf(" — ");
    if (sep >= 0) {
      label = rest.slice(0, sep).trim();
      const tail = rest.slice(sep + 3).trim();
      if (tail === "running") {
        inProgress = true;
      } else if (tail) {
        detail = tail;
      }
    }
    const id = LABEL_TO_ID.get(label.trim());
    if (!id) continue;
    byId.set(id, {
      id,
      label: label.trim(),
      state: skipped
        ? "skipped"
        : checked
          ? "done"
          : inProgress
            ? "in_progress"
            : "pending",
      ...(detail ? { detail } : {}),
    });
  }
  if (byId.size === 0) return null;
  return CHECKLIST_ROWS.map(
    (r) =>
      byId.get(r.id) || { id: r.id, label: r.label, state: "pending" as const },
  );
}

// mergeChecklist folds a stage's updates into the current rows.
// Monotonic: a row only moves forward (pending → in_progress →
// done; skipped is terminal from pending/in_progress). Detail is
// replaced whenever the update carries one, even at equal rank —
// the run learns more as it goes.
export function mergeChecklist(
  current: RenderedChecklistRow[] | null,
  updates: ChecklistUpdates,
): RenderedChecklistRow[] {
  const rows = current
    ? current.map((r) => ({ ...r }))
    : initialChecklistRows();
  for (const row of rows) {
    const upd = updates[row.id];
    if (!upd) continue;
    if (STATE_RANK[upd.state] > STATE_RANK[row.state]) {
      row.state = upd.state;
    }
    if (upd.detail !== undefined) {
      row.detail = upd.detail;
    } else if (upd.state === "in_progress" && row.state === "in_progress") {
      delete row.detail;
    }
  }
  return rows;
}

// failureSweep builds the updates that close out a FAILED run:
// every row still pending or in progress moves to skipped with a
// "run failed" detail, so the comment never shows a permanently
// "👀 running" row next to the ❌ failure entry. Rows already
// done stay done — completed work is not retroactively failed.
export function failureSweep(
  rows: RenderedChecklistRow[] | null,
  detail = "run failed",
): ChecklistUpdates {
  const out: ChecklistUpdates = {};
  for (const r of rows || initialChecklistRows()) {
    if (r.state === "pending" || r.state === "in_progress") {
      out[r.id] = { state: "skipped", detail };
    }
  }
  return out;
}

// applyChecklistToBody splices the rendered section into a
// comment body: replacing the existing section, or appending one
// when the body has none yet. Returns the body unchanged when the
// rendered section already matches — the caller uses that to skip
// the PATCH entirely.
export function applyChecklistToBody(
  body: string,
  rows: RenderedChecklistRow[],
): string {
  const section = renderChecklist(rows);
  const start = body.indexOf(CHECKLIST_START);
  if (start < 0) {
    return body.trimEnd() + "\n\n" + section;
  }
  const end = body.indexOf(CHECKLIST_END, start);
  if (end < 0) {
    // Malformed section (start without end) — replace the tail.
    return body.slice(0, start) + section;
  }
  const before = body.slice(0, start);
  const after = body.slice(end + CHECKLIST_END.length);
  const rebuilt = before + section + after;
  return rebuilt === body ? body : rebuilt;
}
