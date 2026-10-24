// BOOP-95: the retrospective analyzer.
//
// The analyzer is a pure function over `RetroEvidence`, so every test here
// mocks the one seam it has — `callOpenRouter` — and asserts on the shape of
// what comes back. No network, no fs, no database.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  analyzeRun as analyze,
  type RetroCallFn,
} from "./analyze.ts";
import {
  buildRetroEvidenceFromBundle,
  type RetroEvidence,
} from "./evidence.ts";

const RUBRIC = "rubric body";

const ENV = { OPENROUTER_API_KEY: "test" };

/** A packet with one posted finding, one rejected finding, and no artifacts —
 *  the minimal shape pass 3 needs to run. */
function evidence(overrides: Partial<RetroEvidence> = {}): RetroEvidence {
  return {
    run: {
      id: "run-1",
      tenantId: "t1",
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      headSha: "abcdef1234567890",
      reviewNumber: 7,
      status: "succeeded",
      durationMs: 125_000,
      startedAt: "2026-09-17T20:00:00Z",
      endedAt: "2026-09-17T20:02:05Z",
    },
    findings: [
      {
        id: "B-1",
        expert: "correctness",
        severity: "blocking",
        title: "Null deref in selector",
        body: "The GPU-pick path reads selectionMode without a guard.",
        path: "src/selector.ts",
        line: 216,
      },
      {
        id: "B-2",
        expert: "testing",
        severity: "follow-up",
        title: "Missing test",
        body: "short",
        rejected_reason: "no path:line",
        reject_stage: "kill_filter.no_anchor",
      },
    ],
    reactions: [],
    feedback: [],
    telemetry: null,
    lensTelemetry: [],
    stages: [],
    artifacts: [],
    priorFindings: [],
    fetchFailures: {},
    ...overrides,
  };
}

/** Collects the stages each pass called so we can assert pass 3 is skipped. */
function stubCall(responses: Record<string, string>): {
  call: RetroCallFn;
  stages: string[];
} {
  const stages: string[] = [];
  const call: RetroCallFn = async (prompt, deps) => {
    stages.push(deps.stage);
    const reply = responses[deps.stage];
    if (reply === undefined) throw new Error(`unexpected call: ${deps.stage}`);
    return {
      text: reply,
      usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.012 },
    };
  };
  return { call, stages };
}

