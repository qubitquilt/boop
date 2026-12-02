import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acceptPolishedSpans,
  decideComplexityTier,
  decideRuleEscalation,
  isBotBump,
  scanForSecrets,
  hasSameClaims,
  creditNotVerifiable,
  checkAttribution,
  decideStageVerdict,
  shouldPromoteMinedRules,
  COMPLEXITY_CEILINGS,
} from "./decisions/new.ts";
import { escalateFindingsRegexOnly, escalateFindingsWithDecision } from "./rule_escalate.ts";
import { runMinedRulesMiner } from "./mined_rules.ts";
import {
  configureDispatchCeiling,
  configureResolvedSkills,
  dispatchCeiling,
  MAX_DISPATCH_SKILLS,
} from "./experts/registry.ts";
import { DECISION_POLICY } from "./decisions/policy.ts";
import { extractSummaryRows } from "./summary_reconcile.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

function ctx(): Ctx {
  return { jobName: "boop-test", decisionModel: null } as unknown as Ctx;
}

function noulAnswer(id: string, value: number) {
  return { answers: { [id]: { type: "noul", noul: value } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } };
}

function scoreAnswer(id: string, score: number, confidence = 0.9) {
  return { answers: { [id]: { type: "score", score, confidence } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } };
}

function choiceAnswer(id: string, choice: string, confidence = 0.9) {
  return {
    answers: { [id]: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
    model: "m",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function depsWith(over: Record<string, unknown>): Deps {
  return {
    log: () => {},
    errlog: () => {},
    env: {},
    ...over,
  } as unknown as Deps;
}

const FINGERPRINT = { title: "chore: bump deps", files: ["package-lock.json"], shortstat: "1 file changed" };

// --- 1. complexity → tier -------------------------------------------------

test("complexity is off by default and issues no request", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return scoreAnswer("complexity", 4);
    },
  });
  assert.equal(await decideComplexityTier(FINGERPRINT, ctx(), deps), null);
  assert.equal(called, 0);
});

test("a complexity score under threshold yields no tier", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_COMPLEXITY: "1" },
    decide: async () => scoreAnswer("complexity", 3, 0.1),
  });
  assert.equal(await decideComplexityTier(FINGERPRINT, ctx(), deps), null);
});

test("a cleared complexity score is clamped to 0-4", async () => {
  for (const [score, expected] of [[0, 0], [2.4, 2], [9, 4], [-3, 0]] as const) {
    const deps = depsWith({
      env: { BOOP_DECISION_COMPLEXITY: "1" },
      decide: async () => scoreAnswer("complexity", score, 0.9),
    });
    assert.equal(await decideComplexityTier(FINGERPRINT, ctx(), deps), expected);
  }
});

// --- 2. bot-bump gate -----------------------------------------------------

test("the mechanical-change gate is off by default", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("bot_bump", 0.99);
    },
  });
  assert.equal(await isBotBump(FINGERPRINT, ctx(), deps), null);
  assert.equal(called, 0);
});

test("a high noul marks the change mechanical", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_BOT_BUMP: "1" },
    decide: async () => noulAnswer("bot_bump", 0.95),
  });
  assert.equal(await isBotBump(FINGERPRINT, ctx(), deps), true);
});

test("a low noul leaves dispatch untouched", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_BOT_BUMP: "1" },
    decide: async () => noulAnswer("bot_bump", 0.2),
  });
  assert.equal(await isBotBump(FINGERPRINT, ctx(), deps), false);
});

// --- 3. secret guardrail --------------------------------------------------

test("the secret guardrail is off by default and leaves bodies untouched", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("secret_0", 0.99);
    },
  });
  const findings = [{ id: "A", expert: "e", body: "key = sk-live-abc123" }];
  const out = await scanForSecrets(findings, ctx(), deps);
  assert.equal(called, 0);
  assert.equal(out.findings[0]!.body, "key = sk-live-abc123");
  assert.equal(out.redacted.length, 0);
});

test("a credential-shaped body is redacted and the review still posts", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_SECRET_GUARDRAIL: "1" },
    decide: async () => noulAnswer("secret_0", 0.95),
  });
  const out = await scanForSecrets([{ id: "A", expert: "e", body: "key = sk-live-abc123" }], ctx(), deps);
  assert.equal(out.redacted.length, 1);
  assert.equal(out.findings[0]!.id, "A", "the finding survives; only its body changes");
  assert.ok(!out.findings[0]!.body.includes("sk-live-abc123"));
  assert.match(out.gap ?? "", /redacted/);
});

test("a placeholder body is not redacted", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_SECRET_GUARDRAIL: "1" },
    decide: async () => noulAnswer("secret_0", 0.05),
  });
  const body = "pass the string 'YOUR_API_KEY_HERE'";
  const out = await scanForSecrets([{ id: "A", expert: "e", body }], ctx(), deps);
  assert.equal(out.findings[0]!.body, body);
  assert.equal(out.redacted.length, 0);
});

