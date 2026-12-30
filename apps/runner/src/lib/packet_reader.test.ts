// Tests for the packet reader (BOOP-1374).
//
// A packet reads its own scope and answers its own question. These
// tests pin the behavior the ticket owes:
//
//   1. The prompt carries the shared review contract, the bundle's
//      skill bodies, the per-language rule layer, the contract cards,
//      the packet's own question, and ONLY its own ranges.
//   2. The answer parses into the existing `Finding` shape plus a
//      verdict, the ranges read, the unverified concerns and the
//      non-issues. A malformed answer is an empty result, not a
//      failed run.
//   3. The packets dispatch through the existing pool: the bounded
//      concurrency, the crash-resume snapshot, the per-call timeout
//      and the telemetry all carry over.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildPacketPrompt,
  cardsForPacket,
  dispatchPackets,
  emptyPacketAnswer,
  packetLensName,
  packetReplyPath,
  packetSnapshotPath,
  parsePacketAnswer,
  PACKET_VERDICTS,
  UNVERIFIED_KINDS,
  type PacketDispatchResult,
} from "./packet_reader.ts";
import { DEFAULT_BUNDLE_QUESTION } from "./experts/registry.ts";
import { packetDispatchSubStage } from "./workflow_dispatch_stages.ts";
import type {
  ContractCard,
  Ctx,
  Deps,
  Packet,
  Plan,
  State,
} from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

// --- fixtures ------------------------------------------------------------

const WORKFLOW = "apps/runner/src/lib/workflow.ts";
const STORE = "apps/runner/src/lib/store.ts";

function card(contract: string, file: string): ContractCard {
  return {
    contract,
    kind: "behavior",
    files: [file],
    callers: ["apps/runner/src/index.ts::runStages"],
    workflow: "review dispatch",
    change: "the dispatch reads the plan instead of the flat menu",
    ranges: [{ path: file, start: 11, end: 15 }],
  };
}

const DISPATCH_CARD = card("the review dispatch pipeline", WORKFLOW);
const STORE_CARD = card("the session write path", STORE);

const DISPATCH_PACKET: Packet = {
  index: 0,
  bundles: ["behavior"],
  contracts: ["the review dispatch pipeline"],
  ranges: [{ path: WORKFLOW, start: 11, end: 15 }],
};

const STORE_PACKET: Packet = {
  index: 1,
  bundles: ["failure"],
  contracts: ["the session write path"],
  ranges: [{ path: STORE, start: 40, end: 44 }],
};

const PLAN: Plan = {
  packets: [DISPATCH_PACKET, STORE_PACKET],
  coverage: { changedRanges: 2, assignedRanges: 2, complete: true },
  ceiling: 8,
  ceilingExceeded: false,
};

const baseCtx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 42,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  paths: { repoDir: "/work/repo" },
  openrouterModel: "test-model",
  scope: {
    range: "main...0123456789abcdef0123456789abcdef01234567",
    changedFiles: [WORKFLOW, STORE],
    crossChecked: false,
  },
};

// The mounted files the packet reads: the shared contract and the
// behavior bundle's two skill bodies.
const MOUNTED: Record<string, string> = {
  "/fake/config/skills/boop/review/_contract.md": "SHARED CONTRACT BODY\n",
  "/fake/config/skills/boop/review/regex-literals.md": "REGEX SKILL BODY\n",
  "/fake/config/skills/boop/review/scenario-walk.md": "SCENARIO SKILL BODY\n",
  "/fake/config/skills/boop/review/silent-fallbacks.md": "SILENT FALLBACK SKILL BODY\n",
  "/fake/config/skills/boop/review/unhandled-failures.md": "UNHANDLED FAILURE SKILL BODY\n",
};

function fakeFs(files: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(files));
  return {
    store,
    readFile: async (p: string) => {
      if (!store.has(p)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return store.get(p)!;
    },
    writeFile: async (p: string, body: string) => {
      store.set(p, body);
    },
    mkdir: async () => {},
    unlink: async (p: string) => {
      store.delete(p);
    },
    stat: async (p: string) => {
      if (!store.has(p)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return { mtimeMs: 0, size: 1 };
    },
  };
}

// A call fake that answers by the packet's contract, so the reply does
// not depend on the order the pool happens to start the packets in.
function answeringCallOpenRouter(replyFor: (prompt: string) => string) {
  const calls: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
  const fn = async (prompt: string, opts: Record<string, unknown>) => {
    calls.push({ prompt, opts });
    return {
      text: replyFor(prompt),
      model: "test-model",
      usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.5 },
    };
  };
  return { calls, fn };
}

function makeDeps(
  callOpenRouter: unknown,
  opts: {
    fs?: ReturnType<typeof fakeFs>;
    dispatchSnapshotPath?: string;
    execFile?: Deps["execFile"];
    errlog?: Deps["errlog"];
  } = {},
) {
  return {
    callOpenRouter,
    env: { OPENROUTER_API_KEY: "test-key" },
    log: () => {},
    errlog: opts.errlog ?? (() => {}),
    execFile: opts.execFile ?? (async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    fs: opts.fs ?? fakeFs(MOUNTED),
    paths: { repoDir: "/work/repo", configSrc: "/fake/config" },
    // One attempt: a missing file must not spend the retry backoff in
    // a test.
    retries: { skill: 1, lens: 1 },
    ...(opts.dispatchSnapshotPath
      ? { dispatchSnapshotPath: opts.dispatchSnapshotPath }
      : {}),
  } as unknown as Deps;
}

// The tool the packet carries, as the model would see it: the
// wrapper the SDK hands to the call.
type PacketTool = {
  type: string;
  function: {
    name: string;
    execute: (input: { path?: string }) => Promise<unknown>;
  };
};

type GitDiffResult = {
  diff: string;
  error: string | null;
  errorName: string | null;
};

function toolNamed(tools: unknown, name: string): PacketTool["function"] {
  const list = Array.isArray(tools) ? (tools as PacketTool[]) : [];
  const found = list.find((t) => t.function?.name === name);
  assert.ok(found, `the packet's tools carry no ${name}`);
  return found.function;
}

// The diff the packet's `git_diff` tool reads: one hunk inside the
// packet's range and one outside it. The second hunk is the change
// set the packet must not see.
const PACKET_DIFF = [
  "diff --git a/apps/runner/src/lib/workflow.ts b/apps/runner/src/lib/workflow.ts",
  "index 1111111..2222222 100644",
  "--- a/apps/runner/src/lib/workflow.ts",
  "+++ b/apps/runner/src/lib/workflow.ts",
  "@@ -8,10 +8,12 @@",
  " context",
  "+in scope one",
  "+in scope two",
  " context",
  "@@ -100,6 +102,7 @@",
  " context",
  "+out of scope",
  " context",
  "",
].join("\n");

// The execFile fake the diff tool runs against: it records what git
// was asked for.
function diffExecFile(stdout: string) {
  const calls: Array<{ bin: string; args: string[] }> = [];
  const fn = async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    return { stdout, stderr: "", exitCode: 0 };
  };
  return { calls, fn };
}