describe("analyzeRun — parse tolerance", () => {
  test("safeJsonParse on a fenced reply", async () => {
    const { call } = stubCall({
      "retro:verdict": '```json\n{"verdicts":[{"id":"B-1","verdict":"true_positive","rationale":"real"}]}\n```',
      "retro:autopsy": '```json\n{"notes":{"narrate":"fell back"}}\n```',
      "retro:synthesis":
        '```json\n{"observations":[{"subsystem":"kill_filter","signature":"kill-filter.no-anchor","severity":"high","claim":"9 of 34 unanchored","evidence":["findings:rejected_reason=no path:line"],"suggested_change":"Front-run the anchor gate"}]}\n```',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.strictEqual(out.verdicts.length, 1);
    assert.strictEqual(out.verdicts[0]?.id, "B-1");
    assert.strictEqual(out.notes.narrate, "fell back");
    assert.strictEqual(out.observations.length, 1);
  });

  test("safeJsonParse on a prose-prefixed reply", async () => {
    const { call } = stubCall({
      "retro:verdict":
        'I reviewed the findings.\n\n```json\n{"verdicts":[{"id":"B-1","verdict":"false_positive","rationale":"guarded upstream"}]}\n```\n\nThat is my assessment.',
      "retro:autopsy": "Looking at the stages, I see: {}",
      "retro:synthesis": 'Here is what I found:\n{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.strictEqual(out.verdicts[0]?.verdict, "false_positive");
  });

  test("a truncated reply degrades the pass, not the run", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[{"id":"B-1","verdi',
      "retro:autopsy": '{"notes":{"kill_filter":"',
      "retro:synthesis": '{"observations":[{"subsystem":"kill_filter",',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.deepStrictEqual(out.verdicts, []);
    assert.deepStrictEqual(out.observations, []);
    // The deterministic autopsy still lands even when both passes were junk.
    assert.ok(out.notes.kill_filter_deaths.includes("kill_filter.no_anchor=1"));
  });

  test("a throwing pass is skipped and the rest still run", async () => {
    const stages: string[] = [];
    const call: RetroCallFn = async (_p, deps) => {
      stages.push(deps.stage);
      if (deps.stage === "retro:verdict") throw new Error("network");
      if (deps.stage === "retro:autopsy") {
        return { text: '{"notes":{}}', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      }
      return {
        text: '{"observations":[]}',
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      };
    };
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.deepStrictEqual(stages, ["retro:verdict", "retro:autopsy", "retro:synthesis"]);
    assert.deepStrictEqual(out.verdicts, []);
  });
});

describe("analyzeRun — pass structure", () => {
  test("pass 3 is skipped on a run with no findings", async () => {
    const { call, stages } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{"narrate":"ok"}}',
    });
    const out = await analyze(
      evidence({ findings: [] }),
      { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC },
    );
    assert.deepStrictEqual(stages, ["retro:verdict", "retro:autopsy"]);
    assert.deepStrictEqual(out.observations, []);
    // A clean review still gets its autopsy — that is where silent
    // degradation lives.
    assert.strictEqual(out.notes.narrate, "ok");
  });

  test("pass 3 runs when at least one finding was emitted", async () => {
    const { call, stages } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.ok(stages.includes("retro:synthesis"));
  });

  test("cost accumulates across passes", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.strictEqual(out.cost.calls, 3);
    assert.strictEqual(out.cost.inputTokens, 3000);
    assert.ok(Math.abs(out.cost.costUsd - 0.036) < Math.pow(10, -6) / 2);
  });

  test("no repo tools are requested — the calls carry only a system prompt", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const call: RetroCallFn = async (_p, deps) => {
      seen.push(deps as unknown as Record<string, unknown>);
      return { text: "{}", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    };
    await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.ok(seen.length > 0);
    for (const deps of seen) {
      assert.strictEqual(deps.tools, undefined);
      assert.strictEqual(deps.system, RUBRIC);
      assert.deepStrictEqual(deps.reasoning, { effort: "low", exclude: true });
    }
  });
});

describe("analyzeRun — observation validation", () => {
  test("an observation with an empty evidence[] is rejected", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": JSON.stringify({
        observations: [
          {
            subsystem: "kill_filter",
            signature: "kill-filter.over-reject.no-anchor",
            severity: "high",
            claim: "nine findings died unanchored",
            evidence: [],
            suggested_change: "Front-run the anchor gate",
          },
          {
            subsystem: "kill_filter",
            signature: "kill-filter.cited",
            severity: "high",
            claim: "cited",
            evidence: ["findings:rejected_reason=no path:line"],
            suggested_change: "Front-run the anchor gate",
          },
        ],
      }),
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.strictEqual(out.observations.length, 1);
    assert.strictEqual(out.observations[0]?.signature, "kill-filter.cited");
  });

  test("an unknown subsystem, severity, or non-slug signature is rejected", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": JSON.stringify({
        observations: [
          { subsystem: "not_a_subsystem", signature: "a.b", severity: "high", claim: "c", evidence: ["x=1"], suggested_change: "d" },
          { subsystem: "kill_filter", signature: "a.b", severity: "critical", claim: "c", evidence: ["x=1"], suggested_change: "d" },
          { subsystem: "kill_filter", signature: "Prose Signature!", severity: "high", claim: "c", evidence: ["x=1"], suggested_change: "d" },
          { subsystem: "narrate", signature: "narrate.framing", severity: "low", claim: "c", evidence: ["summary.json"], suggested_change: "d" },
        ],
      }),
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.deepStrictEqual(out.observations.map((o) => o.signature), ["narrate.framing"]);
  });

  test("verdicts for unknown finding ids are dropped", async () => {
    const { call } = stubCall({
      "retro:verdict": JSON.stringify({
        verdicts: [
          { id: "B-1", verdict: "true_positive", rationale: "ok" },
          { id: "B-999", verdict: "true_positive", rationale: "hallucinated id" },
          { id: "B-2", verdict: "not_a_verdict", rationale: "bad enum" },
        ],
      }),
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.deepStrictEqual(out.verdicts.map((v) => v.id), ["B-1"]);
  });
});

