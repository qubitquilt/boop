import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CHECKPOINT_PROMPT_VERSION,
  buildCheckpointMarker,
  checkpointEnabled,
  configFingerprint,
  evaluateCheckpoint,
  type CheckpointMarker,
} from "./checkpoint.ts";
import { attachFindingSnippets, attachFindingCommentIds, checkpointSubStage } from "./workflow.ts";
import type { Ctx, Deps, Finding, Overrides, State } from "../types.ts";

const PREV = "1111111111111111111111111111111111111111";
const HEAD = "2222222222222222222222222222222222222222";
const BASE = "3333333333333333333333333333333333333333";

function ctx(over: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "acme",
    prRepo: "boop",
    prNumber: 7,
    prHeadSha: HEAD,
    prBaseRef: "main",
    previousHeadSha: PREV,
    reviewNumber: 2,
    repoDir: "/work/repo",
    openrouterModel: "model-a",
    skipSkill: false,
    ...over,
  } as unknown as Ctx;
}

function deps(over: {
  markerBody?: string | null;
  ancestor?: boolean;
  ancestorExitCode?: number;
  ancestorProof?: string;
  base?: string;
  env?: Record<string, string>;
  onExec?: (args: string[]) => void;
} = {}): Deps {
  return {
    log: () => {},
    errlog: () => {},
    env: over.env ?? {},
    execFile: async (_cmd: string, args: string[]) => {
      over.onExec?.(args);
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (over.ancestor === false) throw new Error("exit 1");
        if (over.ancestorExitCode !== undefined) {
          return { stdout: "", exitCode: over.ancestorExitCode };
        }
        // No exitCode: the promisified wrapper's success shape.
        return { stdout: "" };
      }
      if (args[0] === "merge-base") {
        if (args[1] === "main") return { stdout: `${over.base ?? BASE}\n` };
        return { stdout: `${over.ancestorProof ?? PREV}\n` };
      }
      // BOOP-302: the range-diff helper's object plumbing.
      if (args[0] === "rev-parse") return { stdout: "tree123\n" };
      if (args.includes("commit-tree")) return { stdout: "squash123\n" };
      if (args.includes("range-diff")) {
        return {
          stdout:
            "1:  aaaaaaa ! 1:  bbbbbbb boop-range-diff\n" +
            "    @@ f.txt\n" +
            "    @@\n" +
            "     one\n" +
            "    -+four\n",
        };
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    },
    getOctokit: () =>
      over.markerBody === null
        ? null
        : ({
            rest: {
              issues: {
                listComments: async () => ({
                  data: [
                    { id: 1, body: "older summary\n<!-- boop-head-sha: aaaa -->" },
                    { id: 2, body: over.markerBody ?? "" },
                  ],
                }),
              },
            },
          } as never),
  } as unknown as Deps;
}

async function validMarker(c: Ctx): Promise<string> {
  // A prior summary's marker names the PRIOR head (the commit that
  // review ran on), which is ctx.previousHeadSha for the current run.
  const prior = { ...c, prHeadSha: c.previousHeadSha ?? c.prHeadSha };
  const marker = await buildCheckpointMarker(prior, deps());
  assert.ok(marker, "fixture marker must build");
  return marker;
}

test("configFingerprint changes when the model changes and is stable otherwise", () => {
  const a = configFingerprint(ctx());
  assert.equal(configFingerprint(ctx()), a);
  assert.notEqual(configFingerprint(ctx({ openrouterModel: "model-b" })), a);
  assert.notEqual(configFingerprint(ctx({ skipSkill: true })), a);
});

test("buildCheckpointMarker writes the prompt version, base commit and config", async () => {
  const raw = await validMarker(ctx());
  const json = JSON.parse(
    raw.replace("<!-- boop-checkpoint: ", "").replace(" -->", ""),
  ) as CheckpointMarker;
  assert.equal(json.v, CHECKPOINT_PROMPT_VERSION);
  assert.equal(json.head_sha, PREV);
  assert.equal(json.base_ref, "main");
  assert.equal(json.base_sha, BASE);
  assert.equal(json.config, configFingerprint(ctx()));
});

test("a first review and a same-head rerun both review full", async () => {
  const first = await evaluateCheckpoint(ctx({ reviewNumber: 1 }), deps());
  assert.equal(first.narrow, false);
  const same = await evaluateCheckpoint(ctx({ previousHeadSha: HEAD }), deps());
  assert.equal(same.narrow, false);
  assert.match(same.reason, /same head/);
});

