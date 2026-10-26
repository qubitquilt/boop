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

// A rename with zero hunks: the zero-new-side-line fall-through the
// in-diff guess must fold rather than invent a line from the header.
const RENAME_ONLY_DIFF = [
  "diff --git a/old/name.ts b/new/name.ts",
  "similarity index 100%",
  "rename from old/name.ts",
  "rename to new/name.ts",
].join("\n");

// A deletion-only first hunk: the header carries a newStart but the
// hunk has no new-side line, so it is not postable.
const DELETION_ONLY_DIFF = [
  "diff --git a/src/deleted.ts b/src/deleted.ts",
  "--- a/src/deleted.ts",
  "+++ b/src/deleted.ts",
  "@@ -10,2 +10,0 @@",
  "-const goneOne = 1;",
  "-const goneTwo = 2;",
].join("\n");

// A deletion-only first hunk followed by a hunk that adds lines. The
// file has a postable new-side line; reading only the first hunk would
// wrongly fold it.
const DELETION_THEN_ADD_DIFF = [
  "diff --git a/src/two.ts b/src/two.ts",
  "--- a/src/two.ts",
  "+++ b/src/two.ts",
  "@@ -10,2 +10,0 @@",
  "-const goneOne = 1;",
  "-const goneTwo = 2;",
  "@@ -20,2 +18,3 @@",
  " const context = 0;",
  "+const added = 1;",
  " const after = 2;",
].join("\n");

// The first hunk opens on a deleted line, then a blank context line.
// The header's newStart (10) is not the first postable line: the blank
// is dropped and the first actual new-side line is 11. A derivation
// that falls back to the header start would guess 10.
const DELETION_LEADING_DIFF = [
  "diff --git a/src/shifted.ts b/src/shifted.ts",
  "--- a/src/shifted.ts",
  "+++ b/src/shifted.ts",
  "@@ -10,4 +10,4 @@",
  "-const removed = 0;",
  " ",
  "+const added = 1;",
  " const kept = 2;",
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
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 13);
  assert.equal(r.endLine, 13);
});

test("resolveInlineAnchor ignores indentation and a copied diff marker", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "   +const c = 3;   " },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.line, 13);
});

test("a moved line resolves to its current line, not a stale number", async () => {
  // The comment still carries the old model line (the field a legacy
  // run would have used). The snippet wins: `const c = 3;` is now on
  // line 13 after the insert shifted it.
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 12, body: "b", existingCode: "const c = 3;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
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
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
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
      changedFiles: [],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("a degraded (empty) diff list folds every snippet comment", async () => {
  // fetchDiffForAnchoring returns null on a git failure and the workflow
  // passes an empty list; no snippet may anchor from file content alone.
  const { postable, folded } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const c = 3;" }],
    {
      diffs: [],
      readFile: reader({ "src/foo.ts": "const c = 3;\n" }),
      changedFiles: [],
    },
  );
  assert.equal(postable.length, 0);
  assert.equal(folded.length, 1);
  assert.equal(folded[0]!.line, 0);
});

test("an unanchorable snippet gets the sentinel line 0, never a guess", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 12, body: "b", existingCode: "const nope = 0;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.endLine, 0);
});

test("a snippet unique to another file is re-filed there", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/wrong.ts", body: "b", existingCode: "const c = 3;" },
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.relocated, true);
  assert.equal(r.path, "src/foo.ts");
  assert.equal(r.line, 13);
});

test("a unique re-file wins over an in-scope guess on the filed path", async () => {
  // The filed path is in changedFiles, so the guess branch is live. A
  // snippet that exists only in another file must relocate rather than
  // guess on the original path — the ordered contract the previous
  // empty-changedFiles fixtures could not see.
  const diffs = parseUnifiedDiff(
    [
      MOVE_DIFF,
      "diff --git a/src/only.ts b/src/only.ts",
      "--- a/src/only.ts",
      "+++ b/src/only.ts",
      "@@ -1,1 +1,1 @@",
      "+const onlyThere = 9;",
    ].join("\n"),
  );
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const onlyThere = 9;" },
    { diffs, readFile: reader({}), changedFiles: ["src/foo.ts"] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.relocated, true);
  assert.equal(r.path, "src/only.ts");
  assert.equal(r.line, 1);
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
    { diffs, readFile: reader({}), changedFiles: [] },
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
    { diffs, readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.relocated, false);
  assert.equal(r.path, "src/foo.ts");
  assert.equal(r.line, 13);
});

