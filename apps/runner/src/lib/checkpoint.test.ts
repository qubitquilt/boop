import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CHECKPOINT_PROMPT_VERSION,
  buildCheckpointMarker,
  configFingerprint,
  evaluateCheckpoint,
  type CheckpointMarker,
} from "./checkpoint.ts";
import { attachFindingSnippets } from "./workflow.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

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
  base?: string;
} = {}): Deps {
  return {
    log: () => {},
    errlog: () => {},
    env: {},
    execFile: async (_cmd: string, args: string[]) => {
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (over.ancestor === false) throw new Error("exit 1");
        return { stdout: "" };
      }
      if (args[0] === "merge-base") {
        return { stdout: `${over.base ?? BASE}\n` };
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

test("a missing marker or a missing octokit reviews full", async () => {
  const noMarker = await evaluateCheckpoint(ctx(), deps({ markerBody: null }));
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
