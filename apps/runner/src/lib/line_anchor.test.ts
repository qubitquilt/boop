// Tests for the BOOP-438 snippet-anchored line resolver.
//
// The resolver is the load-bearing piece of the ticket: a comment
// carries a verbatim `existing_code` snippet and the runner derives
// the line from it. These fixtures pin the cases the exit criterion
// names — indentation and diff markers, a moved line, a rename, a
// snippet that is not in the diff, and a unique cross-file match.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAnchorLine,
  parseUnifiedDiff,
  resolveInlineAnchor,
  resolveReviewAnchors,
  splitAndNormalizeAnchor,
} from "./line_anchor.ts";

const MOVE_DIFF = [
  "diff --git a/src/foo.ts b/src/foo.ts",
  "--- a/src/foo.ts",
  "+++ b/src/foo.ts",
  "@@ -10,3 +10,4 @@",
  " const a = 1;",
  "+const inserted = true;",
  " const b = 2;",
  " const c = 3;",
].join("\n");

const RENAME_DIFF = [
  "diff --git a/old/name.ts b/new/name.ts",
  "similarity index 90%",
  "rename from old/name.ts",
  "rename to new/name.ts",
  "--- a/old/name.ts",
  "+++ b/new/name.ts",
  "@@ -1,3 +1,3 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  " const c = 4;",
].join("\n");

// reader builds an async readFile from a path→text map; missing
// paths read as null (the resolver's "no content" case).
function reader(files: Record<string, string>) {
  return async (p: string): Promise<string | null> => files[p] ?? null;
}

test("normalizeAnchorLine trims and strips one diff marker", () => {
  assert.equal(normalizeAnchorLine("   const x = 1;  "), "const x = 1;");
  assert.equal(normalizeAnchorLine("+  const x = 1;"), "const x = 1;");
  assert.equal(normalizeAnchorLine("- const x = 1;"), "const x = 1;");
});

test("splitAndNormalizeAnchor drops blank lines", () => {
  assert.deepEqual(splitAndNormalizeAnchor("  a \n\n+  b\n"), ["a", "b"]);
});

test("parseUnifiedDiff captures new paths and hunk line numbers", () => {
  const diffs = parseUnifiedDiff(MOVE_DIFF);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]!.oldPath, "src/foo.ts");
  assert.equal(diffs[0]!.newPath, "src/foo.ts");
  assert.equal(diffs[0]!.hunks.length, 1);
  assert.equal(diffs[0]!.hunks[0]!.newStart, 10);
  assert.equal(diffs[0]!.hunks[0]!.lines.length, 4);
});

test("resolveInlineAnchor finds a snippet in the new-side hunk", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const c = 3;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 13);
  assert.equal(r.endLine, 13);
});

test("resolveInlineAnchor ignores indentation and a copied diff marker", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "   +const c = 3;   " },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.line, 13);
});

test("a moved line resolves to its current line, not a stale number", async () => {
  // The comment still carries the old model line (the field a legacy
  // run would have used). The snippet wins: `const c = 3;` is now on
  // line 13 after the insert shifted it.
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 12, body: "b", existingCode: "const c = 3;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.line, 13);
});

test("a multi-line snippet resolves to its first and last line", async () => {
  const r = await resolveInlineAnchor(
    {
      path: "src/foo.ts",
      body: "b",
      existingCode: "const b = 2;\nconst c = 3;",
    },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.line, 12);
  assert.equal(r.endLine, 13);
});

test("a snippet on a path with no diff entry is unanchorable, not content-matched", async () => {
  // The path is absent from every diff entry, so the snippet is never
  // matched against raw file content — GitHub would reject a comment on
  // a file outside the diff (422) and the finding would vanish. The
  // same branch runs when a degraded fetch empties the diff list.
  const r = await resolveInlineAnchor(
    { path: "src/other.ts", body: "b", existingCode: "const untouched = 9;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({ "src/other.ts": "a\n\nconst untouched = 9;\nb\n" }),
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("a degraded (empty) diff list folds every snippet comment", async () => {
  // fetchDiffForAnchoring returns null on a git failure and the workflow
  // passes an empty list; no snippet may anchor from file content alone.
  const { anchored, unanchored } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const c = 3;" }],
    {
      diffs: [],
      readFile: reader({ "src/foo.ts": "const c = 3;\n" }),
    },
  );
  assert.equal(anchored.length, 0);
  assert.equal(unanchored.length, 1);
  assert.equal(unanchored[0]!.line, 0);
});

test("an unanchorable snippet gets the sentinel line 0, never a guess", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 12, body: "b", existingCode: "const nope = 0;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.endLine, 0);
});

test("a snippet unique to another file is re-filed there", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/wrong.ts", body: "b", existingCode: "const c = 3;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.relocated, true);
  assert.equal(r.path, "src/foo.ts");
  assert.equal(r.line, 13);
});

