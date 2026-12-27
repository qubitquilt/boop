// BOOP-327: verified context handoff.
//
// Pins the exit criterion:
//   - valid file references survive,
//   - invalid references are dropped with a log line,
//   - the stage is fail-open.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  barePathMatches,
  extractReferenceCandidates,
  verifyContractCards,
  verifyWalkthroughReferences,
} from "./walkthrough_verify.ts";
import type { ContractCard } from "../types.ts";

function fakeFs(existing: string[]) {
  const set = new Set(existing);
  return {
    stat: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return { mtimeMs: 0, size: 1 };
    },
    readFile: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return "x";
    },
  };
}

test("extracts file-shaped tokens, not functions or prose", () => {
  const text = [
    "- `runStages()` lives in `apps/runner/src/lib/workflow.ts`.",
    "- `AGENTS.md` is at the root.",
    "- prose mentions the /api/review endpoint and onClick.",
    "- bare src/lib/security.ts also counts.",
  ].join("\n");
  assert.deepEqual(extractReferenceCandidates(text), [
    "apps/runner/src/lib/workflow.ts",
    "AGENTS.md",
    "src/lib/security.ts",
  ]);
});

test("invalid references drop their line; valid lines survive", async () => {
  const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  const text = [
    "# Walkthrough",
    "- `src/lib/real.ts` adds the guard.",
    "- `src/lib/hallucinated.ts` renames the parser.",
    "Closing sentence.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs(["/work/repo/src/lib/real.ts"]),
    { log: (_stage, msg, extra) => logs.push({ msg, extra }) },
  );
  assert.match(out.walkthrough, /real\.ts/);
  assert.doesNotMatch(out.walkthrough, /hallucinated/);
  assert.deepEqual(out.invalid, ["src/lib/hallucinated.ts"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.msg, /dropped unresolved walkthrough reference/);
});

test("a traversal-shaped reference is rejected before any stat", async () => {
  let statCalls = 0;
  const out = await verifyWalkthroughReferences(
    "- `../secrets/key.ts` is read.",
    "/work/repo",
    {
      stat: async () => {
        statCalls += 1;
        return { mtimeMs: 0, size: 1 };
      },
    },
  );
  assert.deepEqual(out.invalid, ["../secrets/key.ts"]);
  assert.equal(out.walkthrough, "");
  assert.equal(statCalls, 0);
});

test("a non-ENOENT stat failure keeps the reference (fail-open)", async () => {
  const text = "- `src/a.ts` changed.";
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    {
      stat: async () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.deepEqual(out.invalid, []);
  assert.equal(out.walkthrough, text);
  const untouched = await verifyWalkthroughReferences(text, null, null);
  assert.equal(untouched.walkthrough, text);
});

test("one invalid bare name does not drop a line citing a valid path", async () => {
  const text = [
    "- `docs/README.md` is the map.",
    "- `README.md` is the root note.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs(["/work/repo/docs/README.md"]),
  );
  assert.match(out.walkthrough, /docs\/README\.md/);
  assert.doesNotMatch(out.walkthrough, /- `README\.md`/);
  assert.deepEqual(out.invalid, ["README.md"]);
});

test("a changed file cited by its bare name is not dropped", async () => {
  // The model abbreviates: `OptionSummary.module.scss` instead of
  // `lib/components/showroom2/checkout/optionSummary/
  // OptionSummary.module.scss`. The bare name does not resolve at
  // the repo root, so the checker called it missing and dropped the
  // line — losing the model's analysis of a file the PR really
  // does change. On 2026-10-21 that cost 4 of the PR's 14 changed
  // files their walkthrough coverage.
  //
  // The changed-file set tells the two apart: a bare name exactly
  // one changed file carries IS that file.
  const text = [
    "- `OptionSummary.module.scss` swaps the legacy token names.",
    "- `Ghost.ts` renames the parser.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs([]),
    {
      changedPaths: [
        "lib/components/showroom2/checkout/optionSummary/OptionSummary.module.scss",
      ],
    },
  );
  assert.match(out.walkthrough, /OptionSummary\.module\.scss/);
  assert.doesNotMatch(out.walkthrough, /Ghost\.ts/);
  assert.deepEqual(out.invalid, ["Ghost.ts"]);
});

test("a bare name several changed files share stays unresolved", async () => {
  // The reference is ambiguous — the checker cannot tell which of
  // the two files the model meant — so the usual verdict applies.
  const text = "- `index.ts` changes the export.";
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs([]),
    { changedPaths: ["src/a/index.ts", "src/b/index.ts"] },
  );
  assert.deepEqual(out.invalid, ["index.ts"]);
});

test("a changed file cited by its full path still resolves", async () => {
  const text = "- `src/lib/real.ts` adds the guard.";
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs(["/work/repo/src/lib/real.ts"]),
    { changedPaths: ["src/lib/real.ts"] },
  );
  assert.match(out.walkthrough, /real\.ts/);
  assert.deepEqual(out.invalid, []);
});

