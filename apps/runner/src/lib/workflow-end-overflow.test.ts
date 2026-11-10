import { test, after as t_after } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
} from "./workflow.ts";
import { configureDispatchCeiling } from "./experts/registry.ts";
import { renderChunkCoverage } from "./chunking.ts";
import { pickModel } from "./agents_config.ts";
import { makeArtifactRecorder } from "../../scripts/artifact-octokit.ts";
import { writeArtifact } from "../../scripts/artifact-writer.ts";
import type { Finding } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, runStructuralContext, LEARNINGS_DOC, runLearnings, retriggerStage, runFraming, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, runNarrateStage, chunkSelection, ROUTING_BANDS, overflowFixtureState, LONG_TLDR, type AnchorFinding } from "./workflow_test_helpers.ts";


// --- obligations sub-stage (BOOP-319) ------------------------------------

test("the obligations sub-stage appends its findings to the gathered ones (BOOP-319)", async () => {
  const deps = recordingDeps({
    // The verifier needs the tools: without read_file it cannot open
    // a file, so no verdict can be trusted and the pass spends
    // nothing.
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    callOpenRouter: async (
      _prompt: string,
      opts: {
        stage?: string;
        readCoverage?: { readFiles: Set<string>; openedFiles: Set<string> };
      },
    ) => {
      if (opts.stage === "obligations:scan") {
        return {
          text: JSON.stringify({
            obligations: [
              { where: "src/a.ts", reliesOn: "src/b.ts", property: "the key stays in sync" },
            ],
          }),
          model: "m",
        };
      }
      // The read tool's effect: both ends were OPENED. The trust rule
      // asks that question, and a diff does not answer it.
      opts.readCoverage?.openedFiles.add("src/a.ts");
      opts.readCoverage?.openedFiles.add("src/b.ts");
      return {
        text: JSON.stringify({
          verdict: "violated",
          reason: "the key drifts",
          line: 12,
        }),
        model: "m",
      };
    },
  });
  const ctx: any = { ...fakeCtx, featureFlags: { obligations: true } };
  const state: any = {
    passed: [],
    sub: {},
    findings: [
      { id: "F1", expert: "readability", severity: "follow-up", title: "t", body: "b" },
    ],
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "obligations")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.findings.length, 2);
  assert.equal(state.findings[1].expert, "obligations");
  assert.equal(state.findings[1].path, "src/a.ts");
  // The anchor: the kill filter, which runs next, drops a finding
  // with no path:line.
  assert.equal(state.findings[1].line, 12);
});

test("the obligations sub-stage is inert when the flag is off (BOOP-319)", async () => {
  const deps = recordingDeps({
    callOpenRouter: async () => {
      throw new Error("the model must not be called with the flag off");
    },
  });
  const ctx: any = { ...fakeCtx, featureFlags: {} };
  const state: any = { passed: [], sub: {}, findings: [] };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "obligations")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.deepEqual(state.findings, []);
  // The skip is visible: an operator reads one line and knows the
  // pass did not run.
  assert.ok(
    deps.calls.log.some((c: { stage: string; msg: string }) =>
      c.stage === "obligations" && /flag off/.test(c.msg)),
  );
});

// --- walkthrough projection (BOOP-327 / fix/review-quality) --------------

test("walkthroughSubStage puts the changed-file set on ctx, deleted files included", async () => {
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    selection: {
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "included" },
        { path: "src/removed.ts", willReview: false, reason: "deleted" },
      ],
    },
  };
  const seen: any[] = [];
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "walkthrough")!;
  await stage.run(ctx, deps as never, { generateWalkthrough: async (c: any) => { seen.push(c); return { walkthrough: "w", telemetry: null }; } } as never, state);
  // The deleted file is IN the set: the walkthrough of a
  // removal-shaped PR cites the files it removes.
  assert.deepEqual(ctx.changedPaths, ["src/app.ts", "src/removed.ts"]);
  // The generator received it through ctx, not a third argument:
  // an override that forwards just (ctx, deps) cannot drop it.
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].changedPaths, ["src/app.ts", "src/removed.ts"]);
});