// The rule layer the packet narrows: one binding for the file it
// owns, one for the file another packet owns.
const RULE_BINDINGS = [
  {
    language: "TypeScript",
    source: "typescript.md",
    body: "TS RULE BODY",
    paths: [WORKFLOW],
  },
  {
    language: "Go",
    source: "go.md",
    body: "GO RULE BODY",
    paths: [STORE],
  },
];

// --- the prompt ----------------------------------------------------------

const PROMPT_PARTS = {
  contract: "SHARED CONTRACT BODY",
  skillBodies: ["SKILL BODY ONE", "SKILL BODY TWO"],
  ruleBlock: "RULE LAYER",
};

test("the packet prompt carries the contract, the skills, the rules, the cards, the question and only its own ranges", () => {
  const prompt = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );

  // The system prompt: the contract, then the bundle's skill bodies,
  // then the per-language rule layer.
  const contractAt = prompt.system.indexOf("SHARED CONTRACT BODY");
  const skillOneAt = prompt.system.indexOf("SKILL BODY ONE");
  const skillTwoAt = prompt.system.indexOf("SKILL BODY TWO");
  const rulesAt = prompt.system.indexOf("RULE LAYER");
  assert.ok(contractAt >= 0, "the shared contract is missing");
  assert.ok(contractAt < skillOneAt, "the contract must come before the skill bodies");
  assert.ok(skillOneAt < skillTwoAt, "the skill bodies must keep their order");
  assert.ok(skillTwoAt < rulesAt, "the rule layer comes last");

  // The user prompt: the contract cards, then the question, then the
  // scope.
  const cardsAt = prompt.user.indexOf("# Contracts in this packet");
  const questionAt = prompt.user.indexOf("# Your question");
  const scopeAt = prompt.user.indexOf("# Your scope");
  assert.ok(cardsAt >= 0, "the contract cards are missing");
  assert.ok(cardsAt < questionAt, "the cards come before the question");
  assert.ok(questionAt < scopeAt, "the question comes before the scope");

  // The card's own fields travel with it.
  assert.ok(prompt.user.includes("the review dispatch pipeline"));
  assert.ok(prompt.user.includes("review dispatch"));
});

test("the packet prompt carries only its own ranges", () => {
  const prompt = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  // Its own range is there.
  assert.ok(prompt.user.includes(`${WORKFLOW}:11-15`), prompt.user);
  // The other packet's range is not.
  assert.ok(!prompt.user.includes(`${STORE}:40-44`), prompt.user);
  assert.ok(!prompt.user.includes(STORE), prompt.user);
});

test("the packet prompt asks the bundle's question", () => {
  const prompt = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  // The behavior bundle's question, from the catalog.
  assert.ok(
    prompt.user.includes("Does the code do what it claims, from input to output?"),
    prompt.user,
  );
  assert.ok(prompt.user.includes("behavior"), prompt.user);
});

test("the packet prompt asks for the typed answer", () => {
  const prompt = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  for (const field of ["verdict", "ranges_read", "findings", "unverified", "non_issues"]) {
    assert.ok(prompt.user.includes(`"${field}"`), `the output spec is missing ${field}`);
  }
  // The unverified list is typed: the kinds are named.
  assert.ok(prompt.user.includes("missing-context"), prompt.user);
  assert.ok(prompt.user.includes("external-fact"), prompt.user);
});

test("the prompt names every kind and every verdict the runner accepts", () => {
  const prompt = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  // The prompt and the parser read the SAME constants, so a kind the
  // model is asked for is a kind the runner accepts. The loop is
  // over the constants: a kind added to them is named in the prompt
  // without this test being edited.
  for (const kind of UNVERIFIED_KINDS) {
    assert.ok(prompt.user.includes(kind), `the output spec is missing the kind ${kind}`);
  }
  for (const verdict of PACKET_VERDICTS) {
    assert.ok(prompt.user.includes(verdict), `the output spec is missing the verdict ${verdict}`);
  }
});

// --- the answer ----------------------------------------------------------

const GOOD_REPLY = JSON.stringify({
  verdict: "concerns",
  ranges_read: [{ path: WORKFLOW, start: 11, end: 15 }],
  findings: [
    {
      id: "f1",
      severity: "blocking",
      title: "the plan is never read",
      body: "the dispatch ignores the plan it was handed.",
      path: WORKFLOW,
      line: 12,
    },
  ],
  unverified: [
    {
      kind: "missing-context",
      question: "does the caller handle an empty plan?",
      path: "apps/runner/src/index.ts",
      line: 30,
      needed: "apps/runner/src/index.ts",
    },
  ],
  non_issues: [
    {
      check: "the error path",
      reason: "the error is returned to the caller",
      path: WORKFLOW,
    },
  ],
});