test("a relative repo root still resolves real files", async () => {
  const out = await verifyWalkthroughReferences(
    "- `src/a.ts` changed.",
    "repo",
    {
      stat: async () => ({ mtimeMs: 0, size: 1 }),
    },
  );
  assert.equal(out.walkthrough, "- `src/a.ts` changed.");
  assert.deepEqual(out.invalid, []);
});

test("a changed file the worktree no longer has still resolves", async () => {
  // A removal-shaped PR's walkthrough cites the files it removes.
  // The changed-file set answers "is this a changed file", not "can
  // I read it": the file those lines cite existed in the PR, so the
  // line is the model's analysis of a real change. Dropping it left
  // every bullet gone and the placeholder in their place.
  const text = [
    "- `src/removed.ts` carried the old parser; this PR deletes it.",
    "- `src/ghost.ts` never existed.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs([]),
    { changedPaths: ["src/removed.ts"] },
  );
  assert.match(out.walkthrough, /src\/removed\.ts/);
  assert.doesNotMatch(out.walkthrough, /src\/ghost\.ts/);
  assert.deepEqual(out.invalid, ["src/ghost.ts"]);
});

// --- contract cards (BOOP-1371) ----------------------------------------
//
// The survey's guard is this guard over the cards. A card that names
// a file or a symbol which is not there is rejected; the cards around
// it survive; and a check that cannot answer keeps the card.

function card(over: Partial<ContractCard> = {}): ContractCard {
  return {
    contract: "the review dispatch pipeline",
    kind: "behavior",
    files: ["src/lib/workflow.ts"],
    callers: [],
    workflow: "review dispatch",
    change: "the dispatch reads the plan",
    ranges: [],
    ...over,
  };
}

const REPO_FILES: Record<string, string> = {
  "/work/repo/src/lib/workflow.ts": "export function runStages() {}\n",
  "/work/repo/src/index.ts": "import { runStages } from './lib/workflow.ts';\n",
  "/work/repo/src/lib/push.ts": "export function onPush() {}\n",
  "/work/repo/src/lib/learning_dispatch.ts": "export function executeLearningDispatch() {}\n",
  "/work/repo/apps/k8s/base/deployment.yaml": "env:\n  - name: BOOP_ORCHESTRATOR_DBOS\n",
};

function repoFs(files: Record<string, string>) {
  const set = new Set(Object.keys(files));
  return {
    stat: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return { mtimeMs: 0, size: 1 };
    },
    readFile: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return files[p]!;
    },
  };
}

test("a card whose references resolve survives the guard", async () => {
  const out = await verifyContractCards(
    [card({ callers: ["src/index.ts::runStages"] })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.rejected, []);
});

test("a card naming a missing file is rejected, and the cards around it survive", async () => {
  const out = await verifyContractCards(
    [
      card({ contract: "the ghost contract", files: ["src/lib/ghost.ts"] }),
      card({ contract: "the real contract" }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0]?.contract, "the real contract");
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0]?.contract, "the ghost contract");
  assert.match(out.rejected[0]!.reason, /ghost\.ts/);
});

