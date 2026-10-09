import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decideNarratorConfidence,
  decideSeverities,
  screenUnparsedFindings,
  findBorderlineDrops,
  reviewBorderlineDrops,
  isUnparsedFinding,
} from "./decisions/backstops.ts";
import { killFilter } from "./kill_filter.ts";
import type { Ctx, Deps, Finding, Review } from "../types.ts";

function ctx(): Ctx {
  return { jobName: "boop-test", decisionModel: null } as unknown as Ctx;
}

function noul(id: string, noul: number) {
  return { answers: { [id]: { type: "noul", noul } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } };
}

function choice(id: string, choice: string, confidence = 0.9) {
  return {
    answers: {
      [id]: {
        type: "choice",
        choice,
        confidence,
        probabilities: { [choice]: confidence },
      },
    },
    model: "m",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "F-1",
    expert: "silent-fallbacks",
    severity: "info",
    title: "Something",
    body: "A body long enough to pass the mechanical floor easily here.",
    ...over,
  };
}

function review(over: Partial<Review> = {}): Review {
  return {
    summary: "A review draft.",
    inlineComments: [],
    confidence: "medium",
    parseError: null,
    ...over,
  } as Review;
}

// --- 1. narrator confidence ---------------------------------------------

test("a narrator confidence decision overrides the regex read", async () => {
  const deps = { decide: async () => choice("confidence", "low", 0.95), log: () => {}, env: {} } as unknown as Deps;
  assert.equal(await decideNarratorConfidence(review(), ctx(), deps), "low");
});

test("a 'weird' confidence line still yields medium with the decision unavailable", async () => {
  // The regex read inside the parser already collapsed `weird` to
  // medium. With no decision, that value is what reaches the badge.
  const deps = { log: () => {}, env: { BOOP_DECISIONS_ENABLED: "0" } } as unknown as Deps;
  assert.equal(await decideNarratorConfidence(review({ confidence: "medium" }), ctx(), deps), "medium");
});

test("a below-threshold confidence answer keeps the regex read", async () => {
  const deps = { decide: async () => choice("confidence", "low", 0.1), log: () => {}, env: {} } as unknown as Deps;
  assert.equal(await decideNarratorConfidence(review({ confidence: "high" }), ctx(), deps), "high");
});

test("a throwing narrator decision keeps the regex read rather than failing the run", async () => {
  const deps = {
    decide: async () => {
      throw new Error("decisions: HTTP 500");
    },
    log: () => {},
    env: {},
  } as unknown as Deps;
  assert.equal(await decideNarratorConfidence(review({ confidence: "medium" }), ctx(), deps), "medium");
});

test("a confidence answer outside the enum is ignored", async () => {
  const deps = { decide: async () => choice("confidence", "excellent", 0.99), log: () => {}, env: {} } as unknown as Deps;
  assert.equal(await decideNarratorConfidence(review({ confidence: "medium" }), ctx(), deps), "medium");
});

test("the narrator confidence decision records its own lens row", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const deps = {
    decide: async () => ({
      ...choice("confidence", "high", 0.9),
      model: "typesafe/jev-1.13-20260917",
      usage: { input_tokens: 50, output_tokens: 2, cost: 0.00001 },
    }),
    decideLensTelemetry: rows,
    log: () => {},
    env: {},
  } as unknown as Deps;
  await decideNarratorConfidence(review(), ctx(), deps);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:narrator_confidence");
});

// --- 2. expert severity backstop -----------------------------------------

test("a demoted severity the decision overrides is replaced", async () => {
  const f = finding({ id: "F-1", severity: "info" });
  const deps = { decide: async () => choice("sev_0", "blocking", 0.95), log: () => {}, env: {} } as unknown as Deps;
  const out = await decideSeverities([f], new Map([["F-1", "catastrophic"]]), ctx(), deps);
  assert.equal(out[0]!.severity, "blocking");
});

test("the severity backstop fires no request when nothing was demoted", async () => {
  let called = 0;
  const f = finding({ id: "F-1", severity: "blocking" });
  const deps = {
    decide: async () => {
      called += 1;
      return choice("sev_0", "info");
    },
    log: () => {},
    env: {},
  } as unknown as Deps;
  const out = await decideSeverities([f], new Map(), ctx(), deps);
  assert.equal(called, 0, "the normal path must cost zero decision calls");
  assert.equal(out[0]!.severity, "blocking");
});

test("with no decision available the demotion stands and is logged", async () => {
  const logs: string[] = [];
  const f = finding({ id: "F-1", severity: "info" });
  const deps = {
    log: (_s: string, m: string) => logs.push(m),
    env: { BOOP_DECISIONS_ENABLED: "0" },
  } as unknown as Deps;
  const out = await decideSeverities([f], new Map([["F-1", "catastrophic"]]), ctx(), deps);
  assert.equal(out[0]!.severity, "info");
});

test("an overridden demotion is logged so the silent corruption becomes visible", async () => {
  const logs: string[] = [];
  const f = finding({ id: "F-1", severity: "info" });
  const deps = {
    decide: async () => choice("sev_0", "blocking", 0.95),
    log: (_s: string, m: string) => logs.push(m),
    env: {},
  } as unknown as Deps;
  await decideSeverities([f], new Map([["F-1", "catastrophic"]]), ctx(), deps);
  assert.ok(logs.some((m) => m.includes("severity demotion overridden")));
});

// --- 3. unparsed-finding catch -------------------------------------------

test("a high noul lets a synthesized finding flow on unchanged", async () => {
  const f = finding({ id: "X-unparsed-1", title: "silent-fallbacks (unparsed response)", body: "raw model text" });
  const deps = { decide: async () => noul("actionable_0", 0.9), log: () => {}, env: {} } as unknown as Deps;
  const out = await screenUnparsedFindings([f], ctx(), deps);
  assert.equal(out.findings.length, 1);
  assert.equal(out.rejected.length, 0);
});