test("the unredacted text is logged but never forwarded to the dashboard", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_SECRET_GUARDRAIL: "1" },
    decideLensTelemetry: rows,
    decide: async () => ({
      ...noulAnswer("secret_0", 0.95),
      model: "m",
      usage: { input_tokens: 10, output_tokens: 1, cost: 0.000001 },
    }),
  });
  const out = await scanForSecrets([{ id: "A", expert: "e", body: "sk-live-abc123" }], ctx(), deps);
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes("sk-live-abc123"), false);
  assert.equal(JSON.stringify(out.redacted).includes("sk-live-abc123"), false);
});

// --- 4b. the polisher's span check ----------------------------------------
test("the span check is off by default and issues no request", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("accept_0", 0.01);
    },
  });
  const out = await acceptPolishedSpans(
    [{ surface: "summary", before: "a", after: "b" }],
    ctx(),
    deps,
  );
  assert.equal(called, 0);
  assert.equal(out.size, 0);
});
test("the span check asks one question per span, in one request", async () => {
  const seen: Array<{ questions: string[]; state: unknown }> = [];
  const deps = depsWith({
    env: { BOOP_DECISION_STE_POLISH_ACCEPT: "1" },
    decide: async (req: { questions?: Record<string, unknown>; state?: unknown }) => {
      const ids = Object.keys(req.questions ?? {});
      seen.push({ questions: ids, state: req.state });
      const answers: Record<string, { type: "noul"; noul: number }> = {};
      for (const id of ids) answers[id] = { type: "noul", noul: 0.95 };
      return { answers, model: "m", usage: { input_tokens: 1, output_tokens: 1 } };
    },
  });
  const out = await acceptPolishedSpans(
    [
      { surface: "inline-1", before: "a", after: "b" },
      { surface: "summary", before: "c", after: "d" },
    ],
    ctx(),
    deps,
  );
  assert.equal(seen.length, 1, "the spans are batched into one request");
  assert.deepEqual(seen[0]?.questions, ["accept_0", "accept_1"]);
  assert.equal(out.size, 0, "both spans cleared");
});
test("a below-threshold span is rejected and the rest are kept", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STE_POLISH_ACCEPT: "1" },
    decide: async () => ({
      answers: {
        accept_0: { type: "noul" as const, noul: 0.95 },
        accept_1: { type: "noul" as const, noul: 0.05 },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const out = await acceptPolishedSpans(
    [
      { surface: "inline-1", before: "a", after: "b" },
      { surface: "summary", before: "c", after: "d" },
    ],
    ctx(),
    deps,
  );
  assert.deepEqual([...out], ["summary"], "only the span below the bar is rejected");
});
test("an answer with no readable probability keeps the rewrite", async () => {
  // No signal is not a verdict. The rewrite ships as the polisher
  // wrote it, which is what every run did before this check
  // existed — the same fail-forward the other decisions make.
  const deps = depsWith({
    env: { BOOP_DECISION_STE_POLISH_ACCEPT: "1" },
    decide: async () => ({
      answers: { accept_0: { type: "choice" as const, choice: "x" } },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const out = await acceptPolishedSpans(
    [{ surface: "summary", before: "a", after: "b" }],
    ctx(),
    deps,
  );
  assert.equal(out.size, 0);
});
test("a throwing span check rejects nothing", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STE_POLISH_ACCEPT: "1" },
    decide: async () => {
      throw new Error("decisions: breaker open");
    },
  });
  const out = await acceptPolishedSpans(
    [{ surface: "summary", before: "a", after: "b" }],
    ctx(),
    deps,
  );
  assert.equal(out.size, 0);
});
// --- 4. STE meaning drift -------------------------------------------------

test("meaning drift is off by default and issues no request", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("meaning", 0.01);
    },
  });
  const out = await hasSameClaims("before", "after", ctx(), deps);
  assert.equal(called, 0);
  assert.equal(out, "unknown");
});

test("a below-threshold meaning check returns 'drifted'", async () => {
  // What the caller does with this arm is pinned in
  // ste-lint-runner.test.ts, which owns the guard.
  const deps = depsWith({
    env: { BOOP_DECISION_STE_MEANING: "1" },
    decide: async () => noulAnswer("meaning", 0.1),
  });
  assert.equal(await hasSameClaims("a", "b", ctx(), deps), "drifted");
});

test("a cleared meaning check returns 'same'", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STE_MEANING: "1" },
    decide: async () => noulAnswer("meaning", 0.95),
  });
  assert.equal(await hasSameClaims("a", "b", ctx(), deps), "same");
});