test("a non-ancestor previous head reviews full", async () => {
  const decision = await evaluateCheckpoint(
    ctx(),
    deps({ markerBody: await validMarker(ctx()), ancestor: false }),
  );
  assert.equal(decision.narrow, false);
  assert.match(decision.reason, /ancestor/);
});

test("an explicit exit code settles ancestry without the proof call", async () => {
  const body = await validMarker(ctx());
  const seen: string[][] = [];
  const zero = await evaluateCheckpoint(
    ctx(),
    deps({ markerBody: body, ancestorExitCode: 0, onExec: (a) => seen.push(a) }),
  );
  assert.equal(zero.narrow, true, zero.reason);
  assert.equal(
    seen.some((a) => a[0] === "merge-base" && a[1] === PREV),
    false,
    "the proof call must be skipped when an exit code is present",
  );
  const one = await evaluateCheckpoint(ctx(), deps({ markerBody: body, ancestorExitCode: 1 }));
  assert.equal(one.narrow, false);
  assert.match(one.reason, /ancestor/);
});

test("a result with no exit code is proved by the merge-base, not assumed", async () => {
  const body = await validMarker(ctx());
  const proved = await evaluateCheckpoint(
    ctx(),
    deps({ markerBody: body, ancestorProof: PREV }),
  );
  assert.equal(proved.narrow, true, proved.reason);
  const different = await evaluateCheckpoint(
    ctx(),
    deps({ markerBody: body, ancestorProof: "9999999999999999999999999999999999999999" }),
  );
  assert.equal(different.narrow, false);
  assert.match(different.reason, /ancestor/);
});

test("a missing marker or a missing octokit reviews full", async () => {
  // Two distinct failure modes: an octokit that answers with a summary
  // that has no checkpoint marker, and no octokit at all.
  const noMarker = await evaluateCheckpoint(ctx(), deps({ markerBody: "" }));
  assert.equal(noMarker.narrow, false);
  const noOctokit = await evaluateCheckpoint(ctx(), deps({ markerBody: null }));
  assert.equal(noOctokit.narrow, false);
});

test("a base-ref change reviews full", async () => {
  const body = await validMarker(ctx());
  const decision = await evaluateCheckpoint(ctx({ prBaseRef: "release" }), deps({ markerBody: body }));
  assert.equal(decision.narrow, false);
  assert.match(decision.reason, /base ref changed/);
});

test("a base commit move reviews full", async () => {
  const body = await validMarker(ctx());
  const decision = await evaluateCheckpoint(
    ctx(),
    deps({ markerBody: body, base: "4444444444444444444444444444444444444444" }),
  );
  assert.equal(decision.narrow, false);
  assert.match(decision.reason, /base commit moved/);
});

test("a config change reviews full", async () => {
  const body = await validMarker(ctx());
  const decision = await evaluateCheckpoint(
    ctx({ openrouterModel: "model-b" }),
    deps({ markerBody: body }),
  );
  assert.equal(decision.narrow, false);
  assert.match(decision.reason, /config changed/);
});

test("a matching marker narrows to the delta", async () => {
  const body = await validMarker(ctx());
  const decision = await evaluateCheckpoint(ctx(), deps({ markerBody: body }));
  assert.equal(decision.narrow, true, decision.reason);
});

test("the checkpoint sub-stage publishes the gate verdict on ctx", async () => {
  // This is the seam between the gate and every range consumer. If the
  // assignment disappears, reviewRange falls back to full (safe), but
  // a test that only exercises the pure gate would not notice.
  const valid = ctx();
  await checkpointSubStage(
    valid,
    deps({ markerBody: await validMarker(valid) }),
    {} as Overrides,
    {} as State,
  );
  assert.equal(valid.checkpointAllowsNarrowing, true);

  const invalid = ctx();
  await checkpointSubStage(
    invalid,
    deps({ markerBody: null }),
    {} as Overrides,
    {} as State,
  );
  assert.equal(invalid.checkpointAllowsNarrowing, false);
});

test("the checkpoint sub-stage publishes the BOOP-302 range-diff on ctx", async () => {
  const c = ctx();
  await checkpointSubStage(
    c,
    deps({ markerBody: await validMarker(c) }),
    {} as Overrides,
    {} as State,
  );
  assert.equal(c.checkpointAllowsNarrowing, true);
  assert.equal(c.reviewDeltaStatus, "available");
  assert.match(c.reviewDeltaText ?? "", /-four/);
});