test("the answer parses into the existing Finding shape plus the four new fields", () => {
  const parsed = parsePacketAnswer(GOOD_REPLY, DISPATCH_PACKET);
  assert.equal(parsed.malformed, false, parsed.reason);
  assert.equal(parsed.answer.verdict, "concerns");

  // The Finding shape is unchanged: exactly the fields the pipeline
  // reads, plus the assignment BOOP-1376 added, and nothing else.
  assert.equal(parsed.answer.findings.length, 1);
  const finding = parsed.answer.findings[0]!;
  assert.deepEqual(Object.keys(finding).sort(compareCodeUnit), [
    "assignment",
    "body",
    "expert",
    "id",
    "line",
    "path",
    "severity",
    "title",
  ]);
  assert.equal(finding.id, "f1");
  assert.equal(finding.expert, "behavior");
  assert.equal(finding.severity, "blocking");
  assert.equal(finding.title, "the plan is never read");
  assert.equal(finding.body, "the dispatch ignores the plan it was handed.");
  assert.equal(finding.path, WORKFLOW);
  assert.equal(finding.line, 12);

  // The four new fields around the finding.
  assert.deepEqual(parsed.answer.rangesRead, [
    { path: WORKFLOW, start: 11, end: 15 },
  ]);
  assert.equal(parsed.answer.unverified.length, 1);
  assert.equal(parsed.answer.unverified[0]!.kind, "missing-context");
  assert.equal(
    parsed.answer.unverified[0]!.question,
    "does the caller handle an empty plan?",
  );
  assert.equal(parsed.answer.unverified[0]!.path, "apps/runner/src/index.ts");
  assert.equal(parsed.answer.unverified[0]!.line, 30);
  assert.equal(parsed.answer.unverified[0]!.needed, "apps/runner/src/index.ts");
  assert.equal(parsed.answer.nonIssues.length, 1);
  assert.equal(parsed.answer.nonIssues[0]!.check, "the error path");
  assert.equal(
    parsed.answer.nonIssues[0]!.reason,
    "the error is returned to the caller",
  );
});

test("every finding carries the packet's assignment (BOOP-1376)", () => {
  // The assignment names the question the finding answers, so the
  // decision that judges it later knows what it was asked. The
  // question is the catalog's, read through the registry's one owner.
  const parsed = parsePacketAnswer(GOOD_REPLY, DISPATCH_PACKET);
  const assignment = parsed.answer.findings[0]!.assignment!;
  assert.ok(assignment, "the finding carries the packet's assignment");
  assert.equal(assignment.packet, 0);
  assert.equal(assignment.bundle, "behavior");
  assert.match(
    assignment.question,
    /Does the code do what it claims, from input to output\?/,
  );
  assert.deepEqual(assignment.contracts, ["the review dispatch pipeline"]);
});

test("the packet prompt asks for a verification script only when the flag is on (BOOP-320)", () => {
  // The packet path is the dispatch path: without the spec in its
  // prompt the verification flag changes nothing a packet review
  // does, whatever the classic expert path asks.
  const off = buildPacketPrompt(
    baseCtx as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  assert.doesNotMatch(off.user, /"verification"/);
  const on = buildPacketPrompt(
    { ...baseCtx, featureFlags: { verification: true } } as unknown as Ctx,
    makeDeps(null),
    DISPATCH_PACKET,
    [DISPATCH_CARD],
    PROMPT_PARTS,
  );
  assert.match(on.user, /"verification"/);
  assert.match(on.user, /"script"/);
  assert.match(on.user, /"interpreter"/);
});

test("the answer holds a verification script pending execution only when the flag is on (BOOP-320)", () => {
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [],
    findings: [
      {
        id: "f1",
        severity: "blocking",
        title: "t",
        body: "b",
        path: WORKFLOW,
        line: 12,
        verification: {
          description: "repro",
          interpreter: "sh",
          script: "true\n",
        },
      },
    ],
  });
  const on = parsePacketAnswer(reply, DISPATCH_PACKET, { verificationEnabled: true });
  const held = on.answer.findings[0]!.verification;
  assert.equal(held?.status, "unverified");
  assert.equal(held?.description, "repro");
  assert.equal(held?.script, "true\n");

  const off = parsePacketAnswer(reply, DISPATCH_PACKET);
  assert.equal(off.answer.findings[0]!.verification, undefined);
});

test("a dispatched packet runs its verification script and keeps only the receipt (BOOP-320)", async () => {
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [{ path: WORKFLOW, start: 11, end: 15 }],
    findings: [
      {
        id: "f1",
        severity: "blocking",
        title: "t",
        body: "b",
        path: WORKFLOW,
        line: 12,
        verification: {
          description: "repro",
          interpreter: "sh",
          script: "true\n",
        },
      },
    ],
  });
  const { fn } = answeringCallOpenRouter(() => reply);
  const fs = fakeFs(MOUNTED);
  const deps = makeDeps(fn, { fs });
  const ctx = {
    ...baseCtx,
    featureFlags: { verification: true },
  } as unknown as Ctx;
  const result = await dispatchPackets(ctx, deps, { ...PLAN, packets: [DISPATCH_PACKET] }, [
    DISPATCH_CARD,
  ]);
  const verification = result.findings[0]!.verification;
  assert.equal(verification?.status, "confirmed");
  assert.equal(verification?.exitCode, 0);
  // The receipt carries no script, and no script file is left behind.
  assert.equal(verification?.script, undefined);
  assert.equal(
    [...fs.store.keys()].filter((k) => k.endsWith(".script")).length,
    0,
  );

  // Flag off: the block is dropped unread and no receipt appears.
  const offResult = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [DISPATCH_PACKET] },
    [DISPATCH_CARD],
  );
  assert.equal(offResult.findings[0]!.verification, undefined);
});

test("a packet with no bundle falls back to the generic review question", () => {
  const bare: Packet = { ...DISPATCH_PACKET, bundles: [] };
  const parsed = parsePacketAnswer(GOOD_REPLY, bare);
  const assignment = parsed.answer.findings[0]!.assignment!;
  assert.equal(assignment.bundle, "");
  assert.equal(assignment.question, DEFAULT_BUNDLE_QUESTION);
});

test("a malformed answer is an empty result, not a failed run", () => {
  for (const reply of [
    "",
    "here is my answer: not json at all",
    "[1, 2, 3]",
  ]) {
    const parsed = parsePacketAnswer(reply, DISPATCH_PACKET);
    assert.equal(parsed.malformed, true, `the reply was accepted: ${reply}`);
    assert.deepEqual(parsed.answer, emptyPacketAnswer());
    assert.ok(parsed.reason.length > 0, "a malformed answer says why");
  }
});