test("the disabled, throwing, and wrong-primitive paths all return 'unknown'", async () => {
  // Three routes to the no-answer arm, asserted by value rather
  // than by truthiness: `assert.ok("same")` also passes, so a
  // truthy check pins nothing. The guard that consumes this arm
  // is pinned in ste-lint-runner.test.ts, which is where the
  // discard would actually happen.
  const disabled = await hasSameClaims("a", "b", ctx(), depsWith({}));
  assert.equal(disabled, "unknown", "switch off");

  const throwing = await hasSameClaims(
    "a",
    "b",
    ctx(),
    depsWith({
      env: { BOOP_DECISION_STE_MEANING: "1" },
      decide: async () => {
        throw new Error("decisions: breaker open");
      },
    }),
  );
  assert.equal(throwing, "unknown", "the call threw");

  const wrongShape = await hasSameClaims(
    "a",
    "b",
    ctx(),
    depsWith({
      env: { BOOP_DECISION_STE_MEANING: "1" },
      decide: async () => ({
        answers: { meaning: { type: "choice" as const, choice: "same" } },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    }),
  );
  assert.equal(wrongShape, "unknown", "an answer of the wrong primitive");
});

test("no arm of MeaningVerdict is falsy, so `!verdict` cannot read 'unknown' as drift", async () => {
  // The property the union buys, asserted over all three arms and
  // not just the one this setup reaches. A truthy check on a
  // non-empty string cannot fail for "same" or "drifted", so the
  // loop is the only way the name is true.
  const arms = [
    await hasSameClaims("a", "b", ctx(), depsWith({})),
    await hasSameClaims(
      "a",
      "b",
      ctx(),
      depsWith({
        env: { BOOP_DECISION_STE_MEANING: "1" },
        decide: async () => noulAnswer("meaning", 0.95),
      }),
    ),
    await hasSameClaims(
      "a",
      "b",
      ctx(),
      depsWith({
        env: { BOOP_DECISION_STE_MEANING: "1" },
        decide: async () => noulAnswer("meaning", 0.1),
      }),
    ),
  ] as const;
  assert.deepEqual(arms, ["unknown", "same", "drifted"]);
  for (const arm of arms) {
    assert.ok(arm, `"${arm}" must be truthy`);
  }
});

// --- 5. prior-findings credit --------------------------------------------

test("prior-findings credit is off by default", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return choiceAnswer("fixed_0", "fixed");
    },
  });
  assert.deepEqual(await creditNotVerifiable([{ id: "A", headline: "h", rationale: "r" }], ctx(), deps), {});
  assert.equal(called, 0);
});

test("a cleared answer upgrades a not-verifiable finding", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_PRIOR_FINDINGS_CREDIT: "1" },
    decide: async () => choiceAnswer("fixed_0", "fixed"),
  });
  const out = await creditNotVerifiable([{ id: "A", headline: "h", rationale: "r" }], ctx(), deps);
  assert.equal(out.A, "fixed");
});

test("a below-threshold answer leaves the row mechanical", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_PRIOR_FINDINGS_CREDIT: "1" },
    decide: async () => choiceAnswer("fixed_0", "fixed", 0.1),
  });
  assert.deepEqual(await creditNotVerifiable([{ id: "A", headline: "h", rationale: "r" }], ctx(), deps), {});
});

// --- 6. summary attribution ----------------------------------------------

test("summary attribution is off by default", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("attrib_0", 0.99);
    },
  });
  const out = await checkAttribution([{ id: "A", rendered: "| A | info | x |" }], { A: { title: "t" } }, ctx(), deps);
  assert.equal(out.size, 0);
  assert.equal(called, 0);
});

test("a misattributed row is reported", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_SUMMARY_ATTRIBUTION: "1" },
    decide: async () => noulAnswer("attrib_0", 0.9),
  });
  const out = await checkAttribution([{ id: "A", rendered: "| A | info | x |" }], { A: { title: "t" } }, ctx(), deps);
  assert.deepEqual([...out], ["A"]);
});

test("a correctly attributed row is not reported", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_SUMMARY_ATTRIBUTION: "1" },
    decide: async () => noulAnswer("attrib_0", 0.05),
  });
  const out = await checkAttribution([{ id: "A", rendered: "| A | info | x |" }], { A: { title: "t" } }, ctx(), deps);
  assert.equal(out.size, 0);
});

test("a row whose finding does not exist is skipped without a request", async () => {
  let called = 0;
  const deps = depsWith({
    env: { BOOP_DECISION_SUMMARY_ATTRIBUTION: "1" },
    decide: async () => {
      called += 1;
      return noulAnswer("attrib_0", 0.9);
    },
  });
  const out = await checkAttribution([{ id: "GHOST", rendered: "| GHOST | info | x |" }], {}, ctx(), deps);
  assert.equal(out.size, 0);
  assert.equal(called, 0);
});

test("extractSummaryRows reads the id cell and the row text", () => {
  const rows = extractSummaryRows(
    ["| ID | Tier | File |", "| --- | --- | --- |", "| F-1 | Blocking | `a.ts:3` | real problem |", "| F-2 | Info | `b.ts` | ok |"].join("\n"),
  );
  assert.deepEqual(rows.map((r) => r.id), ["F-1", "F-2"]);
  assert.match(rows[0]!.rendered, /real problem/);
});

// --- the ceiling the complexity tier sets -------------------------------

