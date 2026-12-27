// Tests for the contract survey (BOOP-1371).
//
// The survey is one tool-enabled call that names the contracts a
// change touches. These tests pin the behavior the ticket owes:
//
//   1. The prompt asks for the card shape and names the closed
//      contract-kind vocabulary.
//   2. A good reply becomes typed cards whose ranges come from git.
//   3. A card that names a file or a symbol which is not there is
//      rejected, and the cards around it survive.
//   4. The stage is fail-open: a survey that cannot be made leaves an
//      empty card set and never fails the run.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildSurveyPrompt,
  parseSurveyCards,
  rangesForCard,
  resolveChangedPath,
  runContractSurvey,
  surveyBodies,
} from "./contract_survey.ts";
import { surveySubStage } from "./workflow_context_stages.ts";
import { CONTRACT_KINDS } from "./experts/bundle_index.gen.ts";
import { stripJsonFence } from "./json_shape.ts";
import type { Ctx, Deps, State } from "../types.ts";
import { buildChangedPathIndex } from "./walkthrough_verify.ts";

const RANGE = "main...0123456789abcdef0123456789abcdef01234567";

const CHANGED_FILES = [
  "apps/runner/src/lib/workflow.ts",
  "apps/runner/src/lib/contract_survey.ts",
];

const baseCtx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 42,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  previousHeadSha: null,
  reviewNumber: 1,
  scope: {
    range: RANGE,
    changedFiles: CHANGED_FILES,
    crossChecked: false,
  },
  paths: { repoDir: "/work/repo" },
  openrouterModel: "test-model",
};

const SURVEY_INPUT = {
  changedFiles: CHANGED_FILES,
  ranges: new Map([
    ["apps/runner/src/lib/workflow.ts", [{ start: 11, end: 15 }]],
    ["apps/runner/src/lib/contract_survey.ts", [{ start: 1, end: 5 }]],
  ]),
};

// The checkout the guard reads. The callers' file is not a changed
// file — it is the file the call site lives in.
const REPO_FILES: Record<string, string> = {
  "/work/repo/apps/runner/src/lib/workflow.ts": "export function runStages() {}\n",
  "/work/repo/apps/runner/src/lib/contract_survey.ts": "export const survey = 1;\n",
  "/work/repo/apps/runner/src/index.ts": "import { runStages } from \"./lib/workflow.ts\";\nrunStages();\n",
};