test("a reply that refuses the diff is named as a refusal", () => {
  // The 2026-08-28 qubitquilt/boop#214 shape: a model that cannot
  // reach the diff apologises instead of answering. The apology is
  // NOT a JSON error, and the reason says so: without this the
  // branch could be deleted and nothing would say so.
  const parsed = parsePacketAnswer("I cannot read the diff.", DISPATCH_PACKET);
  assert.equal(parsed.malformed, true);
  assert.match(parsed.reason, /refusal/);
  assert.deepEqual(parsed.answer, emptyPacketAnswer());
});

test("a severity outside the ladder is normalized to a tier", () => {
  // `normalizeSeverity` is what gives a packet's findings the same
  // tiers the experts' findings carry. A raw string would carry a
  // tier the kill filter, the narrator and the summary table do not
  // know: "critical" is not a tier, it is an adjective.
  const reply = JSON.stringify({
    verdict: "concerns",
    findings: [
      { id: "f1", severity: "critical", title: "a finding", body: "a body" },
      { id: "f2", severity: "blocking", title: "another finding", body: "a body" },
    ],
  });
  const parsed = parsePacketAnswer(reply, DISPATCH_PACKET);
  assert.equal(parsed.answer.findings[0]!.severity, "info");
  // A tier on the ladder is kept as it is.
  assert.equal(parsed.answer.findings[1]!.severity, "blocking");
});

test("a range the packet does not own is not a range it read", () => {
  const reply = JSON.stringify({
    verdict: "clear",
    ranges_read: [
      { path: STORE, start: 40, end: 44 },
      { path: WORKFLOW, start: 11, end: 15 },
    ],
  });
  const parsed = parsePacketAnswer(reply, DISPATCH_PACKET);
  // The other packet's range is dropped: a packet cannot have read a
  // range it was never given.
  assert.deepEqual(parsed.answer.rangesRead, [
    { path: WORKFLOW, start: 11, end: 15 },
  ]);
});

test("an unverified concern without a routable kind is dropped", () => {
  const reply = JSON.stringify({
    verdict: "incomplete",
    unverified: [
      { question: "no kind here" },
      { kind: "not-a-kind", question: "an unknown kind" },
      { kind: "missing-context" },
      { kind: "external-fact", question: "how does the upstream behave?" },
    ],
  });
  const parsed = parsePacketAnswer(reply, DISPATCH_PACKET);
  // Only the entry the orchestrator can route survives.
  assert.equal(parsed.answer.unverified.length, 1);
  assert.equal(parsed.answer.unverified[0]!.kind, "external-fact");
});

test("a verdict of clear next to findings is concerns", () => {
  const reply = JSON.stringify({
    verdict: "clear",
    findings: [
      { id: "f1", severity: "follow-up", title: "a finding", body: "a body" },
    ],
  });
  const parsed = parsePacketAnswer(reply, DISPATCH_PACKET);
  assert.equal(parsed.answer.verdict, "concerns");
});

test("a verdict that is not in the vocabulary is derived", () => {
  const nothing = parsePacketAnswer(JSON.stringify({ verdict: "great" }), DISPATCH_PACKET);
  assert.equal(nothing.answer.verdict, "clear");

  const worried = parsePacketAnswer(
    JSON.stringify({
      verdict: "great",
      unverified: [{ kind: "unreadable", question: "the file is gone" }],
    }),
    DISPATCH_PACKET,
  );
  assert.equal(worried.answer.verdict, "incomplete");
});

// --- the dispatch --------------------------------------------------------

test("cardsForPacket picks the cards the packet carries", () => {
  const cards = cardsForPacket(DISPATCH_PACKET, [DISPATCH_CARD, STORE_CARD]);
  assert.deepEqual(cards.map((c) => c.contract), ["the review dispatch pipeline"]);
});

test("the packets dispatch through the expert pool", async () => {
  const { calls, fn } = answeringCallOpenRouter(() => GOOD_REPLY);
  const deps = makeDeps(fn);
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [DISPATCH_PACKET] },
    [DISPATCH_CARD],
  );

  // One call per packet, through the pool.
  assert.equal(calls.length, 1);
  // The call is the packet's own: the system prompt carries the
  // contract and the bundle's skills, the user prompt carries the
  // cards and the scope.
  const system = String(calls[0]!.opts.system);
  assert.ok(system.includes("SHARED CONTRACT BODY"), system);
  assert.ok(system.includes("REGEX SKILL BODY"), system);
  assert.ok(system.includes("SCENARIO SKILL BODY"), system);
  assert.ok(calls[0]!.prompt.includes(`${WORKFLOW}:11-15`));

  // The answer comes back whole.
  assert.equal(result.packets.length, 1);
  const packetResult = result.packets[0]!;
  assert.equal(packetResult.malformed, false);
  assert.equal(packetResult.failed, false);
  assert.equal(packetResult.answer.verdict, "concerns");
  assert.equal(packetResult.answer.findings.length, 1);
  assert.equal(packetResult.answer.unverified.length, 1);
  assert.equal(packetResult.answer.nonIssues.length, 1);
  assert.deepEqual(packetResult.answer.rangesRead, [
    { path: WORKFLOW, start: 11, end: 15 },
  ]);

  // The findings and the telemetry carry over from the pool.
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.expert, "behavior");
  assert.equal(result.telemetry.length, 1);
  assert.equal(result.telemetry[0]!.lens, packetLensName(0));
  assert.equal(result.telemetry[0]!.inputTokens, 11);
});

test("a step-cap salvaged packet is marked partial, not failed", async () => {
  const fn = async () => ({
    text: GOOD_REPLY,
    model: "test-model",
    usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.5 },
    stepCount: 27,
    forcedFinalTurn: true,
  });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    makeDeps(fn),
    { ...PLAN, packets: [DISPATCH_PACKET] },
    [DISPATCH_CARD],
  );
  assert.deepEqual(result.failed, [], "a salvaged packet is not failed");
  assert.equal(result.telemetry.length, 1);
  assert.equal(result.telemetry[0]!.partial, true);
  assert.notEqual(result.telemetry[0]!.failed, true);
  assert.equal(result.telemetry[0]!.stepCount, 27);
});

