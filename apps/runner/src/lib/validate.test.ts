import { test } from "node:test";
import assert from "node:assert/strict";

import {
  defaultValidateFindings,
  applyVerdicts,
  stripRevisionAnnotation,
  VALIDATOR_FALLBACK_REASON,
  EXTERNAL_CLAIM_REASON_TEXT,
  EXTERNAL_CLAIM_REJECT_REASON,
} from "./validate.ts";
import { DECISION_POLICY } from "./decisions/policy.ts";
import type { Finding, FindingVerdict } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

// BOOP-472: the canonical rule sentence, written here rather than imported
// so this test pins the x question's text independently of the source.
const EXTERNAL_FACT_RULE_SENTENCE =
  "asserts how an external tool, service, protocol, or file format behaves " +
  "must cite in-repo evidence (config, docs, lockfile, vendored source, or " +
  "the diff itself) or be marked as an assumption";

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

// BOOP-92: the validator no longer parses a JSON verdict array.
// Fixtures inject `deps.decide` and answer the four questions the
// validator asks per finding (`v_<i>` verdict, `s_<i>` severity,
// `e_<i>` evidence, `x_<i>` external-fact citation).

const DEFAULT_ANSWER_USAGE = { input_tokens: 100, output_tokens: 10, cost: 0.0001 };

/** A served response answering every question the request carried. */
function answered(
  perFinding: Array<{
    verdict?: string;
    severity?: string;
    evidence?: number;
    external?: string;
    externalConfidence?: number;
  }>,
  usage = DEFAULT_ANSWER_USAGE,
) {
  const answers: Record<string, unknown> = {};
  perFinding.forEach((spec, i) => {
    answers[`v_${i}`] = {
      type: "choice",
      choice: spec.verdict ?? "confirmed",
      confidence: 0.9,
      probabilities: { confirmed: 0.82, rejected: 0.14, revised: 0.04 },
    };
    answers[`s_${i}`] = { type: "choice", choice: spec.severity ?? "follow-up", confidence: 0.8 };
    answers[`e_${i}`] = { type: "noul", noul: spec.evidence ?? 0.9 };
    // BOOP-472: the external-fact question. Default keeps a finding
    // with no external claim untouched, like a served `no_external_claim`.
    answers[`x_${i}`] = {
      type: "choice",
      choice: spec.external ?? "no_external_claim",
      confidence: spec.externalConfidence ?? 0.9,
    };
  });
  return {
    answers,
    model: "typesafe/jev-1.13-20260917",
    provider: "TypeSafe",
    usage,
  };
}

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