describe("analyzeRun — deterministic autopsy", () => {
  test("kill-filter deaths are bucketed by reject_stage", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(
      evidence({
        findings: [
          { id: "B-1", expert: "e", severity: "follow-up", title: "t", body: "b", rejected_reason: "no path:line", reject_stage: "kill_filter.no_anchor" },
          { id: "B-2", expert: "e", severity: "follow-up", title: "t", body: "b", rejected_reason: "no path:line", reject_stage: "kill_filter.no_anchor" },
          { id: "B-3", expert: "e", severity: "follow-up", title: "t", body: "b", rejected_reason: "validator: weak", reject_stage: "validator.rejected" },
        ],
      }),
      { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC },
    );
    assert.strictEqual(out.notes.kill_filter_deaths, "kill_filter.no_anchor=2, validator.rejected=1");
    assert.ok(out.notes.unanchored_rejections.includes("2 of 3"));
  });

  test("the validator-unavailable share is computed, not asked for", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(
      evidence({
        findings: [
          { id: "B-1", expert: "e", severity: "blocking", title: "t", body: "b", validator_verdict: "confirmed", validator_reason: "clear" },
          { id: "B-2", expert: "e", severity: "follow-up", title: "t", body: "b", validator_verdict: "unavailable" },
        ],
      }),
      { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC },
    );
    assert.strictEqual(out.notes.validator_unavailable_share, "1/2");
  });

  test("a model's note cannot overwrite a computed fact", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{"kill_filter_deaths":"none at all"}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    assert.strictEqual(out.notes.kill_filter_deaths, "none at all");
    assert.strictEqual(out.notes.validator_unavailable_share, "2/2");
  });

  test("artifact upload gaps are reported from missingStages", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(
      evidence({
        artifacts: [
          { name: "a.json", kind: "prompt", body: "{}", bytes: 2, truncated: false, missingStages: ["narrate", "experts"] },
        ],
      }),
      { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC },
    );
    assert.strictEqual(out.notes.artifact_upload_gaps, "no prompt artifact for stages: narrate, experts");
  });

  test("fetch failures are visible to the analyzer", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(
      evidence({ fetchFailures: { "reactions": "404" } }),
      { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC },
    );
    assert.ok(out.notes.fetch_failures.includes("reactions"));
  });
});