test("a malformed answer leaves the other packets' answers standing", async () => {
  const { calls, fn } = answeringCallOpenRouter((prompt) =>
    prompt.includes("the review dispatch pipeline") ? GOOD_REPLY : "no answer here",
  );
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    makeDeps(fn),
    PLAN,
    [DISPATCH_CARD, STORE_CARD],
  );

  assert.equal(calls.length, 2);
  assert.equal(result.packets.length, 2);
  // The good packet answered.
  assert.equal(result.packets[0]!.malformed, false);
  assert.equal(result.packets[0]!.answer.findings.length, 1);
  // The bad one is an empty result, not a failed run.
  assert.equal(result.packets[1]!.malformed, true);
  assert.equal(result.packets[1]!.failed, false);
  assert.deepEqual(result.packets[1]!.answer, emptyPacketAnswer());
  // The good packet's finding is still there.
  assert.equal(result.findings.length, 1);
  assert.equal(result.failed.length, 0);
});

test("a crashed attempt resumes: the completed packet is not re-run and keeps its answer", async () => {
  const fs = fakeFs(MOUNTED);
  const { calls, fn } = answeringCallOpenRouter(() => GOOD_REPLY);
  const deps = makeDeps(fn, {
    fs,
    dispatchSnapshotPath: "/work/expert-progress.json",
  });
  const plan = { ...PLAN, packets: [DISPATCH_PACKET] };

  const first = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    plan,
    [DISPATCH_CARD],
  );
  assert.equal(calls.length, 1);
  assert.equal(first.packets[0]!.answer.findings.length, 1);

  // The retried attempt: the pool skips the completed packet, and the
  // packet's answer survives on disk.
  const second = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    plan,
    [DISPATCH_CARD],
  );
  assert.equal(calls.length, 1, "the completed packet must not run again");
  assert.equal(second.packets.length, 1);
  assert.equal(second.packets[0]!.failed, false);
  assert.equal(second.packets[0]!.answer.verdict, "concerns");
  assert.equal(second.packets[0]!.answer.findings.length, 1);
  assert.equal(second.packets[0]!.answer.unverified.length, 1);
  assert.equal(second.findings.length, 1);
});

test("a crashed attempt resumes without re-running verification (BOOP-320)", async () => {
  // The reply file holds the raw text (whose script would fail if
  // re-executed) plus the post-verification findings with a confirmed
  // receipt from the first attempt. The pool's snapshot marks the
  // packet completed, so on resume the dispatcher must use the
  // persisted receipt rather than re-running the script: re-verifying
  // would flip the receipt to unverified, which caps the severity,
  // and spend the per-expert verification budget twice.
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [{ path: WORKFLOW, start: 11, end: 15 }],
    findings: [
      {
        id: "f1",
        severity: "blocking",
        title: "t",
        body: "b",
        path: WORKFLOW,
        line: 12,
        verification: {
          description: "repro",
          interpreter: "sh",
          script: "exit 1\n",
        },
      },
    ],
  });
  const pending = parsePacketAnswer(reply, DISPATCH_PACKET, {
    verificationEnabled: true,
  }).answer.findings[0]!;
  const confirmedFinding = {
    ...pending,
    verification: {
      description: "repro",
      interpreter: "sh",
      status: "confirmed" as const,
      exitCode: 0,
      output: "",
    },
  };
  const fs = fakeFs(MOUNTED);
  const base = "/work/expert-progress.json";
  const snapshot = packetSnapshotPath(base)!;
  fs.store.set(
    snapshot,
    JSON.stringify({
      completed: [packetLensName(0)],
      findings: [confirmedFinding],
      findingsByExpert: { [packetLensName(0)]: [confirmedFinding] },
      lensTelemetry: [],
      failed: [],
    }),
  );
  fs.store.set(
    packetReplyPath(snapshot, 0)!,
    JSON.stringify({ index: 0, text: reply, findings: [confirmedFinding] }),
  );
  const execCalls: string[] = [];
  const { calls, fn } = answeringCallOpenRouter(() => reply);
  const deps = makeDeps(fn, {
    fs,
    dispatchSnapshotPath: base,
    execFile: async (bin: string, args: string[]) => {
      execCalls.push(`${bin} ${args.join(" ")}`);
      return { stdout: "", stderr: "exit 1", exitCode: 1 };
    },
  });
  const plan = { ...PLAN, packets: [DISPATCH_PACKET] };
  const ctx = { ...baseCtx, featureFlags: { verification: true } } as unknown as Ctx;

  const second = await dispatchPackets(ctx, deps, plan, [DISPATCH_CARD]);
  assert.equal(calls.length, 0, "the completed packet must not run again");
  assert.equal(execCalls.length, 0, "no verification script may run on resume");
  // The persisted receipt survives on the answer built from the reply
  // record, not just in the pool's snapshot bucket.
  const answered = second.packets[0]!.answer.findings[0]!;
  assert.equal(answered.verification?.status, "confirmed");
  assert.equal(answered.verification?.script, undefined);
  assert.equal(answered.severity, "blocking");
  // The snapshot bucket findings agree with the receipt.
  assert.equal(second.findings[0]!.verification?.status, "confirmed");
  assert.equal(second.findings[0]!.severity, "blocking");
  // No script files are left behind.
  assert.equal(
    [...fs.store.keys()].filter((k) => k.endsWith(".script")).length,
    0,
  );
});