test("walkthroughSubStage falls back to the scope's files when selection degraded", async () => {
  // Selection is fail-soft: a collector error leaves it unset, and
  // those are the runs the bare-name fix exists for. The fallback is
  // the run's scope, resolved once through the same resolver every
  // other consumer uses — not a range derived here.
  const calls: string[][] = [];
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === "git" && args.includes("--name-only")) {
        return { stdout: "src/fallback.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const ctx: any = { ...fakeCtx };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "walkthrough")!;
  await stage.run(ctx, deps as never, { generateWalkthrough: async () => ({ walkthrough: "w", telemetry: null }) } as never, state);
  assert.deepEqual(ctx.changedPaths, ["src/fallback.ts"]);
  assert.ok(ctx.scope, "the fallback must resolve the run's scope");
  // One diff name-only read, by the scope: a stage that derived its
  // own range would try a second one.
  const listReads = calls.filter(
    (c) => c.includes("diff") && c.includes("--name-only"),
  );
  assert.equal(listReads.length, 1, "the file list is read once, by the scope");
});

test("walkthroughSubStage logs an empty changed-file set", async () => {
  // No selection and no execFile: the set lands on [], which is
  // the input that turns bare-name resolution off. A degraded run
  // must not read the same as a PR that changed nothing.
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "walkthrough")!;
  await stage.run(ctx, deps as never, { generateWalkthrough: async () => ({ walkthrough: "w", telemetry: null }) } as never, state);
  assert.deepEqual(ctx.changedPaths, []);
  assert.ok(
    deps.calls.log.some(
      (l) => l.stage === "walkthrough" && /changed-file set empty/.test(l.msg),
    ),
    "an empty set must be logged, not silently returned",
  );
});