test("an ambiguous cross-file snippet declines the re-file", async () => {
  const diffs = parseUnifiedDiff(
    [
      MOVE_DIFF,
      "diff --git a/src/dup.ts b/src/dup.ts",
      "--- a/src/dup.ts",
      "+++ b/src/dup.ts",
      "@@ -1,1 +1,1 @@",
      " const c = 3;",
    ].join("\n"),
  );
  const r = await resolveInlineAnchor(
    { path: "src/wrong.ts", body: "b", existingCode: "const c = 3;" },
    { diffs, readFile: reader({}) },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("own-file match wins over a coincidental match elsewhere", async () => {
  // The snippet exists in the filed file AND one other file. The
  // comment stays where it was filed (own-file-first refinement).
  const diffs = parseUnifiedDiff(
    [
      MOVE_DIFF,
      "diff --git a/src/dup.ts b/src/dup.ts",
      "--- a/src/dup.ts",
      "+++ b/src/dup.ts",
      "@@ -1,1 +1,1 @@",
      " const c = 3;",
    ].join("\n"),
  );
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const c = 3;" },
    { diffs, readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.relocated, false);
  assert.equal(r.path, "src/foo.ts");
  assert.equal(r.line, 13);
});

test("a rename is followed via the new path", async () => {
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "const c = 4;" },
    { diffs: parseUnifiedDiff(RENAME_DIFF), readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.path, "new/name.ts");
  assert.equal(r.line, 3);
});

test("a legacy comment with no snippet keeps its model line", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 7, body: "b" },
    { diffs: [], readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 7);
  assert.equal(r.relocated, false);
});

test("a legacy comment with no line is unanchorable", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b" },
    { diffs: [], readFile: reader({}) },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("resolveReviewAnchors splits anchored from unanchored", async () => {
  const { anchored, unanchored } = await resolveReviewAnchors(
    [
      { path: "src/foo.ts", body: "ok", existingCode: "const c = 3;" },
      { path: "src/foo.ts", body: "lost", existingCode: "const nope = 0;" },
      { path: "src/foo.ts", line: 4, body: "legacy" },
    ],
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}) },
  );
  assert.equal(anchored.length, 2);
  assert.equal(unanchored.length, 1);
  assert.equal(unanchored[0]!.body, "lost");
  assert.equal(unanchored[0]!.line, 0);
});

// --- BOOP-438 review fixes: no wrong-side anchors, no out-of-diff lines --