describe("buildRetroEvidenceFromBundle", () => {
  test("builds a packet from a fixture bundle, tolerating missing files", async () => {
    // findings.json models what writeArtifact actually emits — the whole
    // emitted ledger as { posted, rejected }. The reader originally
    // expected a flat array plus a rejected array inside kill-filter.json,
    // a shape no writer version ever produced, and threw on every real
    // bundle (BOOP-429 review Q1). kill-filter.json is aggregate counts
    // only, so the fixture omits it.
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({
        posted: [
          { id: "B-1", expert: "correctness", severity: "blocking", title: "t", body: "b", path: "a.ts", line: 4 },
        ],
        rejected: [
          { id: "B-2", expert: "testing", severity: "follow-up", title: "t2", body: "x", rejected_reason: "no path:line" },
        ],
      }),
      "telemetry.json": JSON.stringify({ model: "m", costUsd: 0.5, inputTokens: 1, outputTokens: 2 }),
      "lens-telemetry.json": JSON.stringify([{ lens: "correctness", model: "m", costUsd: 0.25 }]),
      "stages.json": JSON.stringify([{ stage: "clone", duration_ms: 1200 }, { stage: "narrate", duration_ms: 800 }]),
      "prior-findings.json": JSON.stringify({
        findings: [
          { finding_id: "OLD-1", status: "fixed", rationale: "file removed at HEAD" },
          { finding_id: "OLD-2", status: "nonsense" },
        ],
        summary: { total: 2, fixed: 1 },
      }),
      "artifact-index.json": JSON.stringify({
        entries: [
          { name: "diff/a.diff", kind: "diff", stage: "fetch" },
          { name: "prompt/claude.json", kind: "prompt", stage: "narrate" },
        ],
      }),
      "diff/a.diff": "--- a/a.ts\n+++ b/a.ts",
      "prompt/claude.json": "hello",
      // findings.json was requested above; a missing one is not an error.
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { id: "r1", owner: "acme", repo: "widgets", pr: 42, headSha: "abc1234" },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );

    assert.strictEqual(ev.run.owner, "acme");
    assert.deepStrictEqual(ev.findings.map((f) => f.id), ["B-1", "B-2"]);
    assert.strictEqual(ev.findings[1]?.rejected_reason, "no path:line");
    assert.strictEqual(ev.telemetry?.costUsd, 0.5);
    assert.strictEqual(ev.lensTelemetry.length, 1);
    assert.strictEqual(ev.stages.length, 2);
    assert.deepStrictEqual(ev.priorFindings, [{ finding_id: "OLD-1", status: "fixed", rationale: "file removed at HEAD" }]);
    assert.deepStrictEqual(ev.artifacts.map((a) => a.name).sort(), ["diff/a.diff", "prompt/claude.json"]);
  });

  test("a missing file is recorded, not thrown", async () => {
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async () => {
        throw new Error("ENOENT");
      },
    );
    assert.deepStrictEqual(ev.findings, []);
    assert.ok(Object.keys(ev.fetchFailures).length > 0);
  });

  test("an unreadable file does not lose the whole packet", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({ posted: [{ id: "B-1", expert: "e", severity: "blocking", title: "t", body: "b" }], rejected: [] }),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.strictEqual(ev.findings.length, 1);
    assert.ok(ev.fetchFailures["telemetry.json"].includes("ENOENT"));
  });

  test("missingStages names stages the run recorded but never captured", async () => {
    const files: Record<string, string> = {
      "stages.json": JSON.stringify([{ stage: "clone" }, { stage: "narrate" }, { stage: "summary_post" }]),
      "artifact-index.json": JSON.stringify({
        entries: [{ name: "prompt/claude.json", kind: "prompt", stage: "narrate" }],
      }),
      "prompt/claude.json": "x",
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    // clone and summary_post have no prompt artifact: a failed upload, not a
    // stage that did not run. The analyzer must be able to tell the two.
    assert.deepStrictEqual(ev.artifacts[0]?.missingStages.sort(), ["clone", "summary_post"]);
  });

  test("artifact bodies are capped and flagged", async () => {
    const big = "x".repeat(20_000);
    const files: Record<string, string> = {
      "artifact-index.json": JSON.stringify({ entries: [{ name: "prompt/big.json", kind: "prompt", stage: "e", bytes: 20_000 }] }),
      "prompt/big.json": big,
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.strictEqual(ev.artifacts[0]?.truncated, true);
    assert.strictEqual(ev.artifacts[0]?.bytes, 20_000);
    assert.strictEqual(ev.artifacts[0]?.body.length, 8_000);
  });

  test("validator columns survive when present (BOOP-96/BOOP-91)", async () => {
    // Both validator fields serialize camelCase (they are Finding keys);
    // the packet keeps the receiver-compatible snake_case names the online
    // fetch path delivers. The rejected entry models the validator-rejected
    // case so the verdict survives on both sides of the ledger.
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({
        posted: [
          {
            id: "B-1",
            expert: "e",
            severity: "blocking",
            title: "t",
            body: "b",
            validatorReason: "confirmed by the caller",
            validatorVerdict: "confirmed",
          },
        ],
        rejected: [
          {
            id: "B-2",
            expert: "e",
            severity: "follow-up",
            title: "t",
            body: "b",
            rejected_reason: "path not in diff",
            reject_stage: "validator.not_in_diff",
            validatorVerdict: "rejected",
          },
        ],
      }),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.strictEqual(ev.findings[0]?.validator_reason, "confirmed by the caller");
    assert.strictEqual(ev.findings[0]?.validator_verdict, "confirmed");
    assert.strictEqual(ev.findings[1]?.validator_verdict, "rejected");
    assert.strictEqual(ev.findings[1]?.reject_stage, "validator.not_in_diff");
  });
  test("an unknown severity degrades to info rather than dropping the finding", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({ posted: [{ id: "B-1", expert: "e", severity: "catastrophic", title: "t", body: "b" }], rejected: [] }),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.strictEqual(ev.findings.length, 1);
    assert.strictEqual(ev.findings[0]?.severity, "info");
  });

  // A ledger that parses but carries neither array is writer-version skew
  // or corruption — it must land in fetchFailures, not read as a clean run
  // that emitted nothing (BOOP-429 review round 2, F1).
  test("a ledger that parses but carries no arrays is recorded, not silent", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({}),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.deepStrictEqual(ev.findings, []);
    assert.match(
      ev.fetchFailures["findings.json"] ?? "",
      /unexpected shape/,
      "a shapeless ledger must be explicit, not an empty findings list",
    );
  });

  test("a bare-array ledger is writer-version skew, recorded explicitly", async () => {
    // The flat array is the shape this reader originally expected and no
    // writer version ever produced. It parses, so readJson records nothing;
    // the shape check must.
    const files: Record<string, string> = {
      "findings.json": JSON.stringify([
        { id: "B-1", expert: "e", severity: "info", title: "t", body: "b" },
      ]),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.deepStrictEqual(ev.findings, []);
    assert.match(ev.fetchFailures["findings.json"] ?? "", /unexpected shape/);
  });

  test("a malformed half of the ledger does not erase the good half", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({
        posted: 3,
        rejected: [
          { id: "B-2", expert: "e", severity: "info", title: "t", body: "b", rejected_reason: "no path:line" },
        ],
      }),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.deepStrictEqual(ev.findings.map((f) => f.id), ["B-2"]);
    assert.strictEqual(ev.fetchFailures["findings.json:posted"], "not an array");
  });

  // The writer emits both arrays, empty or not. A ledger carrying only one
  // is writer-version skew or truncation — it must not read as a complete
  // packet (BOOP-429 re-review #3, B1).
  test("a ledger missing one array is recorded, not read as complete", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify({
        posted: [{ id: "B-1", expert: "e", severity: "info", title: "t", body: "b" }],
      }),
    };
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async (p) => {
        const name = p.replace("/bundle/", "");
        if (!(name in files)) throw new Error(`ENOENT ${name}`);
        return files[name] as string;
      },
    );
    assert.deepStrictEqual(ev.findings.map((f) => f.id), ["B-1"]);
    assert.strictEqual(ev.fetchFailures["findings.json:rejected"], "missing");
  });
});