test("a rename is followed via the new path", async () => {
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "const c = 4;" },
    { diffs: parseUnifiedDiff(RENAME_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.path, "new/name.ts");
  assert.equal(r.line, 3);
});

test("a legacy comment with no snippet keeps its model line", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", line: 7, body: "b" },
    { diffs: [], readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 7);
  assert.equal(r.relocated, false);
});

test("a legacy comment with no line is unanchorable", async () => {
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b" },
    { diffs: [], readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("resolveReviewAnchors splits postable from folded", async () => {
  const { postable, folded } = await resolveReviewAnchors(
    [
      { path: "src/foo.ts", body: "ok", existingCode: "const c = 3;" },
      { path: "src/foo.ts", body: "lost", existingCode: "const nope = 0;" },
      { path: "src/foo.ts", line: 4, body: "legacy" },
    ],
    { diffs: parseUnifiedDiff(MOVE_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(postable.length, 2);
  assert.equal(folded.length, 1);
  assert.equal(folded[0]!.body, "lost");
  assert.equal(folded[0]!.line, 0);
});

// --- BOOP-438 review fixes: no wrong-side anchors, no out-of-diff lines --

test("a deleted-line snippet is not anchored to the new side (right-side comments only)", async () => {
  // `const b = 2;` appears only as a deleted line in the rename diff.
  // Anchoring it to the old-file number would post with side RIGHT at a
  // post-diff line that holds different code.
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "-const b = 2;" },
    { diffs: parseUnifiedDiff(RENAME_DIFF), readFile: reader({}), changedFiles: [] },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
});

test("a snippet outside the changed set is unanchorable (no-changed-set fallback)", async () => {
  // File absent from changedFiles; the snippet matches outside the
  // hunk, so it is unanchorable (line 0, no guess).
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

test("an in-scope snippet outside every hunk resolves to the guessed hunk line", async () => {
  // The file is in scope, so the unmatched snippet must not fold. The
  // snippet itself matches an unchanged line at 4 outside every hunk;
  // the pin is the guessed hunk line 10, never the content-match line.
  const r = await resolveInlineAnchor(
    { path: "src/foo.ts", body: "b", existingCode: "const far = 1;" },
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({ "src/foo.ts": "a\nb\nc\nconst far = 1;\n" }),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 10);
  assert.equal(r.lineGuessed, true);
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
    { diffs: parseUnifiedDiff(diff), readFile: reader({}), changedFiles: [] },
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
      changedFiles: [],
    },
  );
  assert.equal(r.anchored, true);
  assert.equal(r.line, 2);
  assert.equal(r.endLine, 2);
});

// --- BOOP-357: in-diff demotion rule ---

test("in-diff no-match resolves to the first new-side line and is marked guessed", async () => {
  // The file is in changedFiles but the snippet does not match any
  // hunk. It must not be demoted to prose-only; it resolves to the
  // file's first new-side line, stays unanchored, and says the line
  // was guessed.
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
  assert.equal(r.lineGuessed, true);
  assert.equal(r.relocated, false);
});

test("resolveReviewAnchors puts a guessed line in postable, not folded", async () => {
  // BOOP-357 split logic: a guessed in-diff result stays postable even
  // though `anchored` is false.
  const { postable, folded } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const nope = 0;" }],
    {
      diffs: parseUnifiedDiff(MOVE_DIFF),
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(postable.length, 1);
  assert.equal(folded.length, 0);
  assert.equal(postable[0]!.lineGuessed, true);
  assert.equal(postable[0]!.anchored, false);
  assert.equal(postable[0]!.line, 10);
});

test("composition: a guessed line derives from the first actual new-side line", async () => {
  // The first hunk starts on a deleted line followed by a blank context
  // line. `newStart` is 10, but the first postable line is 11. A
  // derivation that fell back to the header start would guess 10.
  const r = await resolveInlineAnchor(
    { path: "src/shifted.ts", body: "b", existingCode: "const nope = 0;" },
    {
      diffs: parseUnifiedDiff(DELETION_LEADING_DIFF),
      readFile: reader({}),
      changedFiles: ["src/shifted.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 11);
  assert.equal(r.endLine, 11);
  assert.equal(r.lineGuessed, true);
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
  assert.equal(r.lineGuessed, false);
  assert.equal(r.relocated, false);
});

test("a comment filed on the old path of a renamed file guesses on the new path", async () => {
  // findDiff follows both sides of a rename, and the scope's file set
  // is rename-aware. Membership and the returned path must agree with
  // that convention, or the comment folds despite its hunks.
  const r = await resolveInlineAnchor(
    { path: "old/name.ts", body: "b", existingCode: "const nope = 0;" },
    {
      diffs: parseUnifiedDiff(RENAME_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 1);
  assert.equal(r.lineGuessed, true);
  assert.equal(r.path, "new/name.ts");
});

// --- BOOP-357 guard matrix ---

test("guard: no diff entry with populated changedFiles falls through folded", async () => {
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
  assert.equal(r.lineGuessed, false);
});

test("guard: a zero-hunk rename-only entry with changedFiles folds", async () => {
  // A rename with no hunks has no new-side line to guess, so it folds
  // instead of deriving one from the header.
  const r = await resolveInlineAnchor(
    { path: "new/name.ts", body: "b", existingCode: "const c = 4;" },
    {
      diffs: parseUnifiedDiff(RENAME_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.lineGuessed, false);
});

test("guard: a deletion-only first hunk with changedFiles folds", async () => {
  // The hunk header names a newStart but the hunk carries no new-side
  // line. Guessing the header start would produce an unpostable line.
  const r = await resolveInlineAnchor(
    { path: "src/deleted.ts", body: "b", existingCode: "const nothing = 0;" },
    {
      diffs: parseUnifiedDiff(DELETION_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["src/deleted.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 0);
  assert.equal(r.lineGuessed, false);
});

test("guard: a later hunk supplies the guess when the first hunk is deletion-only", async () => {
  // Reading only the first hunk would fold this file even though its
  // second hunk carries a postable new-side line.
  const r = await resolveInlineAnchor(
    { path: "src/two.ts", body: "b", existingCode: "const nothing = 0;" },
    {
      diffs: parseUnifiedDiff(DELETION_THEN_ADD_DIFF),
      readFile: reader({}),
      changedFiles: ["src/two.ts"],
    },
  );
  assert.equal(r.anchored, false);
  assert.equal(r.line, 18);
  assert.equal(r.endLine, 18);
  assert.equal(r.lineGuessed, true);
  assert.equal(r.pathInDiff, true);
});

test("guard: degraded diff list with populated changedFiles folds all snippet comments", async () => {
  const { postable, folded } = await resolveReviewAnchors(
    [{ path: "src/foo.ts", body: "b", existingCode: "const nope = 0;" }],
    {
      diffs: [],
      readFile: reader({}),
      changedFiles: ["src/foo.ts"],
    },
  );
  assert.equal(postable.length, 0);
  assert.equal(folded.length, 1);
  assert.equal(folded[0]!.lineGuessed, false);
  assert.equal(folded[0]!.line, 0);
  // BOOP-356: the fold still reports the resolved membership — the
  // path IS in the changed set; the fold happened because there was
  // no diff to match against.
  assert.equal(folded[0]!.pathInDiff, true);
});

// --- BOOP-356: the path-in-diff marker on the resolved rows --------------

test("folded rows carry the resolved path-in-diff marker (BOOP-356)", async () => {
  // The marker is the narrate stage's input for State's unanchored
  // rows: false says the path is not in the PR's changed-file set
  // (a likely hallucinated path); true says it is (a real file that
  // lost its anchor — here a deletion-only file with no postable
  // line).
  const outOfDiff = await resolveInlineAnchor(
    { path: "src/elsewhere.ts", body: "b", existingCode: "const nope = 0;" },
    {
      diffs: parseUnifiedDiff(DELETION_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["src/deleted.ts"],
    },
  );
  assert.equal(outOfDiff.line, 0);
  assert.equal(outOfDiff.pathInDiff, false);

  const inDiffFold = await resolveInlineAnchor(
    { path: "src/deleted.ts", body: "b", existingCode: "const nope = 0;" },
    {
      diffs: parseUnifiedDiff(DELETION_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["src/deleted.ts"],
    },
  );
  assert.equal(inDiffFold.line, 0);
  assert.equal(inDiffFold.lineGuessed, false);
  assert.equal(inDiffFold.pathInDiff, true);
});

test("the path-in-diff marker is rename-aware (BOOP-356)", async () => {
  // A comment filed on the OLD path of a renamed file: membership
  // follows the diff entry's new-side path (the same rule the guess
  // branch uses), so the marker is true even though the filed path is
  // not in the scope's set.
  const r = await resolveInlineAnchor(
    { path: "old/name.ts", body: "b", existingCode: "const c = 4;" },
    {
      diffs: parseUnifiedDiff(RENAME_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  assert.equal(r.line, 0);
  assert.equal(r.pathInDiff, true);
  // The folded row carries the diff's own name for the file, aligned
  // with the marker (PR #719 F1): a consumer joining the row's path
  // against the changed set reads agreement, not a rename trap.
  assert.equal(r.path, "new/name.ts");
});

test("a legacy snippet-less fold keeps its parsed path beside a rename-followed marker (PR #719 F1)", async () => {
  // The legacy branch (no existingCode) is "as parsed": the returned
  // path stays the model's filed path even when a rename would re-file
  // it — the documented exception to the fold rows' path/marker
  // agreement. The marker still resolves rename-followed: the
  // finding's location IS in the diff. runner.md names this
  // disagreement; this fixture pins it.
  const r = await resolveInlineAnchor(
    { path: "old/name.ts", body: "b" },
    {
      diffs: parseUnifiedDiff(RENAME_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  assert.equal(r.line, 0);
  assert.equal(r.path, "old/name.ts");
  assert.equal(r.pathInDiff, true);
});

test("an all-marker snippet folds through the empty-targets return (PR #719 O1)", async () => {
  // `existingCode: "+"` normalizes to nothing: splitAndNormalizeAnchor
  // strips the marker and drops the blank, targets is empty, and the
  // resolver takes the empty-snippet early return — the sibling of the
  // rename-fold return the round-1 fix aligned. The row carries the
  // diff's new-side path with the rename-followed marker.
  const r = await resolveInlineAnchor(
    { path: "old/name.ts", body: "b", existingCode: "+" },
    {
      diffs: parseUnifiedDiff(RENAME_ONLY_DIFF),
      readFile: reader({}),
      changedFiles: ["new/name.ts"],
    },
  );
  assert.equal(r.line, 0);
  assert.equal(r.anchored, false);
  assert.equal(r.lineGuessed, false);
  assert.equal(r.path, "new/name.ts");
  assert.equal(r.pathInDiff, true);
});

test("a legacy comment (no snippet) carries the marker too (BOOP-356)", async () => {
  // A comment without a snippet keeps its model line; a line-0 legacy
  // row folds, and its marker is the membership of its own path.
  const base = {
    diffs: [],
    readFile: reader({}),
  };
  const out = await resolveInlineAnchor(
    { path: "src/claimed.ts", body: "b" },
    { ...base, changedFiles: ["src/other.ts"] },
  );
  assert.equal(out.line, 0);
  assert.equal(out.pathInDiff, false);

  const inDiff = await resolveInlineAnchor(
    { path: "src/claimed.ts", body: "b" },
    { ...base, changedFiles: ["src/claimed.ts"] },
  );
  assert.equal(inDiff.line, 0);
  assert.equal(inDiff.pathInDiff, true);
});