test("a complexity tier sets the dispatch ceiling when no tenant quota is bound", async () => {
  configureResolvedSkills(null);
  configureDispatchCeiling(null);
  const deps = depsWith({
    env: { BOOP_DECISION_COMPLEXITY: "1" },
    decide: async () => scoreAnswer("complexity", 4, 0.9),
  });
  const tier = await decideComplexityTier(FINGERPRINT, ctx(), deps);
  assert.equal(tier, 4);
  configureDispatchCeiling(COMPLEXITY_CEILINGS[tier]);
  assert.equal(dispatchCeiling(), COMPLEXITY_CEILINGS[4]);
  configureDispatchCeiling(null);
});

test("a tenant quota still wins over the complexity ceiling", async () => {
  // The contract BOOP-94 promises: the complexity score never
  // overrides BOOP_SKILLS_JSON.
  configureResolvedSkills(JSON.stringify({ quota: 2, skills: [{ name: "naming-clarity" }] }));
  configureDispatchCeiling(COMPLEXITY_CEILINGS[4]);
  assert.equal(dispatchCeiling(), 2, "the tenant quota wins");
  configureDispatchCeiling(null);
  configureResolvedSkills(null);
});

test("the complexity ladder ends at the static ceiling and narrows below it", async () => {
  // The top tier is a run with no complexity signal: the static
  // ceiling, unchanged. The tiers below it narrow the panel, so
  // a mid-range change dispatches fewer lenses than the
  // ceiling allows.
  assert.equal(COMPLEXITY_CEILINGS[COMPLEXITY_CEILINGS.length - 1], MAX_DISPATCH_SKILLS);
  for (let i = 1; i < COMPLEXITY_CEILINGS.length; i += 1) {
    assert.ok(
      COMPLEXITY_CEILINGS[i]! > COMPLEXITY_CEILINGS[i - 1]!,
      `the ladder must grow with complexity: ${COMPLEXITY_CEILINGS[i - 1]} → ${COMPLEXITY_CEILINGS[i]}`,
    );
  }
  assert.ok(
    COMPLEXITY_CEILINGS[2]! < MAX_DISPATCH_SKILLS,
    "a mid-range change must narrow the panel below the ceiling",
  );
});

test("a null ceiling restores the static default", async () => {
  configureResolvedSkills(null);
  configureDispatchCeiling(5);
  configureDispatchCeiling(null);
  assert.equal(dispatchCeiling(), MAX_DISPATCH_SKILLS);
});

// --- the switch contract -------------------------------------------------

test("every decision that adds behavior defaults off in the policy table", () => {
  for (const name of [
    "complexity",
    "bot_bump",
    "secret_guardrail",
    "ste_meaning",
    "prior_findings_credit",
    "summary_attribution",
    // BOOP-371: the stage-completion verdict adds behavior, so it
    // ships dark like the others.
    "stage_verdict",
  ] as const) {
    assert.equal(DECISION_POLICY[name].enabled, false, `${name} must ship dark`);
  }
});

test("with every switch unset, a run issues no BOOP-94 request", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return noulAnswer("x", 0.99);
    },
  });
  await decideComplexityTier(FINGERPRINT, ctx(), deps);
  await isBotBump(FINGERPRINT, ctx(), deps);
  await scanForSecrets([{ id: "A", expert: "e", body: "b" }], ctx(), deps);
  await hasSameClaims("a", "b", ctx(), deps);
  await creditNotVerifiable([{ id: "A", headline: "h", rationale: "r" }], ctx(), deps);
  await checkAttribution([{ id: "A", rendered: "| A | x |" }], { A: { title: "t" } }, ctx(), deps);
  assert.equal(called, 0);
});

test("a throwing decision degrades to today's behaviour rather than failing the run", async () => {
  // Every BOOP-94 entry returns its pre-decision value on a throw:
  // null, the input unchanged, or the "unknown" verdict.
  const deps = depsWith({
    env: {
      BOOP_DECISION_BOT_BUMP: "1",
      BOOP_DECISION_SECRET_GUARDRAIL: "1",
      BOOP_DECISION_STE_MEANING: "1",
    },
    decide: async () => {
      throw new Error("decisions: breaker open");
    },
  });
  assert.equal(await isBotBump(FINGERPRINT, ctx(), deps), null);
  const scan = await scanForSecrets([{ id: "A", expert: "e", body: "unchanged" }], ctx(), deps);
  assert.equal(scan.findings[0]!.body, "unchanged");
  assert.equal(await hasSameClaims("a", "b", ctx(), deps), "unknown");
});
// --- BOOP-371: the stage-completion verdict ------------------------------