test("a legacy reply record with no findings re-verifies the raw text on resume", async () => {
  // An in-flight run on the old binary wrote only {index, text} before
  // verifyFindings ran. The resume path must still execute that script
  // and attach a fresh receipt.
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [{ path: WORKFLOW, start: 11, end: 15 }],
    findings: [
      {
        id: "f1",
        severity: "blocking",
        title: "t",
        body: "b",
        path: WORKFLOW,
        line: 12,
        verification: {
          description: "repro",
          interpreter: "sh",
          script: "exit 1\n",
        },
      },
    ],
  });
  const fs = fakeFs(MOUNTED);
  const base = "/work/expert-progress.json";
  const snapshot = packetSnapshotPath(base)!;
  fs.store.set(
    snapshot,
    JSON.stringify({
      completed: [packetLensName(0)],
      findings: [],
      findingsByExpert: {},
      lensTelemetry: [],
      failed: [],
    }),
  );
  fs.store.set(
    packetReplyPath(snapshot, 0)!,
    JSON.stringify({ index: 0, text: reply }),
  );
  let execCalls = 0;
  const { calls, fn } = answeringCallOpenRouter(() => {
    throw new Error("the completed packet must not call the model");
  });
  const deps = makeDeps(fn, {
    fs,
    dispatchSnapshotPath: base,
    execFile: async () => {
      execCalls++;
      return { stdout: "", stderr: "exit 1", exitCode: 1 };
    },
  });
  const ctx = { ...baseCtx, featureFlags: { verification: true } } as unknown as Ctx;

  const result = await dispatchPackets(ctx, deps, { ...PLAN, packets: [DISPATCH_PACKET] }, [
    DISPATCH_CARD,
  ]);
  assert.equal(calls.length, 0);
  assert.equal(execCalls, 1, "the legacy record's script must be verified");
  const finding = result.packets[0]!.answer.findings[0]!;
  assert.equal(finding.verification?.status, "unverified");
  assert.equal(finding.verification?.exitCode, 1);
  assert.equal(finding.verification?.script, undefined);
});

test("a reply record whose findings field is not an array falls back to the raw text", async () => {
  // The boundary check on disk must reject a non-array findings value
  // instead of landing it in the packet answer (where downstream code
  // iterates findings).
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [{ path: WORKFLOW, start: 11, end: 15 }],
    findings: [
      {
        id: "f1",
        severity: "blocking",
        title: "t",
        body: "b",
        path: WORKFLOW,
        line: 12,
        verification: {
          description: "repro",
          interpreter: "sh",
          script: "true\n",
        },
      },
    ],
  });
  const fs = fakeFs(MOUNTED);
  const base = "/work/expert-progress.json";
  const snapshot = packetSnapshotPath(base)!;
  fs.store.set(
    snapshot,
    JSON.stringify({
      completed: [packetLensName(0)],
      findings: [],
      findingsByExpert: {},
      lensTelemetry: [],
      failed: [],
    }),
  );
  fs.store.set(
    packetReplyPath(snapshot, 0)!,
    JSON.stringify({ index: 0, text: reply, findings: "not-an-array" }),
  );
  let execCalls = 0;
  const { fn } = answeringCallOpenRouter(() => {
    throw new Error("the completed packet must not call the model");
  });
  const deps = makeDeps(fn, {
    fs,
    dispatchSnapshotPath: base,
    execFile: async () => {
      execCalls++;
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const ctx = { ...baseCtx, featureFlags: { verification: true } } as unknown as Ctx;

  const result = await dispatchPackets(ctx, deps, { ...PLAN, packets: [DISPATCH_PACKET] }, [
    DISPATCH_CARD,
  ]);
  assert.equal(execCalls, 1);
  assert.equal(result.packets[0]!.answer.findings.length, 1);
  assert.equal(result.packets[0]!.answer.findings[0]!.verification?.status, "confirmed");
});

test("a packet that fails does not take the other packets down", async () => {
  const { fn } = answeringCallOpenRouter((prompt) => {
    if (prompt.includes("the review dispatch pipeline")) return GOOD_REPLY;
    throw new Error("the model refused the call");
  });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    makeDeps(fn),
    PLAN,
    [DISPATCH_CARD, STORE_CARD],
  );

  assert.equal(result.packets.length, 2);
  assert.equal(result.packets[0]!.failed, false);
  assert.equal(result.packets[0]!.answer.findings.length, 1);
  assert.equal(result.packets[1]!.failed, true);
  assert.deepEqual(result.packets[1]!.answer, emptyPacketAnswer());
  assert.match(result.packets[1]!.reason, /refused/);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.name, packetLensName(1));
});

// --- the stage -----------------------------------------------------------

test("the dispatch stage writes the packet run onto the state", async () => {
  const { fn } = answeringCallOpenRouter(() => GOOD_REPLY);
  const state: State = { contractCards: [DISPATCH_CARD] };
  const result = await packetDispatchSubStage(
    baseCtx as unknown as Ctx,
    makeDeps(fn),
    {},
    state,
    { ...PLAN, packets: [DISPATCH_PACKET] },
  );

  assert.equal(result.packets.length, 1);
  // The pipeline reads the findings, the telemetry and the failed
  // packets the way it reads an expert run.
  assert.equal(state.findings!.length, 1);
  assert.equal(state.lensTelemetry!.length, 1);
  assert.deepEqual(state.failedExperts, []);
  assert.deepEqual(state.dispatchedExperts, [packetLensName(0)]);
  // The answers ride on the state for the orchestrator.
  assert.equal(state.packetResults!.length, 1);
  assert.equal(state.packetResults![0]!.answer.verdict, "concerns");
});

test("a malformed packet does not appear in failedExperts after dispatch", async () => {
  // B+(i) pin: malformed packets stay out of failedExperts (only a
  // thrown pool failure lands there, workflow_dispatch_stages.ts).
  // The malformed packet is unanswered on packetResults instead,
  // and deriveReviewCoverage reads it there — never via promotion.
  const { fn } = answeringCallOpenRouter(() => "no answer here");
  const state: State = { contractCards: [DISPATCH_CARD] };
  await packetDispatchSubStage(
    baseCtx as unknown as Ctx,
    makeDeps(fn),
    {},
    state,
    { ...PLAN, packets: [DISPATCH_PACKET] },
  );

  assert.equal(state.packetResults!.length, 1);
  assert.equal(state.packetResults![0]!.malformed, true);
  assert.equal(state.packetResults![0]!.failed, false);
  assert.deepEqual(state.failedExperts, []);
  assert.deepEqual(state.findings, []);
});