test("a low noul drops it into the rejected ledger", async () => {
  const f = finding({ id: "X-unparsed-1", title: "silent-fallbacks (unparsed response)", body: "raw model text" });
  const deps = { decide: async () => noul("actionable_0", 0.1), log: () => {}, env: {} } as unknown as Deps;
  const out = await screenUnparsedFindings([f], ctx(), deps);
  assert.equal(out.findings.length, 0);
  assert.equal(out.rejected.length, 1);
  assert.match(out.rejected[0]!.rejected_reason ?? "", /not actionable/);
});

test("no call fires when nothing was synthesized", async () => {
  let called = 0;
  const deps = {
    decide: async () => {
      called += 1;
      return noul("actionable_0", 0.9);
    },
    log: () => {},
    env: {},
  } as unknown as Deps;
  const out = await screenUnparsedFindings([finding({ id: "F-1" })], ctx(), deps);
  assert.equal(called, 0, "the normal case must not issue a request");
  assert.equal(out.findings.length, 1);
});

test("isUnparsedFinding matches only the synthesized title shape", () => {
  assert.equal(isUnparsedFinding(finding({ title: "x (unparsed response)" })), true);
  assert.equal(isUnparsedFinding(finding({ title: "x (unparsed response) but real" })), false);
  assert.equal(isUnparsedFinding(finding({ title: "a real finding" })), false);
});

// --- 4. kill-filter borderline bucket ------------------------------------

test("a body far under the floor is not borderline", () => {
  const result = killFilter([finding({ id: "A", path: "a.ts", line: 1, body: "bad" })]);
  assert.deepEqual(findBorderlineDrops(result.rejected), [], "an unambiguous drop issues no request");
});

test("a body one word under the floor is borderline", () => {
  // MIN_BODY_WORDS is 5; a 4-word body misses by one.
  const result = killFilter([
    finding({ id: "A", path: "a.ts", line: 1, body: "one two three four" }),
  ]);
  const drops = findBorderlineDrops(result.rejected);
  assert.equal(drops.length, 1);
  assert.equal(drops[0]!.finding.id, "A");
  assert.equal(drops[0]!.rule, "short_body");
});

test("a drop by the no-location rule is never borderline", () => {
  const result = killFilter([finding({ id: "A", body: "one two three four five six" })]);
  assert.equal(result.rejected[0]!.rejected_reason, "no path:line");
  assert.deepEqual(findBorderlineDrops(result.rejected), []);
});

test("a low noul reinstates a borderline drop", async () => {
  const result = killFilter([
    finding({ id: "A", path: "a.ts", line: 1, body: "one two three four" }),
  ]);
  const deps = { decide: async () => noul("real_0", 0.1), log: () => {}, env: {} } as unknown as Deps;
  const out = await reviewBorderlineDrops(findBorderlineDrops(result.rejected), ctx(), deps);
  assert.equal(out.reinstated.length, 1);
  assert.equal(out.rejected.length, 0);
});

test("a high noul confirms the drop", async () => {
  const result = killFilter([
    finding({ id: "A", path: "a.ts", line: 1, body: "one two three four" }),
  ]);
  const deps = { decide: async () => noul("real_0", 0.9), log: () => {}, env: {} } as unknown as Deps;
  const out = await reviewBorderlineDrops(findBorderlineDrops(result.rejected), ctx(), deps);
  assert.equal(out.reinstated.length, 0);
  assert.equal(out.rejected.length, 1);
});

test("with the module off, borderline drops are kept exactly as the filter made them", async () => {
  const result = killFilter([
    finding({ id: "A", path: "a.ts", line: 1, body: "one two three four" }),
  ]);
  const deps = {
    log: () => {},
    env: { BOOP_DECISIONS_ENABLED: "0" },
  } as unknown as Deps;
  const out = await reviewBorderlineDrops(findBorderlineDrops(result.rejected), ctx(), deps);
  assert.deepEqual(out.reinstated, []);
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0]!.id, "A");
});

test("a throwing borderline review keeps the mechanical drops", async () => {
  const result = killFilter([
    finding({ id: "A", path: "a.ts", line: 1, body: "one two three four" }),
  ]);
  const deps = {
    decide: async () => {
      throw new Error("decisions: breaker open");
    },
    log: () => {},
    env: {},
  } as unknown as Deps;
  const out = await reviewBorderlineDrops(findBorderlineDrops(result.rejected), ctx(), deps);
  assert.equal(out.reinstated.length, 0);
  assert.equal(out.rejected.length, 1);
});

// --- module brake --------------------------------------------------------

test("every backstop is a no-op with the module off", async () => {
  const env = { BOOP_DECISIONS_ENABLED: "0" };
  let called = 0;
  const deps = {
    decide: async () => {
      called += 1;
      return noul("x", 0.1);
    },
    log: () => {},
    env,
  } as unknown as Deps;
  const f = finding({ id: "A", severity: "info" });
  assert.equal(await decideNarratorConfidence(review({ confidence: "high" }), ctx(), deps), "high");
  assert.equal((await decideSeverities([f], new Map([["A", "boom"]]), ctx(), deps))[0]!.severity, "info");
  assert.equal((await screenUnparsedFindings([f], ctx(), deps)).findings.length, 1);
  const out = await reviewBorderlineDrops(
    [{ finding: f, rule: "short_body", reason: "body under 5 words" }],
    ctx(),
    deps,
  );
  assert.equal(out.reinstated.length, 0);
  assert.equal(called, 0, "no backstop may issue a request with the module off");
});