test("the replay shape: 13 posted findings → 8 table rows + 5 overflow rows (BOOP-82)", async () => {
  // The 2026-09-17 retro measured product#23929 (10ffe7f4): 13 posted
  // findings, the comment's table carried 8, and 5 of 13 (38%) were
  // invisible on GitHub. This seeds exactly that shape: the narrator
  // tables and inlines the first 8 (B1, B2, F1..F6) and folds the last
  // 5 (f7, f8, o1..o3). Each overflow row must carry id + severity +
  // anchor, the section must sit between Inline comments and
  // Non-Issues, and nothing may remain folded.
  const mk = (
    id: string,
    severity: "blocking" | "follow-up" | "optional",
    n: number,
  ): AnchorFinding => ({
    id,
    expert: "stub-expert",
    severity,
    title: `${id} finding`,
    body: `The ${id} finding carries a body long enough for the gate.`,
    path: `src/f${n}.go`,
    line: n,
  });
  const findings: AnchorFinding[] = [
    mk("b1", "blocking", 1),
    mk("b2", "blocking", 2),
    mk("f1", "follow-up", 3),
    mk("f2", "follow-up", 4),
    mk("f3", "follow-up", 5),
    mk("f4", "follow-up", 6),
    mk("f5", "follow-up", 7),
    mk("f6", "follow-up", 8),
    mk("f7", "follow-up", 9),
    mk("f8", "follow-up", 10),
    mk("o1", "optional", 11),
    mk("o2", "optional", 12),
    mk("o3", "optional", 13),
  ];
  const inlined = ["b1", "b2", "f1", "f2", "f3", "f4", "f5", "f6"];
  const inlinedLine: Record<string, number> = {
    b1: 1, b2: 2, f1: 3, f2: 4, f3: 5, f4: 6, f5: 7, f6: 8,
  };
  const narratorTag = (id: string): string => {
    const line = inlinedLine[id] ?? 0;
    if (!id.startsWith("b")) return `F${Number(id.slice(1))}`;
    return line === 1 ? "B1" : "B2";
  };
  const rows = inlined.map((id) => {
    const tag = narratorTag(id);
    const tier = id.startsWith("b") ? "🔴 Blocking" : "🟡 Follow-up";
    return `| ${tag} | ${tier} | \`src/f${inlinedLine[id]}.go:${inlinedLine[id]}\` | ${id} finding |`;
  });
  const inlines = inlined.map(
    (id) =>
      `{"id":"${narratorTag(id)}","path":"src/f${inlinedLine[id]}.go","line":${inlinedLine[id]},"body":"${id} detail"}`,
  );
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    rows.join("\n") + "\n\n" +
    "## Inline comments\n\n" +
    "B1 and F1 are the load-bearing ones.\n\n" +
    "## Non-Issues\n\nNone.\n" +
    "=== INLINE COMMENTS ===\n" +
    inlines.join("\n") +
    "\n=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);

  const summary = String((state.review as { summary?: string })?.summary ?? "");
  const inlineAt = summary.indexOf("## Inline comments");
  const overflowAt = summary.indexOf("## Also flagged (not inlined)");
  const nonIssuesAt = summary.indexOf("## Non-Issues");
  assert.ok(inlineAt > -1 && overflowAt > -1 && inlineAt < overflowAt && overflowAt < nonIssuesAt,
    "the overflow section slots between Inline comments and Non-Issues");
  const overflowRows = (state.overflowRows as Array<{ id: string; severity: string; path: string; line: number; title: string }>) || [];
  assert.deepEqual(overflowRows.map((r) => r.id), ["f7", "f8", "o1", "o2", "o3"], "the 5 invisible findings render");
  assert.deepEqual(overflowRows.map((r) => r.severity), ["follow-up", "follow-up", "optional", "optional", "optional"]);
  assert.deepEqual(overflowRows.map((r) => `${r.path}:${r.line}`), ["src/f9.go:9", "src/f10.go:10", "src/f11.go:11", "src/f12.go:12", "src/f13.go:13"], "each row carries its anchor");
  assert.deepEqual(state.dedupeRecord, [], "nothing stays hidden when everything renders");
  // The rendered rows are in the posted summary, each with its anchor.
  assert.match(summary, /\| f7 \| Follow-up \| `src\/f9\.go:9` \| f7 finding \|/);
  assert.match(summary, /\| o3 \| Optional \| `src\/f13\.go:13` \| o3 finding \|/);
});

test("a narrator-folded finding renders its overflow row; the fold still records (BOOP-82)", async () => {
  // Acceptance: a seeded run where the narrator folds a finding into
  // prose — the fold still happens at the reconciler (canonicalFolded),
  // the finding's row appears in the overflow section, and the
  // partition's folded term stays empty because the finding is now
  // visible.
  const findings: AnchorFinding[] = [
    {
      id: "coupling-1s-deadline",
      expert: "stub-expert",
      severity: "follow-up",
      title: "1s deadline is an implicit cross-layer contract",
      body: "The coupling finding carries a body long enough for the gate.",
      path: "src/a.go",
      line: 1,
    },
    {
      id: "api-1s-deadline",
      expert: "stub-expert",
      severity: "follow-up",
      title: "The fake's 1s abort deadline is a hardcoded contract",
      body: "The api finding carries a body long enough for the gate.",
      path: "src/b.go",
      line: 2,
    },
  ];
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| F1 | 🟡 Follow-up | `src/a.go:1` | both deadlines are the same contract |\n\n" +
    "## Non-Issues\n\nNone.\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"F1","path":"src/a.go","line":1,"body":"per-surface detail"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);
  const overflowRows = (state.overflowRows as Array<{ id: string; title: string }>) || [];
  assert.deepEqual(overflowRows.map((r) => r.id), ["api-1s-deadline"], "the folded finding renders in overflow");
  assert.equal(overflowRows[0]?.title, "The fake's 1s abort deadline is a hardcoded contract");
  const summary = String((state.review as { summary?: string })?.summary ?? "");
  assert.match(summary, /\| api-1s-deadline \| Follow-up \| `src\/b\.go:2` \|/);
  assert.deepEqual(state.dedupeRecord, [], "a rendered finding is not folded");
});