function fakeFs(files: Record<string, string>) {
  return {
    stat: async (p: string) => {
      if (!(p in files)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return { mtimeMs: 0, size: 1 };
    },
    readFile: async (p: string) => {
      if (!(p in files)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return files[p]!;
    },
  };
}

// The git diff the runner reads the changed line ranges from.
const DIFF_OUTPUT = [
  "diff --git a/apps/runner/src/lib/workflow.ts b/apps/runner/src/lib/workflow.ts",
  "--- a/apps/runner/src/lib/workflow.ts",
  "+++ b/apps/runner/src/lib/workflow.ts",
  "@@ -10,0 +11,5 @@",
  "@@ -30,0 +36,2 @@",
  "",
].join("\n");

function recordingCallOpenRouter(responses: Array<{ text?: string; throw?: unknown }>) {
  const calls: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
  const queue = [...responses];
  const fn = async (prompt: string, opts: Record<string, unknown>) => {
    calls.push({ prompt, opts });
    const next = queue.shift();
    if (!next) throw new Error("no response queued");
    if (next.throw) throw next.throw;
    return {
      text: next.text ?? "",
      model: "test-model",
      usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
    };
  };
  return { calls, fn };
}

function makeDeps(callOpenRouter: unknown, opts: { withTools?: boolean } = {}) {
  return {
    callOpenRouter,
    env: { OPENROUTER_API_KEY: "test-key" },
    log: () => {},
    errlog: () => {},
    execFile: async () => ({ stdout: DIFF_OUTPUT, stderr: "", exitCode: 0 }),
    fs: fakeFs(REPO_FILES),
    ...(opts.withTools
      ? { paths: { repoDir: "/work/repo", configSrc: "/fake/config" } }
      : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const GOOD_REPLY = JSON.stringify({
  contracts: [
    {
      contract: "the review dispatch pipeline",
      kind: "behavior",
      files: ["apps/runner/src/lib/workflow.ts"],
      callers: ["apps/runner/src/index.ts::runStages"],
      workflow: "review dispatch",
      change: "the dispatch reads the plan instead of the flat menu",
    },
  ],
});

// --- the prompt ---------------------------------------------------------

test("the prompt asks for one card per contract, in the closed vocabulary", () => {
  const prompt = buildSurveyPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(() => {}) as unknown as Deps,
    CHANGED_FILES,
  );
  assert.match(prompt, /# Task/);
  assert.match(prompt, /# Output/);
  assert.match(prompt, /# Diff range/);
  // The closed vocabulary travels with the prompt: the model cannot
  // invent a kind the assignment could not match.
  for (const kind of CONTRACT_KINDS) {
    assert.match(prompt, new RegExp(`\\b${kind}\\b`));
  }
  // The card's fields are named in the prompt.
  for (const field of ["contract", "kind", "files", "callers", "workflow", "change"]) {
    assert.match(prompt, new RegExp(`\`${field}\``));
  }
  // The range the review reads is the range the prompt quotes.
  assert.match(prompt, /range: main\.\.\.0123456789abcdef/);
  assert.match(prompt, /working_directory: \/work\/repo/);
});

test("the example card's kind comes from the live vocabulary and matches the prompt builder's own derivation", () => {
  // The example is a template a model copies, so its kind must be one
  // the vocabulary carries. It is read from CONTRACT_KINDS rather than
  // written out, and this pins that: a hardcoded kind would go stale
  // the day the catalog drops it, and every copied card would be
  // rejected by isContractKind.
  //
  // The assertion below is against CONTRACT_KINDS[0] — the exact value
  // buildSurveyPrompt interpolates. A revert that hardcodes the example
  // kind to any literal (even one that still happens to be in the list)
  // fails this assertion the moment the catalog's order or membership
  // shifts.
  const prompt = buildSurveyPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(() => {}) as unknown as Deps,
    CHANGED_FILES,
  );
  const fenced = /```json\s*([\s\S]*?)```/.exec(prompt);
  assert.ok(fenced, "the prompt carries one JSON example");
  const parsed = JSON.parse(fenced[1]!) as unknown;
  assert.ok(
    isRecord(parsed),
    `the example is one JSON object, got ${typeof parsed}`,
  );
  const contracts = (parsed as { contracts?: unknown }).contracts;
  assert.ok(Array.isArray(contracts) && contracts.length > 0);
  const card = contracts[0] as unknown;
  assert.ok(
    isRecord(card),
    `the example holds one card, got ${typeof card}`,
  );
  const kind = (card as { kind?: unknown }).kind;
  assert.ok(typeof kind === "string", "the example card names a kind");
  const expected = CONTRACT_KINDS[0];
  assert.equal(
    kind,
    expected,
    `the example names the kind ${kind}, but buildSurveyPrompt reads ${expected} from CONTRACT_KINDS[0]`,
  );
});

test("the prompt carries the tools section when the repo is reachable", () => {
  const withTools = buildSurveyPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(() => {}, { withTools: true }) as unknown as Deps,
    CHANGED_FILES,
  );
  assert.match(withTools, /# Tools/);
  assert.match(withTools, /git_diff/);
  assert.doesNotMatch(withTools, /no tools available/i);
  // Without the tools the prompt must not contradict itself.
  const withoutTools = buildSurveyPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(() => {}) as unknown as Deps,
    CHANGED_FILES,
  );
  assert.match(withoutTools, /no tools available/i);
  assert.doesNotMatch(withoutTools, /^# Tools$/m);
});

test("the prompt says no range is available rather than inventing one", () => {
  const prompt = buildSurveyPrompt(
    { ...baseCtx, scope: undefined } as unknown as Ctx,
    makeDeps(() => {}) as unknown as Deps,
    CHANGED_FILES,
  );
  assert.match(prompt, /range: \(unavailable — do not run git_diff\)/);
  assert.doesNotMatch(prompt, /range: main\.\.\./);
});

// --- parsing ------------------------------------------------------------

test("a reply that is not JSON yields no cards", () => {
  const parsed = parseSurveyCards("I could not read the diff.");
  assert.deepEqual(parsed.cards, []);
  assert.deepEqual(parsed.rejected, []);
});

test("a card whose kind is outside the vocabulary is rejected", () => {
  const parsed = parseSurveyCards(
    JSON.stringify({
      contracts: [
        {
          contract: "the pipeline",
          kind: "vibes",
          files: ["apps/runner/src/lib/workflow.ts"],
          callers: [],
          workflow: "review dispatch",
          change: "something changed",
        },
      ],
    }),
  );
  assert.deepEqual(parsed.cards, []);
  assert.equal(parsed.rejected.length, 1);
  assert.match(parsed.rejected[0]!.reason, /outside the vocabulary/);
});

test("a card that carries the contract's fields becomes a typed card", () => {
  const parsed = parseSurveyCards(GOOD_REPLY);
  assert.equal(parsed.rejected.length, 0);
  assert.equal(parsed.cards.length, 1);
  const card = parsed.cards[0]!;
  assert.equal(card.contract, "the review dispatch pipeline");
  assert.equal(card.kind, "behavior");
  assert.deepEqual(card.files, ["apps/runner/src/lib/workflow.ts"]);
  assert.deepEqual(card.callers, ["apps/runner/src/index.ts::runStages"]);
  assert.equal(card.workflow, "review dispatch");
});

test("a card that names no file is rejected", () => {
  const parsed = parseSurveyCards(
    JSON.stringify({
      contracts: [
        {
          contract: "the pipeline",
          kind: "behavior",
          files: [],
          callers: [],
          workflow: "review dispatch",
          change: "something changed",
        },
      ],
    }),
  );
  assert.deepEqual(parsed.cards, []);
  assert.match(parsed.rejected[0]!.reason, /names no file/);
});

test("a model that echoes the prompt's example still answers with its own cards", () => {
  // The example in the prompt is a template: its file does not exist,
  // so the echo cannot become a card. The answer that follows it
  // must not be shadowed by it.
  const reply = [
    "```json",
    JSON.stringify({
      contracts: [
        {
          contract: "the name of the contract",
          kind: "api",
          files: ["path/to/file.ts"],
          callers: [],
          workflow: "the workflow it belongs to",
          change: "one line on what changed",
        },
      ],
    }),
    "```",
    "",
    "Here are the contracts:",
    "",
    "```json",
    GOOD_REPLY,
    "```",
  ].join("\n");
  const parsed = parseSurveyCards(reply);
  // Both cards are read: the echo is a card the guard rejects, not a
  // card that shadows the answer.
  assert.equal(parsed.cards.length, 2);
  assert.equal(
    parsed.cards.filter((c) => c.contract === "the review dispatch pipeline").length,
    1,
  );
});

// --- the changed ranges -------------------------------------------------

test("a file the card names resolves onto the change set", () => {
  const index = buildChangedPathIndex(CHANGED_FILES);
  assert.equal(
    resolveChangedPath("apps/runner/src/lib/workflow.ts", index),
    "apps/runner/src/lib/workflow.ts",
  );
  // The model abbreviates: a bare name exactly one changed file
  // carries is that file.
  assert.equal(
    resolveChangedPath("workflow.ts", index),
    "apps/runner/src/lib/workflow.ts",
  );
  // A name no changed file carries is not a file of this change.
  assert.equal(resolveChangedPath("src/ghost.ts", index), null);
});

test("the ranges a card owns come from git, not from the model", () => {
  const parsed = parseSurveyCards(GOOD_REPLY);
  const card = parsed.cards[0]!;
  const index = buildChangedPathIndex(SURVEY_INPUT.changedFiles);
  const resolved = rangesForCard(card, SURVEY_INPUT, index);
  assert.deepEqual(resolved.files, ["apps/runner/src/lib/workflow.ts"]);
  assert.deepEqual(resolved.ranges, [
    { path: "apps/runner/src/lib/workflow.ts", start: 11, end: 15 },
  ]);
});

// --- the call ------------------------------------------------------------

test("a good reply becomes cards with the ranges the runner owns", async () => {
  const { calls, fn } = recordingCallOpenRouter([{ text: GOOD_REPLY }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.equal(calls.length, 1, "the survey makes exactly one call");
  assert.equal(result.cards.length, 1);
  const card = result.cards[0]!;
  assert.equal(card.contract, "the review dispatch pipeline");
  assert.equal(card.kind, "behavior");
  assert.deepEqual(card.files, ["apps/runner/src/lib/workflow.ts"]);
  assert.deepEqual(card.ranges, [
    { path: "apps/runner/src/lib/workflow.ts", start: 11, end: 15 },
  ]);
  assert.deepEqual(result.rejected, []);
});

test("the survey attaches the agent tools when the repo is reachable", async () => {
  const { calls, fn } = recordingCallOpenRouter([{ text: GOOD_REPLY }]);
  await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  const opts = calls[0]!.opts as { tools?: unknown[]; model?: string };
  assert.ok(Array.isArray(opts.tools), "the survey passes tools when it can reach the repo");
  assert.equal(opts.tools!.length, 3, "run_command + read_file + git_diff");
  assert.equal(opts.model, "test-model");
});

test("the survey honours the shared context-call timeout knob", async () => {
  // The survey is one of the run's context-building calls, so it
  // shares the walkthrough's timeout with the PR narrative. One knob
  // for the three is one knob to turn.
  const { calls, fn } = recordingCallOpenRouter([{ text: GOOD_REPLY }]);
  await runContractSurvey(
    { ...baseCtx, walkthroughTimeoutMs: 60_000 } as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.equal((calls[0]!.opts as { timeoutMs?: number }).timeoutMs, 60_000);
});

test("a card that names a missing file is rejected, and the rest survive", async () => {
  const reply = JSON.stringify({
    contracts: [
      {
        contract: "the ghost contract",
        kind: "behavior",
        files: ["apps/runner/src/lib/ghost.ts"],
        callers: [],
        workflow: "review dispatch",
        change: "something changed",
      },
      {
        contract: "the review dispatch pipeline",
        kind: "behavior",
        files: ["apps/runner/src/lib/workflow.ts"],
        callers: [],
        workflow: "review dispatch",
        change: "the dispatch reads the plan",
      },
    ],
  });
  const { fn } = recordingCallOpenRouter([{ text: reply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  // One bad card does not erase the cards around it.
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0]!.contract, "the review dispatch pipeline");
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0]!.reason, /ghost\.ts/);
});

test("a card that names a missing symbol is rejected", async () => {
  const reply = JSON.stringify({
    contracts: [
      {
        contract: "the review dispatch pipeline",
        kind: "behavior",
        files: ["apps/runner/src/lib/workflow.ts"],
        callers: ["apps/runner/src/index.ts::notACaller"],
        workflow: "review dispatch",
        change: "the dispatch reads the plan",
      },
    ],
  });
  const { fn } = recordingCallOpenRouter([{ text: reply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.equal(result.cards.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0]!.reason, /notACaller/);
});

test("a card naming a missing file beside its changed file survives degraded (#1565 shape)", async () => {
  // The guard drops only the nonexistent path; the card still owns
  // the changed range of the file that anchors it, so the run keeps
  // its plan instead of falling back over one bad pointer.
  const reply = JSON.stringify({
    contracts: [
      {
        contract: "the review dispatch pipeline",
        kind: "behavior",
        files: [
          "apps/runner/src/lib/workflow.ts",
          "apps/runner/src/lib/ghost.ts",
        ],
        callers: ["apps/runner/src/lib/ghost-caller.ts::runStages"],
        workflow: "review dispatch",
        change: "the dispatch reads the plan",
      },
    ],
  });
  const { fn } = recordingCallOpenRouter([{ text: reply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.equal(result.cards.length, 1);
  assert.deepEqual(result.cards[0]!.files, ["apps/runner/src/lib/workflow.ts"]);
  assert.deepEqual(result.cards[0]!.callers, []);
  assert.deepEqual(result.cards[0]!.ranges, [
    { path: "apps/runner/src/lib/workflow.ts", start: 11, end: 15 },
  ]);
  assert.deepEqual(result.rejected, []);
});

test("a card that owns no changed range is dropped", async () => {
  const reply = JSON.stringify({
    contracts: [
      {
        contract: "the untouched contract",
        kind: "behavior",
        // A real file that this change does not touch: the guard
        // accepts it, and it owns no range.
        files: ["apps/runner/src/index.ts"],
        callers: [],
        workflow: "documentation",
        change: "a file changed",
      },
    ],
  });
  const { fn } = recordingCallOpenRouter([{ text: reply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.equal(result.cards.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0]!.reason, /owns no changed range/);
});

test("BOOP-1396: a card that owns only a deleted file survives the survey guard", async () => {
  const deletedOnlyReply = JSON.stringify({
    contracts: [
      {
        contract: "legacy session teardown",
        kind: "api",
        files: ["apps/runner/src/lib/legacy.ts"],
        callers: [],
        workflow: "session cleanup",
        change: "removed legacy session teardown helper",
      },
    ],
  });
  const { fn } = recordingCallOpenRouter([{ text: deletedOnlyReply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    {
      changedFiles: ["apps/runner/src/lib/legacy.ts"],
      ranges: new Map([["apps/runner/src/lib/legacy.ts", []]]),
      deletions: new Map([
        [
          "apps/runner/src/lib/legacy.ts",
          [{ oldStart: 1, oldEnd: 20, deletedFile: true }],
        ],
      ]),
    },
  );
  assert.equal(result.rejected.length, 0);
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0]!.contract, "legacy session teardown");
});

test("an echoed example is dropped, and the answer beside it survives", async () => {
  const reply = [
    "```json",
    JSON.stringify({
      contracts: [
        {
          contract: "the name of the contract",
          kind: "api",
          files: ["path/to/file.ts"],
          callers: [],
          workflow: "the workflow it belongs to",
          change: "one line on what changed",
        },
      ],
    }),
    "```",
    "",
    "Here are the contracts:",
    "",
    "```json",
    GOOD_REPLY,
    "```",
  ].join("\n");
  const { fn } = recordingCallOpenRouter([{ text: reply }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  // The echo names a file that is not there, so the guard rejects it.
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0]!.contract, "the review dispatch pipeline");
});

test("a failed call is an empty result, never a failed run", async () => {
  const { fn } = recordingCallOpenRouter([{ throw: new Error("network blip") }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.deepEqual(result.cards, []);
  // The telemetry carries the error, so the run log has a breadcrumb.
  assert.equal(result.telemetry?.error, "network blip");
});

test("a refusal is an empty result", async () => {
  const apology =
    "I can't read the diff from the provided range: the patch content " +
    "isn't included in the conversation. Please paste the diff.";
  const { fn } = recordingCallOpenRouter([{ text: apology }]);
  const result = await runContractSurvey(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    SURVEY_INPUT,
  );
  assert.deepEqual(result.cards, []);
});

// --- the stage ----------------------------------------------------------

test("the stage puts the cards on the run's state", async () => {
  const { fn } = recordingCallOpenRouter([{ text: GOOD_REPLY }]);
  const state: State = {};
  await surveySubStage(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { withTools: true }) as unknown as Deps,
    {},
    state,
  );
  assert.equal(state.contractCards?.length, 1);
  assert.equal(state.contractCards?.[0]?.contract, "the review dispatch pipeline");
  // The ranges are the ones git reports over the scope's range.
  assert.deepEqual(state.contractCards?.[0]?.ranges, [
    { path: "apps/runner/src/lib/workflow.ts", start: 11, end: 15 },
    { path: "apps/runner/src/lib/workflow.ts", start: 36, end: 37 },
  ]);
});

test("the stage is fail-open: a survey that throws leaves an empty card set", async () => {
  const state: State = {};
  await surveySubStage(
    baseCtx as unknown as Ctx,
    makeDeps(() => {}, { withTools: true }) as unknown as Deps,
    {
      runContractSurvey: async () => {
        throw new Error("the survey blew up");
      },
    },
    state,
  );
  assert.deepEqual(state.contractCards, []);
});

// --- surveyBodies: differential pin -------------------------------------
//
// The fence regex lost its info-string prefix. The reference below is
// the old regex (and the old fallback), kept here so a future
// divergence fails this test instead of surviving on a comment.

/** The pre-rewrite reference: the old fence loop and its fallback. */
function surveyBodiesReference(text: string): string[] {
  const out: string[] = [];
  const fence = /```[a-z]*\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    const body = (match[1] ?? "").trim();
    if (body) out.push(body);
  }
  if (out.length === 0) {
    const stripped = stripJsonFence(text).trim();
    if (stripped) out.push(stripped);
  }
  return out;
}

/** A deterministic LCG (no Math.random) for the differential fuzz. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("surveyBodies is exactly the regex loop it replaced", () => {
  const curated = [
    "",
    "no fence here",
    "``````",
    "```json\n{\"contracts\":[]}\n```",
    "```JSON\n{\"contracts\":[]}\n```",
    "```json extra\nbody```",
    "```json\nunclosed",
    "```\none```\ntext\n```\ntwo\n```",
    "```\n" + "x".repeat(100_000) + "\n```",
    "```json\n" + "x".repeat(2000),
    "```a```b```",
    "``` ```",
    "```\n```",
  ];
  for (const text of curated) {
    assert.deepEqual(
      surveyBodies(text),
      surveyBodiesReference(text),
      JSON.stringify(text.slice(0, 120)),
    );
  }
  const random = lcg(0xf00d);
  // Fence tokens are repeated so the fuzz actually produces fences.
  const alphabet = [
    "`", "`", "`", "```", "```", "j", "s", "o", "n", "J", "x",
    "\n", " ", "\t", "{", "}", "[", "]", "1", "a",
  ];
  let fenced = 0;
  for (let i = 0; i < 2000; i++) {
    const target = Math.floor(random() * 121);
    let text = "";
    while (text.length < target) {
      text += alphabet[Math.floor(random() * alphabet.length)]!;
    }
    text = text.slice(0, 120);
    if (text.includes("```")) fenced += 1;
    assert.deepEqual(surveyBodies(text), surveyBodiesReference(text), JSON.stringify(text));
  }
  assert.ok(fenced > 0, "the fuzz must exercise the fence path");
});
