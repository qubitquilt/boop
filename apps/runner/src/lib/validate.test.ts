import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildValidatePrompt,
  parseVerdicts,
  defaultValidateFindings,
  applyVerdicts,
  VALIDATOR_FALLBACK_REASON,
} from "./validate.ts";
import type { Finding, FindingVerdict } from "../types.ts";

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "F-1",
    expert: "error-handling",
    severity: "follow-up",
    title: "Unguarded parse",
    body: "This JSON.parse call can throw on malformed input from the API.",
    ...over,
  };
}

// --- buildValidatePrompt -------------------------------------------------

test("buildValidatePrompt lists every finding id and the verdict vocabulary", () => {
  const prompt = buildValidatePrompt([
    finding({ id: "A-1" }),
    finding({ id: "B-2", severity: "blocking" }),
  ]);
  assert.ok(prompt.includes("A-1"));
  assert.ok(prompt.includes("B-2"));
  assert.match(prompt, /confirmed \| rejected \| revised/);
  assert.match(prompt, /"verdicts"/);
});

test("buildValidatePrompt truncates oversized bodies and caps the finding count", () => {
  const big = "x".repeat(10_000);
  const findings = Array.from({ length: 60 }, (_, i) =>
    finding({ id: `F-${i}`, body: big }),
  );
  const prompt = buildValidatePrompt(findings);
  assert.ok(prompt.length < 500_000, "prompt should stay bounded");
  for (let i = 40; i < 60; i++) {
    assert.ok(!prompt.includes(`F-${i}\n`), `finding F-${i} should be capped`);
  }
});

// --- parseVerdicts -------------------------------------------------------

test("parseVerdicts accepts a well-formed verdict object", () => {
  const verdicts = parseVerdicts(
    JSON.stringify({
      verdicts: [
        { id: "F-1", verdict: "confirmed", reason: "real bug" },
        { id: "F-2", verdict: "rejected", reason: "misread the diff" },
        { id: "F-3", verdict: "revised", severity: "info", reason: "downgraded" },
      ],
    }),
  );
  assert.equal(verdicts.length, 3);
  assert.equal(verdicts[0].verdict, "confirmed");
  assert.equal(verdicts[1].verdict, "rejected");
  assert.equal(verdicts[2].verdict, "revised");
  assert.equal(verdicts[2].severity, "info");
});

test("parseVerdicts drops invalid verdict shapes", () => {
  assert.deepEqual(
    parseVerdicts(
      JSON.stringify({
        verdicts: [
          null,
          { verdict: "confirmed" }, // no id
          { id: "X", verdict: "maybe" }, // bad verdict
          { id: "Y", verdict: "revised" }, // revised without severity
          { id: "Z", verdict: "rejected", reason: 42 },
        ],
      }),
    ).map((v) => v.id),
    ["Z"],
  );
});

test("parseVerdicts returns [] on garbage input", () => {
  assert.deepEqual(parseVerdicts("not json at all"), []);
  assert.deepEqual(parseVerdicts(""), []);
  assert.deepEqual(parseVerdicts('{"verdicts": "nope"}'), []);
});

// --- applyVerdicts -------------------------------------------------------

test("applyVerdicts keeps confirmed, moves rejected, folds revised severity", () => {
  const findings = [
    finding({ id: "A", severity: "blocking" }),
    finding({ id: "B", severity: "blocking" }),
    finding({ id: "C", severity: "follow-up" }),
  ];
  const verdicts: FindingVerdict[] = [
    { id: "A", verdict: "confirmed" },
    { id: "B", verdict: "rejected", reason: "works as intended" },
    { id: "C", verdict: "revised", severity: "info", reason: "cosmetic" },
  ];
  const result = applyVerdicts(findings, verdicts);
  assert.deepEqual(result.kept.map((f) => f.id), ["A", "C"]);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].rejected_reason ?? "", /validator: works as intended/);
  assert.equal(result.revised, 1);
  const revised = result.kept.find((f) => f.id === "C");
  assert.equal(revised?.severity, "info");
  assert.match(revised?.body ?? "", /severity revised by challenge pass: follow-up → info/);
});

test("applyVerdicts passes findings through when no verdict matches", () => {
  const findings = [finding({ id: "A" }), finding({ id: "B" })];
  const result = applyVerdicts(findings, []);
  assert.equal(result.kept.length, 2);
  assert.equal(result.rejected.length, 0);
  assert.equal(result.revised, 0);
});

test("applyVerdicts tolerates null/undefined findings in the input", () => {
  const result = applyVerdicts(
    [null as unknown as Finding, finding({ id: "A" })],
    [{ id: "A", verdict: "rejected", reason: "nope" }],
  );
  assert.equal(result.kept.length, 0);
  assert.equal(result.rejected.length, 1);
});