test("the stage verdict is off by default and issues no request", async () => {
  let called = 0;
  const deps = depsWith({
    decide: async () => {
      called += 1;
      return {
        answers: {
          stage_verdict: { type: "choice", choice: "incomplete", confidence: 0.9 },
        },
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });

  const verdict = await decideStageVerdict(
    { stageId: "narrate", intent: "produce a review", outcome: "a review" },
    ctx(),
    deps,
  );

  assert.equal(verdict, null);
  assert.equal(called, 0);
});

test("the stage verdict reads an incomplete stage when the switch is on", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STAGE_VERDICT: "1" } as never,
    decide: async () => ({
      answers: {
        stage_verdict: { type: "choice", choice: "incomplete", confidence: 0.9 },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });

  const verdict = await decideStageVerdict(
    { stageId: "narrate", intent: "produce a review", outcome: "a review" },
    ctx(),
    deps,
  );

  assert.equal(verdict, "incomplete");
});

test("the stage verdict reads a complete stage when the switch is on", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STAGE_VERDICT: "1" } as never,
    decide: async () => ({
      answers: {
        stage_verdict: { type: "choice", choice: "complete", confidence: 0.9 },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });

  const verdict = await decideStageVerdict(
    { stageId: "narrate", intent: "produce a review", outcome: "a review" },
    ctx(),
    deps,
  );

  assert.equal(verdict, "complete");
});

test("a stage verdict below the threshold is the no-answer arm", async () => {
  // A `choice` below the threshold carries no usable signal. The
  // answer is null, so the caller keeps the gate's answer and the
  // recorded verdict is always one the decision was confident about.
  const deps = depsWith({
    env: { BOOP_DECISION_STAGE_VERDICT: "1" } as never,
    decide: async () => ({
      answers: {
        stage_verdict: { type: "choice", choice: "incomplete", confidence: 0.1 },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });

  const verdict = await decideStageVerdict(
    { stageId: "narrate", intent: "produce a review", outcome: "a review" },
    ctx(),
    deps,
  );

  assert.equal(verdict, null);
});

test("a failed stage verdict request keeps the gate's answer", async () => {
  const deps = depsWith({
    env: { BOOP_DECISION_STAGE_VERDICT: "1" } as never,
    decide: async () => {
      throw new Error("decisions unreachable");
    },
  });

  const verdict = await decideStageVerdict(
    { stageId: "narrate", intent: "produce a review", outcome: "a review" },
    ctx(),
    deps,
  );

  assert.equal(verdict, null);
});

test("the stage verdict ships dark in the policy table", async () => {
  assert.equal(
    DECISION_POLICY.stage_verdict.enabled,
    false,
    "stage_verdict must ship dark",
  );
});

// --- BOOP-484: the project-rule escalation severity ----------------------

const CHANGE = "adds a rate-limit reply";

// The boop-210 shape: an emoji in a payload built on a code path.
const PAYLOAD_FINDING: Finding = {
  id: "O-1",
  expert: "readability",
  severity: "optional",
  title: "emoji in reply body",
  body:
    "The reply body embeds a 🐾 emoji. Keep it if the voice is intentional, " +
    "but the rest of the codebase keeps emoji in chrome, not payloads — " +
    "the reply is built via fmt.Sprintf so it ends up in the comment.",
  path: "apps/receiver/internal/webhook/handler.go",
  line: 789,
};

function escDeps(over: Record<string, unknown>): Deps {
  return depsWith({
    decide: async () => choiceAnswer("sev_0", "blocking"),
    ...over,
  });
}

test("rule escalation is off by default and issues no request", async () => {
  let called = 0;
  const deps = escDeps({
    decide: async () => {
      called += 1;
      return choiceAnswer("sev_0", "follow-up");
    },
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(called, 0);
  assert.equal(out.findings[0]!.severity, "blocking", "the regex decides");
  assert.equal(out.report.escalated, 1);
});

test("a cleared escalation choice names the severity the finding gets", async () => {
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("sev_0", "follow-up"),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "follow-up");
  assert.match(out.findings[0]!.body, /Escalated to Follow-up by runner/);
  assert.equal(out.report.escalated, 1);
  assert.equal(out.report.samples[0]!.reason, "SKILL.md payload rule; severity chosen by the rule_escalate decision");
});

test("a cleared escalation can hold a finding BELOW Blocking", async () => {
  // The point of the decision: the regex cannot tell a real payload
  // violation from a passing mention, and it always says Blocking.
  // A confident milder tier wins and no escalation is counted.
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("sev_0", "info"),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "info");
  assert.equal(out.findings[0]!.body, PAYLOAD_FINDING.body, "no escalation note");
  assert.equal(out.report.escalated, 0);
  assert.equal(out.report.samples.length, 0);
});

test("a decision naming the reported tier is an answer, not silence", async () => {
  // The candidate set is only what the regex flagged, so silence
  // here would escalate to Blocking anyway. "Optional is right" has
  // to mean the regex stands down.
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("sev_0", "optional"),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "optional");
  assert.equal(out.findings[0]!.body, PAYLOAD_FINDING.body, "no escalation note");
  assert.equal(out.report.escalated, 0);
});

test("an escalation below the threshold leaves the regex path in charge", async () => {
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("sev_0", "follow-up", 0.1),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "blocking", "the regex decides as today");
  assert.equal(out.report.escalated, 1);
  assert.equal(
    out.report.samples[0]!.reason,
    "SKILL.md: emoji in code payload (chrome-only, no emote exception)",
  );
});

test("an escalation that names a tier we did not ask for is no answer", async () => {
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("sev_0", "catastrophic"),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "blocking", "the regex decides");
});