test("checkpointEnabled is default-on and accepts the explicit off values", () => {
  assert.equal(checkpointEnabled({}), true);
  assert.equal(checkpointEnabled({ BOOP_CHECKPOINT_ENABLED: "1" }), true);
  assert.equal(checkpointEnabled({ BOOP_CHECKPOINT_ENABLED: "0" }), false);
  assert.equal(checkpointEnabled({ BOOP_CHECKPOINT_ENABLED: "false" }), false);
});

test("BOOP_CHECKPOINT_ENABLED=0 forces a full review", async () => {
  const c = ctx();
  await checkpointSubStage(
    c,
    deps({
      markerBody: await validMarker(c),
      env: { BOOP_CHECKPOINT_ENABLED: "0" },
    }),
    {} as Overrides,
    {} as State,
  );
  assert.equal(c.checkpointAllowsNarrowing, false);
});

// --- BOOP-301: finding snippets ----------------------------------------

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "correctness",
    severity: "blocking",
    title: "nil return",
    body: "returns nil",
    path: "src/a.ts",
    line: 10,
    ...over,
  };
}

test("attachFindingSnippets copies the inline's snippet onto the finding it names", () => {
  const out = attachFindingSnippets(
    [finding({ id: "B-1" }), finding({ id: "F-2" })],
    [
      { path: "src/a.ts", line: 10, body: "x", existingCode: "return nil", narratorId: "B1" },
      { path: "src/b.ts", line: 4, body: "y" },
    ],
  );
  assert.equal(out[0]?.snippet, "return nil");
  assert.equal(out[1]?.snippet, undefined);
});

test("attachFindingSnippets never invents a snippet for an unanchored inline", () => {
  const out = attachFindingSnippets(
    [finding()],
    [{ path: "src/a.ts", line: 0, body: "x", narratorId: "B-1" }],
  );
  assert.equal(out[0]?.snippet, undefined);
});

test("attachFindingSnippets preserves the findings' order and membership (BOOP-465)", () => {
  // The narrate stage reassigns state.findings from this result, and
  // the bench adapter re-mints the narrator tags from that same array
  // — the join only holds while the order and membership survive the
  // reassignment. A filter or sort here would silently mis-join pool
  // rows to inlines downstream.
  const input = [finding({ id: "B-2", body: "second" }), finding({ id: "B-1", body: "first" })];
  const out = attachFindingSnippets(
    input,
    [{ path: "src/a.ts", line: 10, body: "x", existingCode: "return nil", narratorId: "B1" }],
  );
  assert.deepEqual(
    out.map((f) => [f.id, f.body, f.snippet]),
    [
      ["B-2", "second", undefined],
      ["B-1", "first", "return nil"],
    ],
  );
});

test("attachFindingCommentIds copies the landed inline's comment id onto the finding it names (BOOP-437)", () => {
  const out = attachFindingCommentIds(
    [finding({ id: "B-1" }), finding({ id: "F-2" })],
    new Map([["B1", 777], ["F2", 888]]),
  );
  assert.equal(out[0]?.postedCommentId, 777);
  assert.equal(out[1]?.postedCommentId, 888);
});

test("attachFindingCommentIds leaves findings without a landed inline untouched (BOOP-437)", () => {
  const out = attachFindingCommentIds(
    [finding({ id: "B-1" }), finding({ id: "F-2" })],
    new Map([["B1", 777]]),
  );
  assert.equal(out[0]?.postedCommentId, 777);
  assert.equal(out[1]?.postedCommentId, undefined);
  // An empty map changes nothing — a run with no landed inlines
  // ships no posted_comment_id at all.
  const none = attachFindingCommentIds([finding({ id: "B-1" })], new Map());
  assert.equal(none[0]?.postedCommentId, undefined);
});

test("attachFindingCommentIds ignores a commentIds entry naming no finding (BOOP-437)", () => {
  // The map can name ids the findings batch does not carry — a
  // failed finding that was dropped before the batch shipped, or a
  // raw tag that normalized to nothing. The stray entry must be
  // ignored, not invented onto a finding or crash the join.
  const out = attachFindingCommentIds(
    [finding({ id: "B-1" })],
    new Map([["B1", 777], ["Z9", 999]]),
  );
  assert.deepEqual(
    out,
    [{ ...finding({ id: "B-1" }), postedCommentId: 777 }],
    "the matched finding is stamped; the stray entry is dropped",
  );
});