test("applyVerdicts replaces a previous revision annotation instead of appending (BOOP-320)", () => {
  // canon#5: the validator revised the same finding in
  // consecutive passes and the body accumulated a second
  // "(severity revised by challenge pass: …)" block — new text
  // the loop's no-change check read as progress. The annotation
  // must overwrite the previous one.
  const alreadyRevised = finding({
    id: "C",
    severity: "follow-up",
    body:
      "This JSON.parse call can throw on malformed input from the API.\n\n" +
      "(severity revised by challenge pass: blocking → follow-up — inflated)",
  });
  const result = applyVerdicts(
    [alreadyRevised],
    [{ id: "C", verdict: "revised", severity: "optional", reason: "cosmetic" }],
  );
  assert.equal(result.revised, 1);
  const body = result.kept[0].body;
  const annotations = body.match(/\(severity revised by challenge pass:/g) || [];
  assert.equal(annotations.length, 1, `expected exactly one annotation, got ${annotations.length}: ${body}`);
  // The surviving annotation describes the LATEST revision.
  assert.match(body, /follow-up → optional/);
  assert.doesNotMatch(body, /blocking → follow-up/);
  // The prose body is intact (the strip must not eat it).
  assert.match(body, /^This JSON\.parse call can throw/);
});

test("applyVerdicts re-revising to the same severity is not a revision (BOOP-320)", () => {
  // After pass 1 folds optional → follow-up, a pass-2 verdict
  // of "revised → follow-up" applied to the already-revised
  // finding changes nothing: it must not count as `revised`
  // (the loop reads a zero-revision pass as "no change").
  const revised = finding({
    id: "C",
    severity: "follow-up",
    body: "This JSON.parse call can throw.\n\n(severity revised by challenge pass: optional → follow-up — inflated)",
  });
  const result = applyVerdicts(
    [revised],
    [{ id: "C", verdict: "revised", severity: "follow-up", reason: "still inflated" }],
  );
  assert.equal(result.revised, 0);
  const body = result.kept[0].body;
  const annotations = body.match(/\(severity revised by challenge pass:/g) || [];
  assert.equal(annotations.length, 1, "the original annotation survives unchanged");
});

// --- defaultValidateFindings ---------------------------------------------

function baseCtx() {
  return {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: 1,
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    openrouterModel: "test-model",
  };
}

test("defaultValidateFindings confirms everything when the LLM call fails (fail-forward)", async () => {
  const findings = [finding({ id: "A" }), finding({ id: "B" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    callOpenRouter: async () => {
      throw new Error("503 upstream");
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 2);
  for (const v of verdicts) {
    assert.equal(v.verdict, "confirmed");
    assert.equal(v.reason, VALIDATOR_FALLBACK_REASON);
  }
});

test("defaultValidateFindings confirms everything on an empty or unparseable reply", async () => {
  const findings = [finding({ id: "A" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    callOpenRouter: async () => ({ text: "  " }),
  };
  let verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].verdict, "confirmed");

  deps.callOpenRouter = async () => ({ text: "I refuse to answer in JSON" });
  verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].verdict, "confirmed");
});

test("defaultValidateFindings rejects findings whose path is not in the diff without an LLM call", async () => {
  const findings = [
    finding({ id: "A", path: "src/in-diff.ts" }),
    finding({ id: "B", path: "src/not-in-diff.ts" }),
  ];
  let llmCalled = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    paths: { repoDir: "/work/repo" },
    execFile: async (_bin: string, args: string[]) => {
      if (args[0] !== "diff" || args[1] !== "--name-only") {
        throw new Error(`unexpected call: ${args.join(" ")}`);
      }
      return { stdout: "src/in-diff.ts\nsrc/other.ts\n" };
    },
    callOpenRouter: async () => {
      llmCalled += 1;
      return {
        text: JSON.stringify({ verdicts: [{ id: "A", verdict: "confirmed", reason: "ok" }] }),
      };
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(llmCalled, 1, "only the surviving finding goes to the LLM");
  const b = verdicts.find((v) => v.id === "B");
  assert.equal(b?.verdict, "rejected");
  assert.match(b?.reason ?? "", /path not in diff/);
  const a = verdicts.find((v) => v.id === "A");
  assert.equal(a?.verdict, "confirmed");
});

test("defaultValidateFindings defaults skipped ids to confirmed", async () => {
  const findings = [finding({ id: "A" }), finding({ id: "B" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    callOpenRouter: async () => ({
      text: JSON.stringify({
        verdicts: [{ id: "A", verdict: "rejected", reason: "hallucination" }],
      }),
    }),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  const b = verdicts.find((v) => v.id === "B");
  assert.equal(b?.verdict, "confirmed");
  assert.equal(b?.reason, VALIDATOR_FALLBACK_REASON);
});

test("defaultValidateFindings returns [] for an empty findings list", async () => {
  const verdicts = await defaultValidateFindings([], baseCtx(), { log: () => {} });
  assert.deepEqual(verdicts, []);
});

// --- BOOP-316: validator evidence feed + rationale recording -------------

test("buildValidatePrompt appends expert stream digests when evidence is given", () => {
  const prompt = buildValidatePrompt([finding()], {
    "error-handling": "# error-handling — stream summary\n\n### `go test` — 401ms",
  });
  assert.match(prompt, /Expert verification evidence/);
  assert.match(prompt, /### error-handling/);
  assert.match(prompt, /`go test` — 401ms/);
  // No evidence → the section is omitted entirely (pre-BOOP-316 shape).
  const bare = buildValidatePrompt([finding()]);
  assert.equal(bare.includes("Expert verification evidence"), false);
});

test("applyVerdicts records validatorReason on confirmed findings, never the fallback", () => {
  const f1 = finding({ id: "F-1" });
  const f2 = finding({ id: "F-2" });
  const f3 = finding({ id: "F-3" });
  const out = applyVerdicts([f1, f2, f3], [
    { id: "F-1", verdict: "confirmed", reason: "matches the guard's own test at line 88" },
    { id: "F-2", verdict: "confirmed", reason: VALIDATOR_FALLBACK_REASON },
    { id: "F-3", verdict: "confirmed" },
  ]);
  const byId = new Map(out.kept.map((f) => [f.id, f]));
  assert.equal(byId.get("F-1")?.validatorReason, "matches the guard's own test at line 88");
  assert.equal(byId.get("F-2")?.validatorReason, undefined, "fallback reason must not be recorded");
  assert.equal(byId.get("F-3")?.validatorReason, undefined, "no reason → no field");
});

test("applyVerdicts stamps validatorReason on revised findings alongside the body note", () => {
  const out = applyVerdicts([finding({ id: "F-1", severity: "blocking" })], [
    { id: "F-1", verdict: "revised", severity: "follow-up", reason: "CLI exit code, not a merge gate" },
  ]);
  assert.equal(out.revised, 1);
  assert.equal(out.kept[0]?.validatorReason, "CLI exit code, not a merge gate");
  assert.match(out.kept[0]?.body || "", /severity revised by challenge pass/);
});

test("defaultValidateFindings includes expert digests from deps.streamsDir in the challenge prompt", async () => {
  // Wire the streams dep the same way the runtime does (BOOP-315)
  // and capture the prompt the fake callModel receives.
  const prompts: string[] = [];
  const deps = {
    env: { OPENROUTER_API_KEY: "k" } as { OPENROUTER_API_KEY: string },
    log: () => {},
    errlog: () => {},
    callOpenRouter: async (prompt: string) => {
      prompts.push(prompt);
      return { text: JSON.stringify({ verdicts: [] }), usage: {}, model: "m", durationMs: 1, stepCount: 1 };
    },
    streamsDir: "/tmp/boop-streams-test",
    runId: "run-1",
    fs: {
      readFile: async (p: string) => {
        if (p === "/tmp/boop-streams-test/error-handling/error-handling.summary.md") {
          return "### `run_command` — 120ms\n- args: ```{\"command\": \"go test ./...\"}```";
        }
        throw new Error("ENOENT");
      },
    },
  };
  await defaultValidateFindings([finding()], { openrouterModel: "m" } as never, deps as never);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Expert verification evidence/);
  assert.match(prompts[0], /go test \.\/\.\.\./);
});

test("defaultValidateFindings skips the evidence section silently when digests are missing", async () => {
  const prompts: string[] = [];
  const deps = {
    env: { OPENROUTER_API_KEY: "k" } as { OPENROUTER_API_KEY: string },
    log: () => {},
    errlog: () => {},
    callOpenRouter: async (prompt: string) => {
      prompts.push(prompt);
      return { text: JSON.stringify({ verdicts: [] }), usage: {}, model: "m", durationMs: 1, stepCount: 1 };
    },
    streamsDir: "/tmp/boop-streams-test",
    runId: "run-1",
    fs: { readFile: async () => { throw new Error("ENOENT"); } },
  };
  await defaultValidateFindings([finding()], { openrouterModel: "m" } as never, deps as never);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].includes("Expert verification evidence"), false);
});
