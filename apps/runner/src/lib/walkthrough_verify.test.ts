// BOOP-327: verified context handoff.
//
// Pins the exit criterion:
//   - valid file references survive,
//   - invalid references are dropped with a log line,
//   - the stage is fail-open.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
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
  const out = await verifyContractCards(
    [card({ change: "the guard in src/lib/ghost.ts now checks the cards" })],
    "/work/repo",
    repoFs(REPO_FILES),
  );
  assert.equal(out.cards.length, 0);
  assert.match(out.rejected[0]!.reason, /ghost\.ts/);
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