test("a throwing escalation call escalates the way the regex always has", async () => {
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => {
      throw new Error("decisions: breaker open");
    },
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "blocking");
  assert.equal(out.report.escalated, 1);
});

test("a throw while building the escalation request is logged and leaves the regex in charge", async () => {
  // The request build runs before ask(), so its throw reaches the
  // outer catch, not the one inside ask(). The kill-filter stage has
  // no catch around the call, so this guard is what keeps a
  // malformed finding from failing the review.
  let bodyReads = 0;
  const hostile = {
    id: "E-1",
    expert: "readability",
    severity: "optional",
    title: "hostile body",
    get body() {
      bodyReads += 1;
      if (bodyReads > 1) throw new Error("body exploded");
      return "The 🐾 payload is built via fmt.Sprintf on this line.";
    },
    path: "apps/receiver/internal/webhook/handler.go",
    line: 1,
  } as unknown as Finding;
  const errs: unknown[][] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    errlog: (...args: unknown[]) => errs.push(args),
  });
  const out = await decideRuleEscalation([hostile], undefined, ctx(), deps);
  assert.equal(out.size, 0, "no answers, so the regex path decides");
  assert.equal(errs.length, 1);
  assert.equal(errs[0]?.[0], "decisions");
  assert.match(String(errs[0]?.[1]), /request failed/);
});

test("with the switch off the result is byte-for-byte escalateFindingsRegexOnly", async () => {
  const findings: Finding[] = [
    PAYLOAD_FINDING,
    { id: "F-2", expert: "design-pattern", severity: "follow-up", title: "magic number", body: "The literal 50 should be a constant. It calls fmt.Sprintf.", path: "apps/receiver/internal/webhook/handler.go", line: 42 },
    { id: "N-3", expert: "load-performance", severity: "info", title: "load output identical", body: "The 🐾 marker is unchanged; built via fmt.Sprintf.", path: "apps/runner/scripts/k6.smoke.ts", line: 10, kind: "non-issue" },
  ];
  const deps = escDeps({});
  const viaDecision = await escalateFindingsWithDecision(findings, CHANGE, ctx(), deps);
  const viaRegex = escalateFindingsRegexOnly(findings);
  assert.deepEqual(viaDecision, viaRegex);
});

test("a finding the regex did not flag issues no escalation request", async () => {
  let called = 0;
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => {
      called += 1;
      return choiceAnswer("sev_0", "blocking");
    },
  });
  const clean: Finding = {
    id: "F-1",
    expert: "design-pattern",
    severity: "follow-up",
    title: "magic number",
    body: "The literal 50 should be a constant.",
    path: "apps/receiver/internal/webhook/handler.go",
    line: 42,
  };
  const out = await escalateFindingsWithDecision([clean], CHANGE, ctx(), deps);
  assert.equal(called, 0, "the decision judges a violation, it does not go looking for one");
  assert.equal(out.findings[0]!.severity, "follow-up");
});

test("a served escalation decision logs its lens row", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const deps = escDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decideLensTelemetry: rows,
    decide: async () => ({
      ...choiceAnswer("sev_0", "blocking"),
      usage: { input_tokens: 5, output_tokens: 2, cost: 0.000002 },
    }),
  });
  const out = await escalateFindingsWithDecision([PAYLOAD_FINDING], CHANGE, ctx(), deps);
  assert.equal(out.findings[0]!.severity, "blocking");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:rule_escalate");
  assert.equal(rows[0]!.inputTokens, 5);
});

// --- BOOP-484: the mined-rule promotion gate ------------------------------

const MINER_ANSWER = JSON.stringify({
  candidates: [
    { rule_body: "Keep payloads emoji-free.", source_prs: [418], confidence: 0.8 },
  ],
});

const CONFIRMED: Finding = {
  id: "F-1",
  expert: "readability",
  severity: "optional",
  title: "emoji in payload",
  body: "b",
  validatorVerdict: "confirmed",
} as unknown as Finding;

function minerCtx(): Ctx {
  return {
    ...ctx(),
    dashboardUrl: "https://dash",
    dashboardToken: "tok",
    openrouterModel: "m",
  } as unknown as Ctx;
}