test("applyVerdicts replaces a previous revision annotation instead of appending (BOOP-70)", () => {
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

test("applyVerdicts re-revising to the same severity is not a revision (BOOP-70)", () => {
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

test("defaultValidateFindings confirms everything when the decision call fails (fail-forward)", async () => {
  const findings = [finding({ id: "A" }), finding({ id: "B" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => {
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

test("a throw outside the decide call still fails forward (BOOP-472)", async () => {
  // The fail-forward promise covers the whole pass: a resolver (or fold)
  // failure must return the confirmed fallback, not reject the stage.
  const deps: Record<string, unknown> = { log: () => {}, errlog: () => {} };
  Object.defineProperty(deps, "decide", {
    get() {
      throw new Error("resolver exploded");
    },
  });
  const verdicts = await defaultValidateFindings(
    [finding({ id: "A" })],
    baseCtx(),
    deps as never,
  );
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].verdict, "confirmed");
  assert.equal(verdicts[0].reason, VALIDATOR_FALLBACK_REASON);
});

test("defaultValidateFindings confirms everything when a finding has no verdict answer", async () => {
  // A response that omits `v_0` must not drop the finding: the
  // fail-forward contract is per finding, not per request.
  const findings = [finding({ id: "A" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => ({
      answers: {
        s_0: { type: "choice", choice: "blocking" },
        e_0: { type: "noul", noul: 0.9 },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].verdict, "confirmed");
  assert.equal(verdicts[0].reason, VALIDATOR_FALLBACK_REASON);
});

test("the decisions module brake makes the validator a no-op pass (fail-forward)", async () => {
  const findings = [finding({ id: "A" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_DECISIONS_ENABLED: "0" },
    decide: async () => {
      throw new Error("must not be called");
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
  assert.equal(verdicts[0].reason, VALIDATOR_FALLBACK_REASON);
});

test("defaultValidateFindings rejects findings whose path is not in the diff without an LLM call", async () => {
  const findings = [
    finding({ id: "A", path: "src/in-diff.ts" }),
    finding({ id: "B", path: "src/not-in-diff.ts" }),
  ];
  let requests = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    paths: { repoDir: "/work/repo" },
    // BOOP-358: the changed-file set is the review scope's.
    execFile: async (_bin: string, args: string[]) => {
      if (!args.includes("--name-only")) {
        throw new Error(`unexpected call: ${args.join(" ")}`);
      }
      return { stdout: "src/in-diff.ts\nsrc/other.ts\n" };
    },
    decide: async () => {
      requests += 1;
      return answered([{}]);
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(requests, 1, "only the surviving finding is asked about");
  const b = verdicts.find((v) => v.id === "B");
  assert.equal(b?.verdict, "rejected");
  assert.match(b?.reason ?? "", /path not in diff/);
  const a = verdicts.find((v) => v.id === "A");
  assert.equal(a?.verdict, "confirmed");
  // The path-not-in-diff finding is rejected before the request,
  // so it never occupies a question id.
  assert.equal(verdicts.length, 2);
});

test("defaultValidateFindings maps each verdict answer onto its finding, one to one", async () => {
  const findings = [
    finding({ id: "A" }),
    finding({ id: "B", severity: "blocking" }),
    finding({ id: "C" }),
  ];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () =>
      answered([
        { verdict: "rejected" },
        { verdict: "revised", severity: "blocking" },
        { verdict: "confirmed" },
      ]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 3);
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  assert.equal(byId.get("A")?.verdict, "rejected");
  assert.equal(byId.get("B")?.verdict, "revised");
  assert.equal(byId.get("B")?.severity, "blocking");
  assert.equal(byId.get("C")?.verdict, "confirmed");
  // No finding carries a severity the decision did not return:
  // only the `revised` one.
  assert.equal(byId.get("A")?.severity, undefined);
  assert.equal(byId.get("C")?.severity, undefined);
  // The prose reason became numeric calibration.
  for (const id of ["A", "B", "C"]) {
    const reason = byId.get(id)?.reason ?? "";
    assert.ok(reason.length > 0, `${id} must carry a reason`);
    assert.match(reason, /p\(alternative\)=/);
    assert.match(reason, /conf=/);
  }
});

test("a finding whose evidence noul is under threshold stays confirmed", async () => {
  // "No signal" is not evidence the finding is bad. The finding
  // is kept (fail-forward) but the low probability is logged, so
  // the distribution stays measurable — this is what the
  // 2026-09-09 rubber-stamp run could not report.
  const logs: string[] = [];
  const findings = [finding({ id: "A" })];
  const deps = {
    log: (_stage: string, msg: string) => logs.push(msg),
    errlog: () => {},
    decide: async () => answered([{ verdict: "rejected", evidence: 0.2 }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
  assert.equal(verdicts[0].reason, VALIDATOR_FALLBACK_REASON);
  assert.ok(logs.some((m) => m.includes("not grounded")));
});

// --- BOOP-472: the external-fact evidence rule ----------------------------
//
// The 20261102-150555 bench retro (§4.7): 2 of 4 novel false positives
// asserted third-party product behavior (a Codex skill-discovery path,
// the Codex custom-agent format) with no in-repo evidence. The
// validator's `x_<i>` question rejects the unmarked, uncited shape.

const codexStyleFinding = () =>
  finding({
    id: "X1",
    expert: "doc-accuracy",
    severity: "follow-up",
    title: "Custom agent format mismatch",
    body:
      "Codex custom agents use TOML, but this parser expects JSON. " +
      "The agent file will fail to load.",
  });

test("an uncited external-fact claim is rejected at validation (BOOP-472)", async () => {
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    // The gate only fires on a finding the challenge did not confirm.
    decide: async () =>
      answered([{ verdict: "revised", external: "uncited" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].verdict, "rejected");
  assert.equal(verdicts[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
});

test("an uncited external claim is rejected even when in-repo evidence is thin (BOOP-472)", async () => {
  // The external-fact gate runs before the grounding gate: a third-party
  // claim is exactly the case where the evidence pack has nothing, and
  // the explicit `uncited` judgment is not the "no signal" answer the
  // grounding gate protects.
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "revised", evidence: 0.1, external: "uncited" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "rejected");
  assert.equal(verdicts[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
});

test("a confirmed finding survives an uncited answer (BOOP-472)", async () => {
  // The verdict path is the authority on whether a finding is real. A
  // single x answer must not delete a finding the challenge confirmed,
  // including a protected-subject Blocking one (the do-not-delete rule).
  const findings = [
    codexStyleFinding(),
    finding({ id: "B1", severity: "blocking", title: "unsynchronized map", body: "concurrent write to the shared map" }),
  ];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () =>
      answered([
        { verdict: "confirmed", external: "uncited" },
        { verdict: "confirmed", external: "uncited" },
      ]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.deepEqual(verdicts.map((v) => v.verdict), ["confirmed", "confirmed"]);
});

test("a low-confidence uncited answer keeps the finding (BOOP-472)", async () => {
  // A 5%-sure answer must not silently delete a finding: the gate falls
  // through, so the revised verdict stands.
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () =>
      answered([
        { verdict: "revised", external: "uncited", externalConfidence: 0.05 },
      ]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "revised");
});

test("the x gate reads the external_claim threshold, not evidence (BOOP-472)", async () => {
  // Both entries default to 0.6, so a revert to `evidence` would pass
  // every other test. Make the thresholds differ and choose a confidence
  // between them: only the `external_claim` value can explain each outcome.
  const original = DECISION_POLICY.external_claim.minConfidence;
  const findings = [codexStyleFinding()];
  const served = (confidence: number) => ({
    log: () => {},
    errlog: () => {},
    decide: async () =>
      answered([
        { verdict: "revised", external: "uncited", externalConfidence: confidence },
      ]),
  });
  try {
    // 0.7 clears `evidence` (0.6) but not `external_claim` (0.8): the
    // revised verdict stands.
    DECISION_POLICY.external_claim.minConfidence = 0.8;
    const kept = await defaultValidateFindings(findings, baseCtx(), served(0.7));
    assert.equal(kept[0].verdict, "revised");

    // 0.55 clears `external_claim` (0.5) but would not clear `evidence`'s
    // 0.6 floor: rejected.
    DECISION_POLICY.external_claim.minConfidence = 0.5;
    const rejected = await defaultValidateFindings(findings, baseCtx(), served(0.55));
    assert.equal(rejected[0].verdict, "rejected");
    assert.equal(rejected[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
  } finally {
    DECISION_POLICY.external_claim.minConfidence = original;
  }
});

test("BOOP_DECISION_EXTERNAL_CLAIM=0 disables only the x deletion gate (BOOP-472)", async () => {
  const findings = [codexStyleFinding()];
  const withSwitch = (verdict: string) => ({
    log: () => {},
    errlog: () => {},
    env: { BOOP_DECISION_EXTERNAL_CLAIM: "0" },
    decide: async () => answered([{ verdict, external: "uncited" }]),
  });
  // The uncited finding is not deleted.
  const kept = await defaultValidateFindings(findings, baseCtx(), withSwitch("revised"));
  assert.equal(kept[0].verdict, "revised");
  // The switch is scoped: the verdict path still rejects on its own.
  const rejected = await defaultValidateFindings(findings, baseCtx(), withSwitch("rejected"));
  assert.equal(rejected[0].verdict, "rejected");
  assert.notEqual(rejected[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
});

test("an explicit uncited answer rejects even when the verdict answer is missing (BOOP-472)", async () => {
  // The external-fact rejection stands on its own; it does not require a
  // readable `v_<i>` answer. A missing verdict is fail-forward for the
  // verdict itself, not a reason to discard a positive `uncited` answer.
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => {
      const served = answered([{ external: "uncited" }]) as {
        answers: Record<string, unknown>;
      };
      delete served.answers["v_0"];
      return served;
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "rejected");
  assert.equal(verdicts[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
});

test("the x gate rejects the Codex skill-discovery shape when the validator answers uncited (BOOP-472)", async () => {
  // The retro's other novel false positive: an invented third-party path
  // asserted as fact with no in-repo support. The mock fixes the answer,
  // so this pins the gate on that shape, not the model's classification.
  const findings = [
    finding({
      id: "X6",
      body:
        "Codex looks for user-level skills in `~/.agents/skills`, so writing " +
        "them under `.agents/` in this repo means discovery misses them.",
    }),
  ];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "revised", external: "uncited" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "rejected");
  assert.equal(verdicts[0].reason, EXTERNAL_CLAIM_REASON_TEXT);
});

test("an uncited external claim is moved to rejected findings with the validator prefix", async () => {
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "revised", external: "uncited" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  const out = applyVerdicts(findings, verdicts);
  assert.equal(out.kept.length, 0, "the uncited claim must not reach the narrator");
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0].reject_stage, "validator.rejected");
  // Pin the persisted literal independently of the constants: a consumer
  // that matches `rejected_reason` breaks if this text moves, and the
  // shared-constant assertion below would move with it.
  assert.equal(
    out.rejected[0].rejected_reason,
    "validator: uncited external-fact claim",
  );
  assert.equal(out.rejected[0].rejected_reason, EXTERNAL_CLAIM_REJECT_REASON);
});

test("an external claim with a repo citation survives (BOOP-472)", async () => {
  // The citation is real: `docs/runner.md` documents that the Decisions
  // API evaluates every question independently against the same state.
  const findings = [
    finding({
      id: "X2",
      body:
        "`docs/runner.md` documents that the Decisions API evaluates every " +
        "question independently against the same state; this request's " +
        "`x_<i>` question therefore cannot see the verdict's answer.",
    }),
  ];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "confirmed", external: "cited" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
});

test("an external claim marked as an assumption survives (BOOP-472)", async () => {
  const findings = [
    finding({
      id: "X3",
      body:
        "Assumption: Codex custom agents use TOML — not verified in this " +
        "repo. If so, this JSON parser rejects the file.",
    }),
  ];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "confirmed", external: "assumption" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
});

test("a finding with no external claim keeps its verdict (BOOP-472)", async () => {
  const findings = [finding({ id: "Y1" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => answered([{ verdict: "confirmed", external: "no_external_claim" }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
});

test("the external-fact question rides the request with its criteria", async () => {
  let questions: Record<
    string,
    { type: string; instructions?: string; criteria?: Record<string, string> }
  > = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { questions: Record<string, never> }) => {
      questions = req.questions as typeof questions;
      return answered([{}]);
    },
  };
  await defaultValidateFindings([finding()], baseCtx(), deps);
  const x = questions["x_0"];
  assert.ok(x, "the x_0 question must be asked");
  assert.equal(x.type, "choice");
  // The key set, not insertion order: the API reads the map by choice
  // name and nothing consumes the order.
  assert.deepEqual(
    Object.keys(x.criteria ?? {}).sort(compareCodeUnit),
    ["assumption", "cited", "no_external_claim", "uncited"],
  );
  assert.match(x.criteria?.uncited ?? "", /unmarked, uncited external claim/);
  // The assumption anchor is the same literal the contract and prompt
  // prescribe, so an expert and the validator meet on one token.
  assert.match(
    x.criteria?.assumption ?? "",
    /`Assumption: <claim> — not verified in this repo`/,
  );
  // The question renders the canonical sentence the prompt and contract
  // share, in full, so the three surfaces cannot drift apart silently.
  assert.ok(
    x.instructions?.includes(EXTERNAL_FACT_RULE_SENTENCE),
    "x instructions must carry the full canonical sentence",
  );
  // The question points at the longer body field, so a citation past the
  // 500-char excerpt is still readable.
  assert.match(x.instructions ?? "", /externalBody/);
});

test("a citation past the 500-char excerpt reaches the x question (BOOP-472)", async () => {
  // The shared state truncates the body for the other questions; the x
  // question gets the longer body so a citation placed late is visible.
  const lateCitation = "see pnpm-lock.yaml:44 for the pinned version";
  const body = `${"x".repeat(600)} ${lateCitation}`;
  let state: { findings?: Array<{ body?: string; externalBody?: string }> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { state?: unknown }) => {
      state = req.state as typeof state;
      return answered([{ verdict: "revised", external: "cited" }]);
    },
  };
  await defaultValidateFindings([finding({ body })], baseCtx(), deps);
  const sent = state.findings?.[0];
  assert.equal(sent?.body?.length, 500, "the shared excerpt stays bounded");
  assert.doesNotMatch(sent?.body ?? "", /pnpm-lock\.yaml/);
  assert.match(sent?.externalBody ?? "", /see pnpm-lock\.yaml:44/);
});

test("an absent external-fact answer changes nothing (fail-forward)", async () => {
  // A response that omits x_0 entirely must not reject or drop the
  // finding — the rule only fires on an explicit `uncited` choice.
  const findings = [codexStyleFinding()];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => {
      const served = answered([{ verdict: "confirmed" }]) as {
        answers: Record<string, unknown>;
      };
      delete served.answers["x_0"];
      return served;
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "confirmed");
});

test("the 40-finding cap truncates; the 41st finding never gets a question", async () => {
  let asked = 0;
  const findings = Array.from({ length: 45 }, (_, i) =>
    finding({ id: `F-${i}` }),
  );
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { questions: Record<string, unknown> }) => {
      asked = Object.keys(req.questions).length;
      return answered(Array.from({ length: 40 }, () => ({})));
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  // 40 findings × 4 questions (verdict, severity, evidence, external-fact).
  assert.equal(asked, 160);
  assert.equal(verdicts.length, 45, "every finding still gets a verdict");
  for (const v of verdicts.slice(40)) {
    assert.equal(v.verdict, "confirmed");
    assert.equal(v.reason, VALIDATOR_FALLBACK_REASON);
  }
});

test("a served validator pass records one decisions:verdict lens row", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const deps = {
    log: () => {},
    errlog: () => {},
    decideLensTelemetry: rows,
    decide: async () => answered([{}], { input_tokens: 900, output_tokens: 20, cost: 0.0004 }),
  };
  await defaultValidateFindings([finding()], baseCtx(), deps);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:verdict");
  assert.equal(rows[0]!.costUsd, 0.0004);
});

test("defaultValidateFindings returns [] for an empty findings list", async () => {
  const verdicts = await defaultValidateFindings([], baseCtx(), { log: () => {} });
  assert.deepEqual(verdicts, []);
});

// --- BOOP-66: validator evidence feed + rationale recording -------------

test("expert stream digests ride the decision state as structured evidence", async () => {
  // BOOP-66's evidence feed, now a field on the state object
  // rather than a markdown section. The `e_<i>` question is what
  // reads it.
  let state: { evidence?: Record<string, string>; findings?: unknown[] } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    streamsDir: "/streams",
    runId: "run-1",
    fs: {
      readFile: async (p: string) => {
        assert.match(String(p), /error-handling\.summary\.md$/);
        return "# error-handling — stream summary\n\n### `go test` — 401ms";
      },
    },
    decide: async (req: { state: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
    },
  };
  await defaultValidateFindings([finding()], baseCtx(), deps);
  assert.ok(state.evidence?.["error-handling"]?.includes("`go test` — 401ms"));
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

test("expert digests reach the decision state from deps.streamsDir", async () => {
  // Wire the streams dep the same way the runtime does (BOOP-65)
  // and capture the structured state the request carries.
  let state: { evidence?: Record<string, string> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { state: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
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
  await defaultValidateFindings([finding()], baseCtx(), deps);
  assert.match(state.evidence?.["error-handling"] ?? "", /go test \.\/\.\.\./);
});

test("missing digests leave the evidence map empty without failing", async () => {
  let state: { evidence?: Record<string, string> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { state: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
    },
    streamsDir: "/tmp/boop-streams-test",
    runId: "run-1",
    fs: { readFile: async () => { throw new Error("ENOENT"); } },
  };
  const verdicts = await defaultValidateFindings([finding()], baseCtx(), deps);
  assert.deepEqual(state.evidence, {});
  assert.equal(verdicts[0].verdict, "confirmed");
});

// --- BOOP-316: deterministic evidence pack ------------------------------

test("the validator state carries the extracted ground truth for an anchored finding", async () => {
  let state: {
    findings?: Array<{ id: string; groundTruth?: string }>;
  } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    paths: { repoDir: "/work/repo" },
    fs: {
      readFile: async (p: string) => {
        if (p.endsWith("src/handler.ts")) {
          return "import { parsePayload } from './parse';\nexport function handleRequest(raw) {\n  return parsePayload(raw);\n}\n";
        }
        throw new Error("ENOENT");
      },
    },
    execFile: async (_bin: string, args: string[]) => {
      if (args[0] === "diff" && args[1] === "--name-only") {
        return { stdout: "src/handler.ts\n" };
      }
      if (args[0] === "grep" && args.includes("parsePayload")) {
        return { stdout: "src/router.ts:9: parsePayload(body)\n" };
      }
      throw new Error("exit 1");
    },
    decide: async (req: { state: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
    },
  };
  await defaultValidateFindings(
    [finding({ path: "src/handler.ts", line: 3, body: "`parsePayload` can throw." })],
    baseCtx(),
    deps,
  );
  const gt = state.findings?.[0]?.groundTruth ?? "";
  assert.match(gt, /code at src\/handler\.ts:3/);
  assert.match(gt, /mentions of `parsePayload`/);
});

test("a finding with no repo degrades to no groundTruth and still validates", async () => {
  let state: { findings?: Array<{ id: string; groundTruth?: string }> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { state: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
    },
  };
  const verdicts = await defaultValidateFindings([finding()], baseCtx(), deps);
  assert.equal(state.findings?.[0]?.groundTruth, undefined);
  assert.equal(verdicts[0].verdict, "confirmed");
});

// --- BOOP-310: conservative framing ------------------------------------

test("challenge questions put evidence before verdict before severity, for every finding", async () => {
  let keys: string[] = [];
  let criteria: Record<string, unknown> = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { questions: Record<string, { criteria?: unknown }> }) => {
      keys = Object.keys(req.questions);
      criteria = (req.questions.v_0?.criteria ?? {}) as Record<string, unknown>;
      return answered([{}, {}]);
    },
  };
  await defaultValidateFindings([finding({ id: "A" }), finding({ id: "B" })], baseCtx(), deps);
  // BOOP-472 adds the external-fact question to the evidence half, so
  // it lands after `e_` and before the verdict.
  assert.deepEqual(keys, [
    "e_0",
    "e_1",
    "x_0",
    "x_1",
    "v_0",
    "v_1",
    "s_0",
    "s_1",
  ]);
  assert.match(
    String(criteria.rejected),
    /deleting a right one destroys a finding silently/,
  );
  assert.match(String(criteria.rejected), /memory safety, concurrency/);
  assert.match(String(criteria.rejected), /pure style preference is not a finding/);
  // The downgrade half of BOOP-310 has its own guard: a protected
  // subject is not revised downward on style grounds.
  assert.match(String(criteria.revised), /overstates the risk/);
  assert.match(String(criteria.revised), /protected-subject/);
});

test("a protected-subject rejection still requires the evidence to prove it wrong", async () => {
  // The framing is prose, not a mechanical veto: a rejection with a
  // clear reason still applies. This pins that the wording did not
  // accidentally turn into "never reject".
  const findings = [finding({ id: "A", title: "lock ordering", body: "unsynchronized map" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () =>
      answered([{ verdict: "rejected", evidence: 0.9 }]),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts[0].verdict, "rejected");
});

// --- BOOP-1376: the question reaches the verdict --------------------------

/** A finding a packet produced: it carries the packet's assignment. */
function assignedFinding(over: Partial<Finding> = {}): Finding {
  return finding({
    id: "A",
    assignment: {
      packet: 0,
      bundle: "behavior",
      question:
        "Does the code do what it claims, from input to output?\n\nThe concern bundle `behavior` answers this question (question kind: `behavior`).",
      contracts: ["the review dispatch pipeline"],
    },
    ...over,
  });
}

test("the per-finding decision state carries the packet's question and its contract", async () => {
  let state: { findings?: Array<{ question?: string; contracts?: string[] }> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { state?: unknown }) => {
      state = req.state as typeof state;
      return answered([{}]);
    },
  };
  await defaultValidateFindings([assignedFinding()], baseCtx(), deps);
  const sent = state.findings?.[0];
  assert.match(
    sent?.question ?? "",
    /Does the code do what it claims, from input to output\?/,
    "the question the packet was asked rides into the state",
  );
  assert.deepEqual(sent?.contracts, ["the review dispatch pipeline"]);
});

test("the verdict question asks about the question the finding was asked", async () => {
  let questions: Record<string, { type: string; instructions?: string }> = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { questions: Record<string, never> }) => {
      questions = req.questions as typeof questions;
      return answered([{}]);
    },
  };
  await defaultValidateFindings([assignedFinding()], baseCtx(), deps);
  const verdict = questions["v_0"];
  assert.ok(verdict, "the verdict question must be asked");
  // The question reaches the verdict: the instruction names the place
  // the question lives in the state and says what a finding that
  // answers a different one means.
  assert.match(verdict.instructions ?? "", /findings\[0\]\.question/);
  assert.match(verdict.instructions ?? "", /answers a different question does not stand/);
  assert.match(verdict.instructions ?? "", /the review dispatch pipeline/);
});

test("a finding nobody assigned is judged with the pre-BOOP-1376 wording", async () => {
  // A finding the expert panel produced has no question, so it is
  // judged on what it is — not on a question it was never asked.
  let questions: Record<string, { type: string; instructions?: string }> = {};
  let state: { findings?: Array<{ question?: string }> } = {};
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async (req: { questions: Record<string, never>; state?: unknown }) => {
      questions = req.questions as typeof questions;
      state = req.state as typeof state;
      return answered([{}]);
    },
  };
  await defaultValidateFindings([finding({ id: "A" })], baseCtx(), deps);
  assert.equal(state.findings?.[0]?.question, undefined);
  const instructions = questions["v_0"]?.instructions ?? "";
  // The promise is the pre-BOOP-1376 text, byte for byte: the full
  // literal, not a substring, is what pins it.
  assert.equal(
    instructions,
    "For the finding at `findings[0]`, decide whether it is real and actionable. Challenge it — do not rubber-stamp it. Only remove what the evidence proves wrong.",
    "the wording is the one the runner used before the question arrived",
  );
});

test("a failed decision request keeps every finding (fail-open)", async () => {
  // The question rides in the request, so a request that fails must
  // not take the findings with it.
  const findings = [assignedFinding({ id: "A" }), assignedFinding({ id: "B" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => {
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

test("a missing verdict answer keeps every finding (fail-open)", async () => {
  const findings = [assignedFinding({ id: "A" }), assignedFinding({ id: "B" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => {
      const served = answered([{}, {}]) as { answers: Record<string, unknown> };
      delete served.answers["v_0"];
      delete served.answers["v_1"];
      return served;
    },
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 2);
  for (const v of verdicts) {
    assert.equal(v.verdict, "confirmed");
    assert.equal(v.reason, VALIDATOR_FALLBACK_REASON);
  }
});

test("an unusable verdict answer keeps every finding (fail-open)", async () => {
  // An answer outside the vocabulary is no answer: the finding stays.
  const findings = [assignedFinding({ id: "A" })];
  const deps = {
    log: () => {},
    errlog: () => {},
    decide: async () => ({
      answers: {
        v_0: { type: "choice", choice: "looks-fine" },
        s_0: { type: "choice", choice: "follow-up" },
        e_0: { type: "noul", noul: 0.9 },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  };
  const verdicts = await defaultValidateFindings(findings, baseCtx(), deps);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]?.verdict, "confirmed");
  assert.equal(verdicts[0]?.reason, VALIDATOR_FALLBACK_REASON);
});

// --- BOOP-320: the unverified cap ----------------------------------------

test("a finding whose verification did not confirm is not Blocking", () => {
  // The finding is real enough to report, but nothing checked it, so
  // it does not get to block a merge.
  const findings = [
    finding({
      id: "A",
      severity: "blocking",
      verification: {
        description: "runs the failing test",
        interpreter: "sh",
        status: "unverified",
        reason: "the script exited 1",
      },
    }),
  ];
  const result = applyVerdicts(findings, [{ id: "A", verdict: "confirmed" }]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0]!.severity, "follow-up");
});

test("a confirmed verification keeps the finding's severity", () => {
  const findings = [
    finding({
      id: "A",
      severity: "blocking",
      verification: {
        description: "runs the failing test",
        interpreter: "sh",
        status: "confirmed",
        exitCode: 0,
      },
    }),
  ];
  const result = applyVerdicts(findings, [{ id: "A", verdict: "confirmed" }]);
  assert.equal(result.kept[0]!.severity, "blocking");
});

test("a finding nobody checked keeps its severity", () => {
  // A finding with no verification block was never checked, which is
  // a different fact from a check that did not confirm.
  const findings = [finding({ id: "A", severity: "blocking" })];
  const result = applyVerdicts(findings, [{ id: "A", verdict: "confirmed" }]);
  assert.equal(result.kept[0]!.severity, "blocking");
});

test("a validator revision cannot lift the unverified cap back to Blocking", () => {
  const findings = [
    finding({
      id: "A",
      severity: "optional",
      verification: {
        description: "runs the failing test",
        interpreter: "sh",
        status: "unverified",
      },
    }),
  ];
  const result = applyVerdicts(findings, [
    { id: "A", verdict: "revised", severity: "blocking", reason: "it is real" },
  ]);
  assert.equal(result.kept[0]!.severity, "follow-up");
});

// --- stripRevisionAnnotation: differential pin -------------------------
//
// The linear scan replaced the anchored regex below. The reference is
// the old regex, kept here so a future divergence fails this test
// instead of surviving on a comment.

/** The pre-rewrite reference: the regex the linear scan replaced. */
function stripRevisionAnnotationReference(body: string): string {
  return body.replace(/\n*\(severity revised by challenge pass:[^\n]*\)[ \t]*$/, "");
}

/** A deterministic LCG (no Math.random) for the differential fuzz. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("stripRevisionAnnotation is exactly the regex it replaced", () => {
  const marker = "(severity revised by challenge pass:";
  const curated = [
    "",
    "plain body",
    `${marker} blocking → follow-up)`,
    `${marker} blocking → follow-up)  \t `,
    `prefix ${marker} blocking → follow-up) suffix`,
    `body\n\n\n${marker} blocking → follow-up)`,
    `body\r\n${marker} blocking → follow-up)`,
    `body\n${marker} a → b)\n${marker} c → d)`,
    `${marker} a → b`,
    `${marker} a → b) tail`,
    `${marker} a → b)\n`,
    `${marker}${"x".repeat(10_000)})${" ".repeat(5_000)}`,
    `${"\n".repeat(5_000)}${marker} a → b)`,
    `body\n${marker} a → b)\r`,
    `(${marker} a → b))`,
  ];
  for (const body of curated) {
    assert.equal(
      stripRevisionAnnotation(body),
      stripRevisionAnnotationReference(body),
      JSON.stringify(body.slice(0, 120)),
    );
  }
  const random = lcg(0xbadc0de);
  // The marker itself is a token in the alphabet: a 34-character literal
  // rarely assembles by chance, and a fuzz that never matches proves
  // nothing.
  const alphabet = [
    marker, ")", "(", "\n", "\n", " ", "\t", "\r", "a", "b", ":", "-", ">", "x",
  ];
  let matched = 0;
  for (let i = 0; i < 2000; i++) {
    const target = Math.floor(random() * 121);
    let body = "";
    while (body.length < target) {
      body += alphabet[Math.floor(random() * alphabet.length)]!;
    }
    body = body.slice(0, 120);
    if (stripRevisionAnnotation(body) !== body) matched += 1;
    assert.equal(
      stripRevisionAnnotation(body),
      stripRevisionAnnotationReference(body),
      JSON.stringify(body),
    );
  }
  assert.ok(matched > 0, "the fuzz must exercise at least one stripping case");
});