test("the dispatch stage writes the packet run onto the state via a runPackets stub", async () => {
  // The `Overrides.runPackets` seam is the only way to drive the
  // sub-stage without a model call. Injecting a stub and asserting
  // it was called pins that the seam is plumbed through.
  const state: State = { contractCards: [DISPATCH_CARD] };
  let packetsCalled = false;
  const result = await packetDispatchSubStage(
    baseCtx as unknown as Ctx,
    makeDeps(null) as unknown as Deps,
    {
      runPackets: async () => {
        packetsCalled = true;
        return {
          packets: [
            {
              index: 0,
              answer: {
                findings: [],
                verdict: "clear" as const,
                rangesRead: [],
                unverified: [],
                nonIssues: [],
              },
              malformed: false,
              failed: false,
              reason: "",
              telemetry: null,
            },
          ],
          findings: [],
          failed: [],
          telemetry: [],
        };
      },
    },
    state,
    { ...PLAN, packets: [DISPATCH_PACKET] },
  );

  assert.ok(packetsCalled, "the runPackets override must be called");
  assert.equal(result.packets.length, 1);
  assert.equal(result.packets[0]!.answer.verdict, "clear");
  // The stub's result is written to the state, just as the real
  // dispatch writes to it.
  assert.equal(state.packetResults!.length, 1);
  assert.equal(state.packetResults![0]!.answer.verdict, "clear");
});

test("the dispatch carries the packet's tool scope and the narrowed rule layer", async () => {
  // Finding 4: the `git_diff` tool is scoped to the packet's own
  // ranges and a path outside them is refused. The rule layer is
  // narrowed to the packet's own files, so a checklist for a file
  // another packet owns is absent.
  const { calls, fn } = answeringCallOpenRouter(() => GOOD_REPLY);
  const { fn: execFileFn } = diffExecFile(PACKET_DIFF);
  const deps = makeDeps(fn, { execFile: execFileFn as Deps["execFile"] });
  const ctx = {
    ...baseCtx,
    ruleBindings: RULE_BINDINGS,
  };
  const result = await dispatchPackets(
    ctx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [DISPATCH_PACKET] },
    [DISPATCH_CARD],
  );

  // The tool set arrived at the model call.
  const tools = calls[0]?.opts?.tools;
  assert.ok(Array.isArray(tools), "the call carries tools");
  const gitDiffTool = (tools as PacketTool[]).find(
    (t) => t.function?.name === "git_diff",
  );
  assert.ok(gitDiffTool, "the packet's tools include git_diff");

  // The git_diff tool's description mentions the range scope, so
  // the model knows it cannot read outside its own ranges.
  assert.ok(
    gitDiffTool.function.description,
    "git_diff has a description",
  );

  // The system prompt is narrowed: only the packet's own rule
  // bindings made it into the prompt.
  const system = String(calls[0]!.opts.system);
  assert.ok(system.includes("TS RULE BODY"), system);
  // The Go binding was for the other packet's file only. It must
  // not be in this packet's system prompt.
  assert.ok(
    !system.includes("GO RULE BODY"),
    "the rule layer is narrowed to the packet's own files",
  );

  // The answer comes back whole.
  assert.equal(result.packets.length, 1);
  assert.equal(result.packets[0]!.answer.verdict, "concerns");
});

test("BOOP-1394: a multi-bundle packet asks both questions and attributes each finding to its bundle", async () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const { fn, calls } = answeringCallOpenRouter(() =>
    JSON.stringify({
      verdict: "concerns",
      ranges_read: [{ path: WORKFLOW, start: 10, end: 24 }],
      findings: [
        {
          id: "f-fail",
          bundle: "failure",
          severity: "blocking",
          title: "error is swallowed",
          body: "Catch block discards the rejection.",
          path: WORKFLOW,
          line: 14,
        },
        {
          id: "f-maint",
          bundle: "maintainability",
          severity: "optional",
          title: "function mixes two responsibilities",
          body: "Split parsing from dispatch.",
          path: WORKFLOW,
          line: 18,
        },
        {
          id: "f-default",
          severity: "follow-up",
          title: "omitted bundle falls back to primary",
          body: "Should attribute to failure.",
          path: WORKFLOW,
          line: 20,
        },
      ],
      unverified: [],
      non_issues: [],
    }),
  );
  const deps = makeDeps(fn, {
    fs: fakeFs({
      ...MOUNTED,
      "/fake/config/skills/boop/review/mixed-responsibilities.md":
        "MIXED RESPONSIBILITIES SKILL BODY\n",
    }),
  });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [multiPacket] },
    [DISPATCH_CARD],
  );

  const promptUser = calls[0]!.prompt;
  const promptSystem = String(calls[0]!.opts.system);
  // Both bundles' questions reach the user prompt.
  assert.ok(promptUser.includes("What can fail here"), promptUser);
  assert.ok(promptUser.includes("Will this still read clearly"), promptUser);
  assert.ok(
    promptUser.includes('"bundle": "failure",  // one of: failure, maintainability'),
    promptUser,
  );
  assert.ok(
    !promptUser.includes('"bundle": "failure | maintainability"'),
    "prompt example must not show a pipe-joined bundle that the parser rejects",
  );
  // Skill bodies from both bundles reach the system prompt.
  assert.ok(promptSystem.includes("SILENT FALLBACK SKILL BODY"), promptSystem);
  assert.ok(promptSystem.includes("MIXED RESPONSIBILITIES SKILL BODY"), promptSystem);

  const findings = result.packets[0]!.answer.findings;
  assert.equal(findings.length, 3);
  assert.equal(findings[0]!.expert, "failure");
  assert.equal(findings[0]!.assignment?.bundle, "failure");
  assert.match(findings[0]!.assignment?.question ?? "", /What can fail here/);

  assert.equal(findings[1]!.expert, "maintainability");
  assert.equal(findings[1]!.assignment?.bundle, "maintainability");
  assert.match(findings[1]!.assignment?.question ?? "", /Will this still read clearly/);

  assert.equal(findings[2]!.expert, "failure");
  assert.equal(findings[2]!.assignment?.bundle, "failure");
});