function minerDeps(over: Record<string, unknown>): Deps {
  return depsWith({
    callOpenRouter: async () => ({
      text: MINER_ANSWER,
      durationMs: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
    ...over,
  });
}

test("the mined-rule promotion gate is off by default", async () => {
  let called = 0;
  const deps = minerDeps({
    decide: async () => {
      called += 1;
      return noulAnswer("promote_0", 0.99);
    },
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(called, 0);
  assert.equal(out.length, 1, "the candidate is promoted as today");
});

test("a noul above threshold promotes the mined rule", async () => {
  const deps = minerDeps({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => noulAnswer("promote_0", 0.95),
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(out.length, 1);
});

test("a noul below threshold leaves the mined rule unpromoted", async () => {
  const deps = minerDeps({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => noulAnswer("promote_0", 0.05),
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(out.length, 0, "it stays unpromoted");
});

test("a failed promotion call promotes the way it always has", async () => {
  // A null response is not a low answer: fail forward to today's
  // behaviour rather than silently losing a rule.
  const deps = minerDeps({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => {
      throw new Error("decisions unreachable");
    },
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(out.length, 1);
});

test("the promotion gate keys its answer per candidate", async () => {
  const answer = {
    answers: {
      promote_0: { type: "noul", noul: 0.95 },
      promote_1: { type: "noul", noul: 0.02 },
    },
    model: "m",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const deps = depsWith({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => answer,
  });
  const out = await shouldPromoteMinedRules(
    [{ rule_body: "a real convention" }, { rule_body: "a one-off remark" }],
    ctx(),
    deps,
  );
  assert.deepEqual(out.promoted, [{ rule_body: "a real convention" }]);
  assert.deepEqual(out.held, [{ rule_body: "a one-off remark" }]);
});

test("a partial answer holds the candidates it did not answer", async () => {
  // The null branch above promotes everything, but a response that
  // EXISTS and is missing one candidate's key is the opposite
  // direction: `clearsThreshold(undefined)` does not clear, so that
  // candidate is held. Defense in depth — the real client throws on
  // a missing key, so this shape cannot reach the gate today — and
  // the hold is the conservative side for a gate that decides what
  // reaches every later review.
  const deps = depsWith({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => noulAnswer("promote_0", 0.95),
  });
  const out = await shouldPromoteMinedRules(
    [{ rule_body: "answered candidate" }, { rule_body: "unanswered candidate" }],
    ctx(),
    deps,
  );
  assert.deepEqual(out.promoted, [{ rule_body: "answered candidate" }]);
  assert.deepEqual(out.held, [{ rule_body: "unanswered candidate" }]);
});

test("held candidates are logged with their rule text", async () => {
  // A hold must leave evidence: the gate's job is to keep a weak
  // rule off the panel, and the run log is where an operator can
  // see what was held back without re-running the miner.
  const logs: Array<{ stage: string; msg: string; extra?: unknown }> = [];
  const deps = minerDeps({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => noulAnswer("promote_0", 0.05),
    log: (stage: string, msg: string, extra?: unknown) => {
      logs.push({ stage, msg, extra });
    },
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(out.length, 0, "the low answer holds the candidate");
  const held = logs.find((l) => l.msg === "the promotion gate held candidates back");
  assert.ok(held, "the hold is logged");
  assert.deepEqual((held.extra as { rule_bodies?: string[] }).rule_bodies, [
    "Keep payloads emoji-free.",
  ]);
});

test("the hold log truncates a long rule body to its 200-char prefix", async () => {
  // The docs say the run log carries each held rule's text,
  // truncated; a short fixture would never exercise the cap.
  const longBody = `keep payloads emoji-free: ${"x".repeat(240)}`;
  const logs: Array<{ stage: string; msg: string; extra?: unknown }> = [];
  const deps = minerDeps({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async () => noulAnswer("promote_0", 0.05),
    callOpenRouter: async () => ({
      text: JSON.stringify({
        candidates: [{ rule_body: longBody, source_prs: [1], confidence: 0.8 }],
      }),
      durationMs: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
    log: (stage: string, msg: string, extra?: unknown) => {
      logs.push({ stage, msg, extra });
    },
  });
  const out = await runMinedRulesMiner(minerCtx(), deps, [CONFIRMED]);
  assert.equal(out.length, 0, "the low answer holds the candidate");
  const held = logs.find((l) => l.msg === "the promotion gate held candidates back");
  const bodies = (held?.extra as { rule_bodies?: string[] } | undefined)?.rule_bodies ?? [];
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]?.length, 200);
  assert.equal(bodies[0], longBody.slice(0, 200));
});

test("a failed decision call logs to errlog, not log", async () => {
  const infos: unknown[][] = [];
  const errs: unknown[][] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_COMPLEXITY: "1" },
    log: (...args: unknown[]) => infos.push(args),
    errlog: (...args: unknown[]) => errs.push(args),
    decide: async () => {
      throw new Error("decisions unreachable");
    },
  });
  assert.equal(await decideComplexityTier(FINGERPRINT, ctx(), deps), null);
  assert.equal(infos.length, 0, "the info channel stays quiet");
  assert.equal(errs.length, 1);
  assert.equal(errs[0]?.[0], "decisions");
  assert.match(String(errs[0]?.[1]), /complexity decision failed/);
});

test("a failed decision with neither logger resolves to null instead of throwing", async () => {
  // The failure path logs through a helper whose call is optional;
  // a seam that supplies no logger must still get the fallback
  // answer, not a TypeError from inside the catch.
  const deps = depsWith({
    env: { BOOP_DECISION_COMPLEXITY: "1" },
    log: undefined,
    errlog: undefined,
    decide: async () => {
      throw new Error("decisions unreachable");
    },
  });
  assert.equal(await decideComplexityTier(FINGERPRINT, ctx(), deps), null);
});

test("the escalation file list truncates at 40 and logs the cut", async () => {
  const logs: unknown[][] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    log: (...args: unknown[]) => logs.push(args),
    decide: async () => choiceAnswer("sev_0", "blocking"),
  });
  const many = Array.from({ length: 45 }, (_, i) => `src/f${i}.ts`);
  const out = await decideRuleEscalation(
    [PAYLOAD_FINDING],
    undefined,
    { ...ctx(), changedPaths: many } as Ctx,
    deps,
  );
  assert.equal(out.get("O-1"), "blocking");
  const truncated = logs.find((l) => String(l[1]).includes("truncated"));
  assert.ok(truncated, "the cut is logged");
  assert.deepEqual(truncated[2], { total: 46, sent: 40, cap: 40 });
});

test("the scope branch truncates and logs the cut", async () => {
  // The scope is the primary production source; the cap and its log
  // must run on that branch too, not only on the changedPaths
  // fallback.
  const logs: unknown[][] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    log: (...args: unknown[]) => logs.push(args),
    decide: async () => choiceAnswer("sev_0", "blocking"),
  });
  const many = Array.from({ length: 45 }, (_, i) => `src/f${i}.ts`);
  await decideRuleEscalation(
    [PAYLOAD_FINDING],
    undefined,
    {
      ...ctx(),
      scope: { changedFiles: many },
      changedPaths: ["only-the-selection.ts"],
    } as unknown as Ctx,
    deps,
  );
  const truncated = logs.find((l) => String(l[1]).includes("truncated"));
  assert.ok(truncated, "the cut is logged on the scope branch");
  assert.deepEqual(truncated[2], { total: 46, sent: 40, cap: 40 });
});

test("a candidate's own file survives the cap", async () => {
  // The 40-file cut must not drop the file a finding sits on: the
  // model would judge that finding from a change list missing its
  // own path. Candidate paths lead the list so the slice keeps them.
  let files: string[] | undefined;
  const deps = depsWith({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async (req: { state: { diff: { files: string[] } } }) => {
      files = req.state.diff.files;
      return choiceAnswer("sev_0", "blocking");
    },
  });
  const many = Array.from({ length: 45 }, (_, i) => `src/f${i}.ts`);
  await decideRuleEscalation(
    [PAYLOAD_FINDING],
    undefined,
    { ...ctx(), scope: { changedFiles: many } } as unknown as Ctx,
    deps,
  );
  assert.equal(files?.[0], PAYLOAD_FINDING.path, "the finding's file leads the list");
  assert.equal(files?.length, 40);
  assert.ok(!files?.includes(many[44] ?? ""), "the tail is what gets cut");
});

test("an empty scope falls back to the recorded changed paths", async () => {
  // An empty-but-present scope.changedFiles is resolved-but-empty,
  // not an answer: the decision must fall back rather than send no
  // files at all.
  let files: string[] | undefined;
  const deps = depsWith({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async (req: { state: { diff: { files: string[] } } }) => {
      files = req.state.diff.files;
      return choiceAnswer("sev_0", "blocking");
    },
  });
  await decideRuleEscalation(
    [PAYLOAD_FINDING],
    undefined,
    {
      ...ctx(),
      scope: { changedFiles: [] },
      changedPaths: ["selection.ts"],
    } as unknown as Ctx,
    deps,
  );
  assert.deepEqual(files, ["apps/receiver/internal/webhook/handler.go", "selection.ts"]);
});

test("a candidate with no rule text is not gated and keeps its place", async () => {
  // The partition is what keeps a blank candidate from disappearing:
  // it never enters the request, and it comes back in `promoted`
  // ahead of the gated ones, in input order. Without this test a
  // partition that dropped ungated candidates would pass every
  // other gate test.
  const blank = { rule_body: "   " };
  const real = { rule_body: "a real convention" };
  let asked: string[] = [];
  const deps = depsWith({
    env: { BOOP_DECISION_MINED_RULE_PROMOTE: "1" },
    decide: async (req: { state: { candidates: Array<{ rule_body: string }> } }) => {
      asked = req.state.candidates.map((c) => c.rule_body);
      return noulAnswer("promote_0", 0.95);
    },
  });
  const out = await shouldPromoteMinedRules([blank, real], ctx(), deps);
  assert.deepEqual(asked, ["a real convention"], "only the judgeable candidate is sent");
  assert.deepEqual(out.promoted, [blank, real], "the blank keeps its place, first");
  assert.deepEqual(out.held, []);
});