test("a card naming a missing symbol is rejected", async () => {
  const out = await verifyContractCards(
    [card({ callers: ["src/index.ts::notACaller"] })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 0);
  assert.match(out.rejected[0]!.reason, /notACaller/);
});

test("a caller the card does not place is kept (the check cannot answer)", async () => {
  // A bare symbol has no file to be checked in. The guard is
  // conservative: an unanswerable check keeps the card.
  const out = await verifyContractCards(
    [card({ callers: ["runStages"] })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.rejected, []);
});

test("a path the card names in prose is checked too", async () => {
  // The prose path is verified like any other: it leaves the card.
  // The card itself survives on its real file — a prose pointer at
  // a missing path no longer erases a card anchored on code that
  // is there, and the ghost path never reaches a packet.
  const out = await verifyContractCards(
    [card({ change: "the guard in src/lib/ghost.ts now checks the cards" })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.cards[0]?.files, ["src/lib/workflow.ts"]);
  assert.doesNotMatch(out.cards[0]!.change, /ghost\.ts/);
  assert.deepEqual(out.rejected, []);
});

test("a removed file the worktree no longer has is still a changed file", async () => {
  const out = await verifyContractCards(
    [card({ files: ["src/removed.ts"] })],
    "/work/repo",
    repoFs({}),
    { scopeChangedFiles: ["src/removed.ts"] },
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.rejected, []);
});

test("the card guard is fail-open: no checkout keeps every card", async () => {
  const out = await verifyContractCards(
    [card({ files: ["src/lib/ghost.ts"] })],
    null,
    null,
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.rejected, []);
});

test("the card guard is fail-open: a stat failure keeps the card", async () => {
  const out = await verifyContractCards(
    [card({ files: ["src/lib/workflow.ts"] })],
    "/work/repo",
    {
      stat: async () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.rejected, []);
});

test("the card guard rejects a traversal-shaped reference before any read", async () => {
  let statCalls = 0;
  const out = await verifyContractCards(
    [card({ files: ["../secrets/key.ts"] })],
    "/work/repo",
    {
      stat: async () => {
        statCalls += 1;
        return { mtimeMs: 0, size: 1 };
      },
      readFile: async () => "",
    },
  );
  assert.equal(out.cards.length, 0);
  assert.equal(statCalls, 0);
});

// --- degraded cards: nonexistent paths only ------------------------------
//
// Proven shapes (survey fallback modal, 19/42 runs): qubitquilt/boop
// #1565 rejected both its cards for one checkout-missing path beside
// the changed file that anchored them (`apps/receiver/cmd/receiver/
// main.go`, `docs/operations.md` beside `apps/k8s/base/deployment.yaml`);
// #1552 rejected all three cards the same way (`foreman.go`,
// `push_test.go`, `handler.go` under the webhook package). Zero cards
// survived either run. The repair drops only the missing paths.

test("#1565 shape: a missing file beside the anchoring changed file degrades the card", async () => {
  const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  const out = await verifyContractCards(
    [
      card({
        contract: "BOOT_ORCHESTRATOR_DBOS deployment flag",
        files: [
          "apps/k8s/base/deployment.yaml",
          "apps/receiver/cmd/receiver/main.go",
        ],
        change: "the flag in docs/operations.md is flipped on",
      }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
    { log: (_stage, msg, extra) => logs.push({ msg, extra }) },
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.cards[0]?.files, ["apps/k8s/base/deployment.yaml"]);
  assert.doesNotMatch(out.cards[0]!.change, /operations\.md/);
  assert.deepEqual(out.rejected, []);
  const repaired = logs.find((l) => /repaired/.test(l.msg));
  assert.ok(repaired, "the degradation is logged");
  assert.deepEqual(repaired.extra?.dropped, [
    "apps/receiver/cmd/receiver/main.go",
    "docs/operations.md",
  ]);
});

test("#1552 shape: a caller in a missing file is dropped, the card survives", async () => {
  const out = await verifyContractCards(
    [
      card({
        contract: "executeLearningDispatch",
        files: ["src/lib/learning_dispatch.ts", "src/lib/push.ts"],
        callers: [
          "src/lib/foreman.ts::executeLearningDispatch",
          "src/lib/push.ts::onPush",
        ],
      }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.deepEqual(out.cards[0]?.files, [
    "src/lib/learning_dispatch.ts",
    "src/lib/push.ts",
  ]);
  assert.deepEqual(out.cards[0]?.callers, ["src/lib/push.ts::onPush"]);
  assert.deepEqual(out.rejected, []);
});

test("a card naming only missing files is wholly fabricated and rejected", async () => {
  const out = await verifyContractCards(
    [
      card({
        contract: "the fabricated contract",
        files: ["src/lib/ghost.ts", "src/lib/phantom.ts"],
      }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 0);
  assert.equal(out.rejected.length, 1);
  // The first missing path is the reason, as before the degradation.
  assert.match(out.rejected[0]!.reason, /ghost\.ts/);
});

test("a missing path does not soften a missing symbol on a surviving caller", async () => {
  const out = await verifyContractCards(
    [
      card({
        files: ["src/lib/workflow.ts", "src/lib/ghost.ts"],
        callers: ["src/index.ts::notACaller"],
      }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 0);
  assert.match(out.rejected[0]!.reason, /notACaller/);
});

test("a backticked prose path with a line suffix is scrubbed whole", async () => {
  const out = await verifyContractCards(
    [card({ change: "see `src/lib/ghost.ts:42` for the old guard" })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.doesNotMatch(out.cards[0]!.change, /ghost/);
  assert.doesNotMatch(out.cards[0]!.change, /``/);
});

test("a dropped bare name does not consume a surviving longer path in prose", async () => {
  const out = await verifyContractCards(
    [
      card({
        change: "the map in docs/README.md, not the bare `README.md` note",
      }),
    ],
    "/work/repo",
    repoFs({
      ...REPO_FILES,
      "/work/repo/docs/README.md": "# map\n",
    }),
  );
  assert.equal(out.cards.length, 1);
  assert.match(out.cards[0]!.change, /docs\/README\.md/);
  assert.match(out.cards[0]!.change, /bare \(omitted path\) note/);
});

test("scrubbing a missing path leaves a placeholder for grammar and path-only fields", async () => {
  const out = await verifyContractCards(
    [
      card({
        change: "see `src/lib/ghost.ts:42` for the old guard",
        workflow: "src/lib/ghost.ts",
      }),
    ],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0]!.change, "see (omitted path) for the old guard");
  assert.equal(out.cards[0]!.workflow, "(omitted path)");
});

test("scrubbing a sentence-final missing path keeps the sentence period", async () => {
  const out = await verifyContractCards(
    [card({ change: "The guard in src/lib/ghost.ts." })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0]!.change, "The guard in (omitted path).");
});

test("scrubbing a backticked path with a line suffix outside the backticks drops the suffix", async () => {
  const out = await verifyContractCards(
    [card({ change: "see `src/lib/ghost.ts`:42 for the old guard" })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0]!.change, "see (omitted path) for the old guard");
});

// --- barePathMatches: differential pin ----------------------------------
//
// The sticky scanner replaced the global exec loop below. The
// reference is the old loop with the regex source copied here on
// purpose, so a future divergence fails this test instead of
// surviving on a comment.

/** The pre-rewrite reference: BARE_PATH_RE run as a global loop. */
const BARE_PATH_RE_REFERENCE = /(?<![\w./])[\w.@+-]+(?:\/[\w.@+-]+)+\.[A-Za-z0-9]+\b/g;

function barePathMatchesReference(text: string): Array<[string, number]> {
  BARE_PATH_RE_REFERENCE.lastIndex = 0;
  const out: Array<[string, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = BARE_PATH_RE_REFERENCE.exec(text)) !== null) {
    out.push([match[0], match.index]);
  }
  return out;
}

function barePathMatchesAsPairs(text: string): Array<[string, number]> {
  return [...barePathMatches(text)].map((match) => [match[0], match.index]);
}

/** A deterministic LCG (no Math.random) for the differential fuzz. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("barePathMatches is exactly the global regex loop it replaced", () => {
  const curated = [
    "",
    "src/lib/a.ts",
    "`src/lib/a.ts`",
    "see apps/runner/src/index.ts.",
    "@@@/a/b.ts",
    "+".repeat(500) + "a/b.ts",
    "-".repeat(500),
    "x.a/b.ts",
    "a/b.tsx",
    "a/b.ts:12",
    "a/b.ts and c/d.md",
    "x/y.",
    "a/b/c/d/e.f",
    "./a/b.ts",
    "a//b.ts",
    "a/b.ts.",
    "a/b.ts_",
    "a/b.c/d",
    "a/b.c/d.e",
    "a/.ts",
    "a/b..ts",
    "a/b.ts@c/d.md_",
    "/@a/a.a",
    "a/b.t_s",
  ];
  for (const text of curated) {
    assert.deepEqual(
      barePathMatchesAsPairs(text),
      barePathMatchesReference(text),
      JSON.stringify(text.slice(0, 120)),
    );
  }
  const random = lcg(0x51ee7);
  // Pattern-relevant fragments repeat so the fuzz produces matches and
  // near-misses rather than only noise.
  const alphabet = [
    "a", "b", "c", "t", "s", "1", "2",
    "/", "/", ".", ".", "@", "+", "-", "_",
    "`", " ", ":", "\n", "\t", "<", ">", "=", "(", ")", "ts", "md",
  ];
  let matched = 0;
  for (let i = 0; i < 2000; i++) {
    const target = Math.floor(random() * 121);
    let text = "";
    while (text.length < target) {
      text += alphabet[Math.floor(random() * alphabet.length)]!;
    }
    text = text.slice(0, 120);
    if (barePathMatchesReference(text).length > 0) matched += 1;
    assert.deepEqual(
      barePathMatchesAsPairs(text),
      barePathMatchesReference(text),
      JSON.stringify(text),
    );
  }
  assert.ok(matched > 0, "the fuzz must exercise at least one match");
});