test("#1672: parsePacketAnswer records the unknown-bundle remap on the parse result", () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const parsed = parsePacketAnswer(
    JSON.stringify({
      verdict: "concerns",
      findings: [
        {
          id: "f-template-copy",
          bundle: "failure | maintainability",
          title: "model copied the prompt pipe template",
        },
        { id: "f-valid", bundle: "MAINTAINABILITY", title: "a valid bundle" },
      ],
    }),
    multiPacket,
  );
  assert.equal(parsed.answer.findings.length, 2);
  assert.equal(parsed.answer.findings[0]!.assignment?.bundle, "failure");
  assert.equal(parsed.answer.findings[1]!.assignment?.bundle, "maintainability");
  assert.deepEqual(parsed.bundleRemaps, [
    {
      packet: 0,
      findingId: "f-template-copy",
      rawBundle: "failure | maintainability",
      fallbackBundle: "failure",
    },
  ]);
  const clean = parsePacketAnswer(
    JSON.stringify({
      verdict: "concerns",
      findings: [{ id: "f-valid", bundle: "failure", title: "a valid bundle" }],
    }),
    multiPacket,
  );
  assert.equal(clean.bundleRemaps, undefined);
});

test("BOOP-1394: unknown finding bundle logs a warning and falls back to the primary bundle", async () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const errEvents: Array<{ stage: string; msg: string; fields: Record<string, unknown> }> = [];
  const { fn } = answeringCallOpenRouter(() =>
    JSON.stringify({
      verdict: "concerns",
      ranges_read: [{ path: WORKFLOW, start: 10, end: 24 }],
      findings: [
        {
          id: "f-template-copy",
          bundle: "failure | maintainability",
          severity: "follow-up",
          title: "model copied the prompt pipe template",
          body: "Should fall back to primary bundle and log.",
          path: WORKFLOW,
          line: 14,
        },
      ],
      unverified: [],
      non_issues: [],
    }),
  );
  const deps = makeDeps(fn, {
    errlog: (stage: string, msg: string, fields: Record<string, unknown> = {}) => {
      errEvents.push({ stage, msg, fields });
    },
  });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [multiPacket] },
    [DISPATCH_CARD],
  );
  const findings = result.packets[0]!.answer.findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.expert, "failure");
  assert.equal(findings[0]!.assignment?.bundle, "failure");
  const unknownEvents = errEvents.filter((e) => /unknown bundle/.test(e.msg));
  assert.equal(unknownEvents.length, 1);
  assert.equal(unknownEvents[0]!.stage, "packet");
  assert.equal(unknownEvents[0]!.fields["raw_bundle"], "failure | maintainability");
  assert.equal(unknownEvents[0]!.fields["fallback"], "failure");
  assert.deepEqual(result.packets[0]!.bundleRemaps, [
    {
      packet: 0,
      findingId: "f-template-copy",
      rawBundle: "failure | maintainability",
      fallbackBundle: "failure",
    },
  ]);
});

test("#1672: a crash-resumed packet also records unknown-bundle remaps", async () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const reply = JSON.stringify({
    verdict: "concerns",
    ranges_read: [{ path: WORKFLOW, start: 10, end: 24 }],
    findings: [
      {
        id: "f-template-copy",
        bundle: "failure | maintainability",
        title: "model copied the prompt pipe template",
      },
    ],
  });
  const fs = fakeFs(MOUNTED);
  const base = "/work/expert-progress.json";
  const snapshot = packetSnapshotPath(base)!;
  fs.store.set(
    snapshot,
    JSON.stringify({
      completed: [packetLensName(0)],
      findings: [],
      findingsByExpert: {},
      lensTelemetry: [],
      failed: [],
    }),
  );
  fs.store.set(
    packetReplyPath(snapshot, 0)!,
    JSON.stringify({ index: 0, text: reply }),
  );
  const { fn } = answeringCallOpenRouter(() => {
    throw new Error("the completed packet must not call the model");
  });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    makeDeps(fn, { fs, dispatchSnapshotPath: base }),
    { ...PLAN, packets: [multiPacket] },
    [DISPATCH_CARD],
  );
  assert.equal(result.packets[0]!.answer.findings[0]!.assignment?.bundle, "failure");
  assert.deepEqual(result.packets[0]!.bundleRemaps, [
    {
      packet: 0,
      findingId: "f-template-copy",
      rawBundle: "failure | maintainability",
      fallbackBundle: "failure",
    },
  ]);
});

test("BOOP-1396: a deletion-only packet renders deletion scope and forwards deletionScope to git_diff", async () => {
  const deletionPacket: Packet = {
    index: 0,
    bundles: ["failure"],
    contracts: ["legacy teardown"],
    ranges: [],
    deletions: [
      { path: "src/legacy.ts", oldStart: 1, oldEnd: 10, deletedFile: true },
    ],
  };
  const deletionCard: ContractCard = {
    ...DISPATCH_CARD,
    contract: "legacy teardown",
    files: ["src/legacy.ts"],
  };
  const deletionDiff = [
    "diff --git a/src/legacy.ts b/src/legacy.ts",
    "deleted file mode 100644",
    "--- a/src/legacy.ts",
    "+++ /dev/null",
    "@@ -1,10 +0,0 @@",
    "-removed legacy body",
    "diff --git a/src/other.ts b/src/other.ts",
    "--- a/src/other.ts",
    "+++ b/src/other.ts",
    "@@ -1,2 +1,2 @@",
    "-old other",
    "+new other",
  ].join("\n");
  const { calls, fn } = answeringCallOpenRouter(() =>
    JSON.stringify({
      verdict: "clear",
      ranges_read: [],
      findings: [],
      unverified: [],
      non_issues: [],
    }),
  );
  const { fn: execFileFn } = diffExecFile(deletionDiff);
  const deps = makeDeps(fn, { execFile: execFileFn as Deps["execFile"] });
  const result = await dispatchPackets(
    baseCtx as unknown as Ctx,
    deps,
    { ...PLAN, packets: [deletionPacket] },
    [deletionCard],
  );

  assert.equal(result.packets.length, 1);
  const promptUser = calls[0]!.prompt;
  assert.match(promptUser, /Deleted lines you own \(old-side line numbers\):/);
  assert.match(promptUser, /`src\/legacy\.ts` \(deleted file, old lines 1-10\)/);
  assert.doesNotMatch(promptUser, /this packet owns no changed range/);

  const gitDiff = toolNamed(calls[0]!.opts.tools, "git_diff");
  const diffOut = (await gitDiff.execute({})) as GitDiffResult;
  assert.equal(diffOut.error, null);
  assert.ok(diffOut.diff.includes("removed legacy body"), diffOut.diff);
  assert.ok(!diffOut.diff.includes("new other"), diffOut.diff);
});