test("a deleted-line snippet is not anchored to the new side (right-side comments only)", async () => {
  // `const b = 2;` appears only as a deleted line in the rename diff.
  // Anchoring it to the old-file number would post with side RIGHT at a
  // post-diff line that holds different code.
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "-const b = 2;" },
    { diffs: parseUnifiedDiff(RENAME_DIFF), readFile: reader({}) },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("a snippet outside the changed set is unanchorable (no-changed-set fallback)", async () => {
  // File absent from changedFiles; the snippet matches outside the
  // hunk, so it is unanchorable (line 0, no pathInDiff marker).
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const far = 1;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({ "src/foo.ts": "a\nb\nc\nconst far = 1;\n" }),
      changedFiles: [],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("a blank line inside a hunk does not break adjacency", async () => {
  const diff = [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,4 +1,4 @@",
    " ctx()",
    " ",
    "+added()",
    " ctx2()",
  ].join("\n");
  const r = await resolveInlineAnchor(
    { path: "src/b.ts", body: "b", existingCode: "ctx()\n\nadded()" },
    { diffs: parseUnifiedDiff(diff), readFile: reader({}) },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 1);
  assert.equal(r.endLine, 3);
});

test("the file-content fallback anchors when the start line is inside a hunk", async () => {
  // A snippet longer than the hunk's context still anchors when its first
  // line is a diff line; the range is clamped to that one line so a
  // multi-line request cannot span out of the diff.
  const diff = [
    "diff --git a/src/span.ts b/src/span.ts",
    "--- a/src/span.ts",
    "+++ b/src/span.ts",
    "@@ -1,3 +1,3 @@",
    " ctxA()",
    "+added()",
    " ctxB()",
  ].join("\n");
  const r = await resolveInlineAnchor(
    {
      path: "src/span.ts",
      body: "b",
      existingCode: "added()\nctxB()\nfar1()\nfar2()",
    },
    {
      diffs: parseUnifiedDiff(diff),
      readFile: reader({ "src/span.ts": "ctxA()\nadded()\nctxB()\nfar1()\nfar2()\n" }),
    },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 2);
  assert.equal(r.endLine, 2);
});

// --- BOOP-357: in-diff demotion rule ---

test("in-diff no-match resolves to first new-side line with pathInDiff", async () => {
  // The file is in changedFiles but the snippet does not match any
  // hunk. It must not be demoted to prose-only; it resolves to the
  // file's first new-side line, stays unanchored, and carries the
  // path-in-diff marker.
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const nope = 0;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 10);
  assert.equal(r.endLine, 10);
  assert.equal(r.pathInDiff, true);
  assert.equal(r.relocated, false);
});

test("resolveReviewAnchors puts pathInDiff in anchored, not unanchored", async () => {
  // BOOP-357 split logic: a pathInDiff result stays postable.
  const { anchored, unanchored } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const nope = 0;" }],
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(anchored.length, 1);
  assert.equal(unanchored.length, 0);
  assert.equal(anchored[0]!.pathInDiff, true);
  assert.equal(anchored[0]!.anchored, false);
  assert.equal(anchored[0]!.line, 10);
});

test("composition: in-diff no-match resolves to first actual new-side line (BOOP-357 wiring pin)", async () => {
  // This pins the path from `anchorReviewInlines` (reads
  // `ctx.scope?.changedFiles`) through `resolveReviewAnchors`
  // to the `pathInDiff`-marked result — a wiring regression here
  // would not be caught by resolver-only fixtures.
  const { anchored } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "no such snippet", existingCode: "const nope = 0;" }],
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(anchored.length, 1);
  assert.equal(anchored[0]!.anchored, false);
  assert.equal(anchored[0]!.pathInDiff, true);
  assert.equal(anchored[0]!.line, 10);
});

test("out-of-diff keeps unanchorable behavior", async () => {
  // A path genuinely outside the changed set is demoted as before.
  const r = await resolveInlineAnchor(
    { path: "src/other.ts", body: "b", existingCode: "const untouched = 9;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({ "src/other.ts": "a\n\nconst untouched = 9;\nb\n" }),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.endLine, 0);
  assert.equal(r.pathInDiff, undefined);
  assert.equal(r.relocated, false);
});

// --- BOOP-357 guard matrix ---

test("guard: no diff entry with populated changedFiles falls through unanchored", async () => {
  const r = await resolveInlineAnchor(
    { path: "missing.ts", body: "b", existingCode: "const x = 1;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({}),
      changedFiles: ["missing.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.pathInDiff, undefined);
});

test("guard: rename-only file with empty hunks and changedFiles", async () => {
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "const c = 4;" },
    {
      diffs: parseUnifiedDiff(RENAME_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  // RENAME_DIFF carries hunks; snippet matches, so anchored.
  assert.equal(r.anchored, true);
  assert.equal(r.line, 3);
  assert.equal(r.pathInDiff, undefined);
});

test("guard: emptied file (zero new-side lines) with changedFiles", async () => {
  const r = await resolveInlineAnchor(
    { path: "empty.ts", body: "b", existingCode: "const nothing = 0;" },
    {
      diffs: [],
      readFile: reader({}),
      changedFiles: ["empty.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.pathInDiff, undefined);
});

test("guard: degraded diff list with populated changedFiles folds all snippet comments", async () => {
  const { anchored, unanchored } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const nope = 0;" }],
    {
      diffs: [],
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(anchored.length, 0);
  assert.equal(unanchored.length, 1);
  assert.equal(unanchored[0]!.pathInDiff, undefined);
  assert.equal(unanchored[0]!.line, 0);
});