test("a fold-section finding does not double-render: fold wins, overflow skips, folded counts it (BOOP-82)", async () => {
  // B-1 anchors and posts; F-1's snippet cannot anchor, its row is
  // dropped, and its body renders in the "Findings without a resolved
  // anchor" section. The overflow section must not repeat it, and the
  // partition's folded term must carry it so the invariant holds:
  // posted(2) − unanchored(0) == rows(1) + overflow(0) + folded(1).
  const findings: AnchorFinding[] = [
    {
      id: "B-1",
      expert: "stub-expert",
      severity: "blocking",
      title: "rename",
      body: "The rename hides a mutation the caller cannot see.",
      path: "src/foo.ts",
      line: 13,
    },
    {
      id: "F-1",
      expert: "stub-expert",
      severity: "follow-up",
      title: "lost",
      body: "The lost finding cannot be anchored to the diff.",
      path: "src/bar.ts",
      line: 5,
    },
  ];
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| B1 | 🔴 Blocking | `src/foo.ts:13` | rename |\n" +
    "| F1 | 🟡 Follow-up | `src/bar.ts:5` | lost |\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"B1","path":"src/foo.ts","existing_code":"const c = 3;","body":"rename this"}\n' +
    '{"id":"F1","path":"src/bar.ts","existing_code":"const not_here = 0;","body":"cannot anchor"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);
  const summary = String((state.review as { summary?: string })?.summary ?? "");
  assert.deepEqual(state.overflowRows, [], "the fold already renders the finding");
  assert.doesNotMatch(summary, /## Also flagged/, "no overflow section for fold-rendered findings");
  assert.deepEqual((state.dedupeRecord as Array<Record<string, unknown>>) || [], [
    { id: "F-1", path: "src/bar.ts", line: 5, foldedInto: null, method: "anchorless-fold" },
  ], "the fold-section finding counts in the folded term");
  assert.match(summary, /Findings without a resolved anchor/);
});

test("a finding whose inline posts renders once, not in overflow (BOOP-82)", async () => {
  // The narrator tables F1 only, but inlines F1 AND F2. F-2 is visible
  // on the diff — visible = inlined ∨ tabled — so it must not render in
  // overflow. The partition keeps it in folded (no row, not
  // overflow-listed): posted(2) == rows(1) + overflow(0) + folded(1).
  const findings: AnchorFinding[] = [
    {
      id: "F-1",
      expert: "stub-expert",
      severity: "follow-up",
      title: "first",
      body: "The first finding carries a body long enough for the gate.",
      path: "src/a.go",
      line: 1,
    },
    {
      id: "F-2",
      expert: "stub-expert",
      severity: "follow-up",
      title: "second",
      body: "The second finding carries a body long enough for the gate.",
      path: "src/b.go",
      line: 2,
    },
  ];
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| F1 | 🟡 Follow-up | `src/a.go:1` | first |\n\n" +
    "## Non-Issues\n\nNone.\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"F1","path":"src/a.go","line":1,"body":"first detail"}\n' +
    '{"id":"F2","path":"src/b.go","line":2,"body":"second detail"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);
  const summary = String((state.review as { summary?: string })?.summary ?? "");
  assert.deepEqual(state.overflowRows, [], "an inlined finding is visible without a row");
  assert.doesNotMatch(summary, /## Also flagged/);
  assert.deepEqual((state.dedupeRecord as Array<Record<string, unknown>>) || [], [
    { id: "F-2", path: "src/b.go", line: 2, foldedInto: null, method: "narrator-fold" },
  ]);
});

test("beyond the 12-row cap the section points at the bundle and the rest count as folded (BOOP-82)", async () => {
  // 15 posted findings; the narrator tables and inlines only F1. That
  // leaves 14 overflow candidates: 12 rows render, 2 stay invisible,
  // and the section ends with the bundle pointer.
  const findings: AnchorFinding[] = Array.from({ length: 15 }, (_, i) => ({
    id: `xf-${i + 1}`,
    expert: "stub-expert",
    severity: "follow-up" as const,
    title: `finding ${i + 1}`,
    body: `Finding ${i + 1} carries a body long enough for the gate.`,
    path: `src/x${i + 1}.go`,
    line: i + 1,
  }));
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| F1 | 🟡 Follow-up | `src/x1.go:1` | finding 1 |\n\n" +
    "## Non-Issues\n\nNone.\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"F1","path":"src/x1.go","line":1,"body":"first detail"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);
  const summary = String((state.review as { summary?: string })?.summary ?? "");
  assert.equal(((state.overflowRows as unknown[]) || []).length, 12, "the cap binds");
  assert.equal(((state.dedupeRecord as unknown[]) || []).length, 2, "the remainder is folded");
  assert.match(summary, /…and 2 more in the artifact bundle's findings ledger \(findings\.json\)\./);
});

test("zero invisible findings render no Also-flagged section (BOOP-82)", async () => {
  // One finding, rowed and inlined: no folds anywhere, no section, and
  // never an empty heading.
  const findings: AnchorFinding[] = [
    {
      id: "B-1",
      expert: "stub-expert",
      severity: "blocking",
      title: "rename",
      body: "The rename hides a mutation the caller cannot see.",
      path: "src/foo.ts",
      line: 13,
    },
  ];
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    LONG_TLDR + "\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| B1 | 🔴 Blocking | `src/foo.ts:13` | rename |\n\n" +
    "## Non-Issues\n\nNone.\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"B1","path":"src/foo.ts","existing_code":"const c = 3;","body":"rename this"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const state = await overflowFixtureState(ANCHOR_DIFF, block, findings);
  const summary = String((state.review as { summary?: string })?.summary ?? "");
  assert.doesNotMatch(summary, /## Also flagged/, "never an empty heading");
  assert.deepEqual(state.overflowRows, []);
  assert.deepEqual(state.dedupeRecord, []);
});

test("a routed-to-Adjacent finding never leaks into the overflow section (BOOP-82)", async () => {
  // The route (BOOP-361) promotes the out-of-scope comment to an
  // Adjacent bullet and drops its finding from the fold record. The
  // same exclusion must keep it out of the overflow candidates: a leak
  // would migrate the finding from the folded term to the overflow
  // term, the invariant would still balance, and the author would read
  // the same finding twice (PR #744 review, F4).
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess row |"],
    [
      '{"id":"B1","path":"src/foo.ts","existing_code":"const c = 3;","body":"in-scope detail"}',
      '{"id":"F1","path":"src/bar.ts","existing_code":"const alsoAbsent = 0;","body":"the caller side also needs the guard"}',
    ],
  );
  const state = await runNarrateStage(
    block,
    [
      {
        id: "B-1",
        expert: "stub-expert",
        severity: "blocking",
        title: "guess row",
        body: "The in-scope snippet anchors on the reviewed line.",
        path: "src/foo.ts",
        line: 10,
      },
      {
        id: "F-1",
        expert: "stub-expert",
        severity: "follow-up",
        title: "fold me",
        body: "The out-of-scope snippet cannot be anchored.",
        path: "src/bar.ts",
        line: 1,
      },
    ],
    {
      ...fakeCtx,
      scope: {
        range: `main...${fakeCtx.prHeadSha}`,
        changedFiles: ["src/foo.ts"],
        crossChecked: false,
      },
    },
    {
      execFile: async (cmd: string, args: string[]) =>
        cmd === "git" && args[0] === "diff" ? { stdout: ANCHOR_DIFF } : { stdout: "" },
    },
  );
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /## Adjacent observations/, "the route renders the finding");
  assert.doesNotMatch(review.summary, /## Also flagged/, "the routed finding never renders in overflow");
  assert.deepEqual(state.overflowRows, []);
  assert.deepEqual(
    state.dedupeRecord,
    [],
    "rendered-adjacent: in no invariant term, the pre-existing adjacent hole",
  );
});
