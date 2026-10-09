// BOOP-340: the retrospective analyzer.
//
// The analyzer is a pure function over `RetroEvidence`, so every test here
// mocks the one seam it has — `callOpenRouter` — and asserts on the shape of
// what comes back. No network, no fs, no database.

import { describe, expect, test } from "bun:test";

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
    expect(out.verdicts).toHaveLength(1);
    expect(out.verdicts[0]?.id).toBe("B-1");
    expect(out.notes.narrate).toBe("fell back");
    expect(out.observations).toHaveLength(1);
  });

  test("safeJsonParse on a prose-prefixed reply", async () => {
    const { call } = stubCall({
      "retro:verdict":
        'I reviewed the findings.\n\n```json\n{"verdicts":[{"id":"B-1","verdict":"false_positive","rationale":"guarded upstream"}]}\n```\n\nThat is my assessment.',
      "retro:autopsy": "Looking at the stages, I see: {}",
      "retro:synthesis": 'Here is what I found:\n{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(out.verdicts[0]?.verdict).toBe("false_positive");
  });

  test("a truncated reply degrades the pass, not the run", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[{"id":"B-1","verdi',
      "retro:autopsy": '{"notes":{"kill_filter":"',
      "retro:synthesis": '{"observations":[{"subsystem":"kill_filter",',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(out.verdicts).toEqual([]);
    expect(out.observations).toEqual([]);
    // The deterministic autopsy still lands even when both passes were junk.
    expect(out.notes.kill_filter_deaths).toContain("kill_filter.no_anchor=1");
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
    expect(stages).toEqual(["retro:verdict", "retro:autopsy", "retro:synthesis"]);
    expect(out.verdicts).toEqual([]);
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
    expect(stages).toEqual(["retro:verdict", "retro:autopsy"]);
    expect(out.observations).toEqual([]);
    // A clean review still gets its autopsy — that is where silent
    // degradation lives.
    expect(out.notes.narrate).toBe("ok");
  });

  test("pass 3 runs when at least one finding was emitted", async () => {
    const { call, stages } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(stages).toContain("retro:synthesis");
  });

  test("cost accumulates across passes", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(out.cost.calls).toBe(3);
    expect(out.cost.inputTokens).toBe(3000);
    expect(out.cost.costUsd).toBeCloseTo(0.036, 6);
  });

  test("no repo tools are requested — the calls carry only a system prompt", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const call: RetroCallFn = async (_p, deps) => {
      seen.push(deps as unknown as Record<string, unknown>);
      return { text: "{}", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    };
    await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(seen.length).toBeGreaterThan(0);
    for (const deps of seen) {
      expect(deps.tools).toBeUndefined();
      expect(deps.system).toBe(RUBRIC);
      expect(deps.reasoning).toEqual({ effort: "low", exclude: true });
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
    expect(out.observations).toHaveLength(1);
    expect(out.observations[0]?.signature).toBe("kill-filter.cited");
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
    expect(out.observations.map((o) => o.signature)).toEqual(["narrate.framing"]);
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
    expect(out.verdicts.map((v) => v.id)).toEqual(["B-1"]);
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
    expect(out.notes.kill_filter_deaths).toBe("kill_filter.no_anchor=2, validator.rejected=1");
    expect(out.notes.unanchored_rejections).toContain("2 of 3");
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
    expect(out.notes.validator_unavailable_share).toBe("1/2");
  });

  test("a model's note cannot overwrite a computed fact", async () => {
    const { call } = stubCall({
      "retro:verdict": '{"verdicts":[]}',
      "retro:autopsy": '{"notes":{"kill_filter_deaths":"none at all"}}',
      "retro:synthesis": '{"observations":[]}',
    });
    const out = await analyze(evidence(), { callOpenRouter: call, model: "m", env: ENV, rubric: RUBRIC });
    expect(out.notes.kill_filter_deaths).toBe("none at all");
    expect(out.notes.validator_unavailable_share).toBe("2/2");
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
    expect(out.notes.artifact_upload_gaps).toBe("no prompt artifact for stages: narrate, experts");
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
    expect(out.notes.fetch_failures).toContain("reactions");
  });
});

describe("buildRetroEvidenceFromBundle", () => {
  test("builds a packet from a fixture bundle, tolerating missing files", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify([
        { id: "B-1", expert: "correctness", severity: "blocking", title: "t", body: "b", path: "a.ts", line: 4 },
      ]),
      "kill-filter.json": JSON.stringify({
        rejected: [{ id: "B-2", expert: "testing", severity: "follow-up", title: "t2", body: "x", rejected_reason: "no path:line" }],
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

    expect(ev.run.owner).toBe("acme");
    expect(ev.findings.map((f) => f.id)).toEqual(["B-1", "B-2"]);
    expect(ev.findings[1]?.rejected_reason).toBe("no path:line");
    expect(ev.telemetry?.costUsd).toBe(0.5);
    expect(ev.lensTelemetry).toHaveLength(1);
    expect(ev.stages).toHaveLength(2);
    expect(ev.priorFindings).toEqual([{ finding_id: "OLD-1", status: "fixed", rationale: "file removed at HEAD" }]);
    expect(ev.artifacts.map((a) => a.name).sort()).toEqual(["diff/a.diff", "prompt/claude.json"]);
  });

  test("a missing file is recorded, not thrown", async () => {
    const ev = await buildRetroEvidenceFromBundle(
      "/bundle",
      { owner: "a", repo: "b", pr: 1 },
      async () => {
        throw new Error("ENOENT");
      },
    );
    expect(ev.findings).toEqual([]);
    expect(Object.keys(ev.fetchFailures).length).toBeGreaterThan(0);
  });

  test("an unreadable file does not lose the whole packet", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify([{ id: "B-1", expert: "e", severity: "blocking", title: "t", body: "b" }]),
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
    expect(ev.findings).toHaveLength(1);
    expect(ev.fetchFailures["telemetry.json"]).toContain("ENOENT");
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
    expect(ev.artifacts[0]?.missingStages.sort()).toEqual(["clone", "summary_post"]);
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
    expect(ev.artifacts[0]?.truncated).toBe(true);
    expect(ev.artifacts[0]?.bytes).toBe(20_000);
    expect(ev.artifacts[0]?.body.length).toBe(8_000);
  });

  test("validator columns survive when present (BOOP-341/342)", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify([
        {
          id: "B-1",
          expert: "e",
          severity: "blocking",
          title: "t",
          body: "b",
          validator_reason: "confirmed by the caller",
          validator_verdict: "confirmed",
          reject_stage: "validator.not_in_diff",
          rejected_reason: "path not in diff",
        },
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
    expect(ev.findings[0]?.validator_reason).toBe("confirmed by the caller");
    expect(ev.findings[0]?.validator_verdict).toBe("confirmed");
    expect(ev.findings[0]?.reject_stage).toBe("validator.not_in_diff");
  });

  test("an unknown severity degrades to info rather than dropping the finding", async () => {
    const files: Record<string, string> = {
      "findings.json": JSON.stringify([{ id: "B-1", expert: "e", severity: "catastrophic", title: "t", body: "b" }]),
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
    expect(ev.findings).toHaveLength(1);
    expect(ev.findings[0]?.severity).toBe("info");
  });
});
