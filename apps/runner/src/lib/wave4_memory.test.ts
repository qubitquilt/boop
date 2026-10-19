// BOOP-324/325/326: the three Wave 4 memory features' wire contract.
//
// The properties pinned here are the ones the receiver's handlers
// and this runner's readers have to AGREE on. A mismatch between
// them is invisible: the read parses, the guard fails, and the
// feature reads as "no data" while the receiver holds rows.
//
//   - The list endpoints answer with a BARE ARRAY (not an object
//     envelope). A reader that guards on the wrong shape returns
//     null on a 200 with rows in it.
//   - The query parameters reach the URL. The third argument of
//     fetchRunJson is the FALLBACK, not a query object — passing
//     query params there silently drops them.
//   - The provenance POST sends finding_facts as a JSON OBJECT (the
//     receiver decodes it into a JSONB column).
//   - The finding key is SEMANTIC: the runner's per-run finding id
//     ("B-1") is positional, so keying the table on it would let
//     run two overwrite run one's row.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fetchApprovedMinedRules,
  buildMinedRulesBlock,
  postMinedRuleCandidate,
  parseMinedRuleCandidates,
  runMinedRulesMiner,
  MINED_RULES_MAX_CANDIDATES,
} from "./mined_rules.ts";
import {
  fetchRelevanceProvenance,
  postRelevanceProvenance,
  provenanceKey,
  recordRunProvenance,
  verdictForFinding,
} from "./relevance_provenance.ts";
import {
  fetchRiskAreasForRepo,
  findRiskAreasTouching,
  areasTouchingPath,
  normalizePath,
  postRiskArea,
  recordRunRiskAreas,
  changedLineRanges,
  capRiskAreas,
  buildRiskAreaBlock,
  RISK_AREAS_MAX_BLOCK,
} from "./risk_areas.ts";

const sent: Array<{ url: string; init: any }> = [];

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    dashboardUrl: "http://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-a-b-1-aaaaaaa",
    prOwner: "a",
    prRepo: "b",
    prNumber: 1,
    prHeadSha: "aaaaaaa",
    ...overrides,
  } as any;
}

function makeDeps(body: unknown, status = 200) {
  return {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url: string, init: any) => {
      sent.push({ url, init });
      return {
        status,
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
      };
    },
  } as any;
}

// --- BOOP-324: mined rules ----------------------------------------------

test("fetchApprovedMinedRules reads the receiver's bare-array answer", async () => {
  // The handler writes a top-level JSON array. A reader that
  // expected {rules: [...]} would find nothing here.
  sent.length = 0;
  const rules = await fetchApprovedMinedRules(
    makeCtx(),
    makeDeps([
      {
        id: 7,
        tenant_id: "acme",
        rule_body: "## Rule: validate lengths",
        source_prs: [42, 57],
        confidence: 0.85,
      },
    ]),
  );
  assert.ok(rules, "expected the array to be read");
  assert.equal(rules.length, 1);
  assert.equal(rules[0]!.id, 7);
  assert.equal(rules[0]!.rule_body, "## Rule: validate lengths");
  assert.deepEqual(rules[0]!.source_prs, [42, 57]);
});

test("fetchApprovedMinedRules sends ?approved=true in the URL", async () => {
  // The query params must reach the URL. The third argument of
  // fetchRunJson is the FALLBACK, not a query object.
  sent.length = 0;
  await fetchApprovedMinedRules(makeCtx(), makeDeps([]));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /\?approved=true$/);
});

test("fetchApprovedMinedRules returns null on an object envelope", async () => {
  // The wrong shape must be a visible null, not a silent empty
  // list that reads as "no rules exist".
  const rules = await fetchApprovedMinedRules(
    makeCtx(),
    makeDeps({ rules: [{ id: 1, rule_body: "x" }] }),
  );
  assert.equal(rules, null);
});

test("postMinedRuleCandidate reads the created rule's id from the 201 body", async () => {
  sent.length = 0;
  const id = await postMinedRuleCandidate(
    makeCtx(),
    makeDeps({ id: 99, rule_body: "## Rule" }, 201),
    { rule_body: "## Rule", source_prs: [1], confidence: 0.5 },
  );
  assert.equal(id, 99, "the real id, not a placeholder");
  assert.equal(sent[0]!.init.method, "POST");
  assert.equal(sent[0]!.init.headers["X-BOOP-Runner-Token"], "secret");
});

test("postMinedRuleCandidate returns null when the write did not land", async () => {
  const id = await postMinedRuleCandidate(
    makeCtx(),
    makeDeps("nope", 500),
    { rule_body: "## Rule", source_prs: [1], confidence: 0.5 },
  );
  assert.equal(id, null);
});

test("a 2xx with a malformed body does NOT retry the POST", async () => {
  // The mined-rules POST is a CREATE. A 2xx means the write
  // landed; a body that cannot be parsed must not send the POST
  // again, or the retry writes a second rule.
  sent.length = 0;
  let calls = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url: string, init: any) => {
      calls++;
      sent.push({ url, init });
      return { status: 201, text: async () => "<html>not json</html>" };
    },
  } as any;
  const id = await postMinedRuleCandidate(
    makeCtx(),
    deps,
    { rule_body: "## Rule", source_prs: [1], confidence: 0.5 },
  );
  assert.equal(calls, 1, "the POST was sent exactly once");
  assert.equal(id, null, "an unreadable answer means no id, not a second write");
});

test("a 2xx with an empty body does NOT retry the POST", async () => {
  sent.length = 0;
  let calls = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url: string, init: any) => {
      calls++;
      sent.push({ url, init });
      return { status: 204, text: async () => "" };
    },
  } as any;
  await postMinedRuleCandidate(
    makeCtx(),
    deps,
    { rule_body: "## Rule", source_prs: [1], confidence: 0.5 },
  );
  assert.equal(calls, 1, "the POST was sent exactly once");
});

test("buildMinedRulesBlock renders nothing when there are no rules", () => {
  assert.equal(buildMinedRulesBlock([]), "");
});

test("parseMinedRuleCandidates reads the miner's JSON answer", () => {
  const candidates = parseMinedRuleCandidates(
    JSON.stringify({
      candidates: [
        { rule_body: "## Rule: validate lengths", source_prs: [42], confidence: 0.85 },
      ],
    }),
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.rule_body, "## Rule: validate lengths");
  assert.deepEqual(candidates[0]!.source_prs, [42]);
  assert.equal(candidates[0]!.confidence, 0.85);
});

test("parseMinedRuleCandidates reads a fenced answer", () => {
  // The model wraps JSON in a fence often enough that the parser
  // must handle it.
  const candidates = parseMinedRuleCandidates(
    '```json\n{"candidates":[{"rule_body":"## Rule","source_prs":[1],"confidence":0.5}]}\n```',
  );
  assert.equal(candidates.length, 1);
});

test("parseMinedRuleCandidates rejects a broken candidate rather than a broken rule", () => {
  // A candidate with no body would render as an empty lens in every
  // later review; one with no source PRs has no provenance; one
  // with a confidence of 7 would sort above every real rule.
  const candidates = parseMinedRuleCandidates(
    JSON.stringify({
      candidates: [
        { rule_body: "", source_prs: [1], confidence: 0.5 },
        { rule_body: "## Rule", source_prs: [], confidence: 0.5 },
        { rule_body: "## Rule", source_prs: [1], confidence: 7 },
        { rule_body: "## Rule", source_prs: [1], confidence: 0.5 },
      ],
    }),
  );
  assert.equal(candidates.length, 1, "only the well-formed candidate survives");
});

test("parseMinedRuleCandidates returns nothing for a malformed answer", () => {
  assert.deepEqual(parseMinedRuleCandidates("not json"), []);
  assert.deepEqual(parseMinedRuleCandidates(""), []);
  assert.deepEqual(parseMinedRuleCandidates('{"candidates":"nope"}'), []);
});

test("parseMinedRuleCandidates caps the candidate count", () => {
  const many = {
    candidates: Array.from({ length: 20 }, (_, i) => ({
      rule_body: `## Rule ${i}`,
      source_prs: [i + 1],
      confidence: 0.5,
    })),
  };
  assert.equal(
    parseMinedRuleCandidates(JSON.stringify(many)).length,
    MINED_RULES_MAX_CANDIDATES,
  );
});

test("runMinedRulesMiner calls the model and returns the parsed candidates", async () => {
  // The miner used to build a prompt and return nothing, so the
  // feature was inert in production. The call must happen.
  let called = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async () => ({ status: 200, text: async () => "" }),
    callOpenRouter: async () => {
      called++;
      return {
        text: JSON.stringify({
          candidates: [{ rule_body: "## Rule", source_prs: [1], confidence: 0.5 }],
        }),
        durationMs: 10,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  } as any;
  const candidates = await runMinedRulesMiner(
    makeCtx({ openrouterModel: "some/model" }),
    deps,
    [
      { id: "B-1", expert: "e", severity: "info", title: "Null deref", body: "b",
        path: "src/a.ts", validatorVerdict: "confirmed" },
    ],
  );
  assert.equal(called, 1, "the miner called the model");
  assert.equal(candidates.length, 1);
});

test("runMinedRulesMiner is fail-open on a model failure", async () => {
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async () => ({ status: 200, text: async () => "" }),
    callOpenRouter: async () => {
      throw new Error("provider down");
    },
  } as any;
  const candidates = await runMinedRulesMiner(
    makeCtx({ openrouterModel: "some/model" }),
    deps,
    [
      { id: "B-1", expert: "e", severity: "info", title: "Null deref", body: "b",
        path: "src/a.ts", validatorVerdict: "confirmed" },
    ],
  );
  assert.deepEqual(candidates, [], "a failed call yields no candidates, not a failed review");
});

test("runMinedRulesMiner skips a finding the validator never judged", async () => {
  let called = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async () => ({ status: 200, text: async () => "" }),
    callOpenRouter: async () => {
      called++;
      return { text: '{"candidates":[]}', durationMs: 1 };
    },
  } as any;
  await runMinedRulesMiner(
    makeCtx({ openrouterModel: "some/model" }),
    deps,
    [{ id: "B-1", expert: "e", severity: "info", title: "Never judged", body: "b", path: "src/a.ts" }],
  );
  assert.equal(called, 0, "an unjudged finding is not an addressed one");
});

// --- BOOP-325: relevance provenance -------------------------------------

test("provenanceKey is semantic, not the per-run finding id", () => {
  const a = provenanceKey({ expert: "correctness", path: "src/a.ts", title: "Null deref" });
  const b = provenanceKey({ expert: "correctness", path: "src/a.ts", title: "Null deref" });
  assert.equal(a, b, "the same finding yields the same key");
  assert.match(a, /^k3:/, "the key carries a prefix");
  // The per-run id is positional: "B-1" in run one, "B-1" in run
  // two, for entirely different findings.
  const other = provenanceKey({ expert: "correctness", path: "src/b.ts", title: "Null deref" });
  assert.notEqual(a, other, "a different path is a different finding");
});

test("provenanceKey ignores a leading ./ and case differences", () => {
  const a = provenanceKey({ expert: "Correctness", path: "src/a.ts", title: "Null deref" });
  const b = provenanceKey({ expert: "correctness", path: "./src/a.ts", title: "null  deref" });
  assert.equal(a, b, "the same finding spelled two ways yields one key");
});

test("provenanceKey is empty without a path or a title", () => {
  assert.equal(provenanceKey({ expert: "correctness", title: "x" }), "");
  assert.equal(provenanceKey({ expert: "correctness", path: "src/a.ts" }), "");
});

test("fetchRelevanceProvenance sends the finding_key in the URL", async () => {
  sent.length = 0;
  await fetchRelevanceProvenance(makeCtx(), makeDeps({}), "k3:abc");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /\?finding_key=k3%3Aabc$/);
});

test("fetchRelevanceProvenance reads finding_facts as a JSON object", async () => {
  const record = await fetchRelevanceProvenance(
    makeCtx(),
    makeDeps({
      tenant_id: "acme",
      finding_key: "k3:abc",
      verdict: "rejected",
      finding_facts: { headline: "Null deref", rationale: "guarded" },
      decided_by: "alice",
      decided_at: "2026-10-19T00:00:00Z",
    }),
  );
  assert.ok(record);
  assert.equal(record.verdict, "rejected");
  assert.equal(record.finding_facts.headline, "Null deref");
  assert.equal(record.finding_facts.rationale, "guarded");
});

test("fetchRelevanceProvenance parses a stringified facts document", async () => {
  // A legacy row stored the document as a string. The reader must
  // parse it rather than treating the string as a record, which
  // would render every field undefined.
  const record = await fetchRelevanceProvenance(
    makeCtx(),
    makeDeps({
      finding_key: "k3:abc",
      verdict: "accepted",
      finding_facts: '{"headline":"Null deref"}',
    }),
  );
  assert.ok(record);
  assert.equal(record.finding_facts.headline, "Null deref");
});

test("fetchRelevanceProvenance rejects an unknown verdict", async () => {
  // The verdict is a closed vocabulary. Casting it unchecked would
  // let a fourth value through and render it as REVISED — a
  // decision the team never made.
  const record = await fetchRelevanceProvenance(
    makeCtx(),
    makeDeps({ finding_key: "k3:abc", verdict: "maybe" }),
  );
  assert.equal(record, null);
});

test("postRelevanceProvenance sends finding_facts as an object", async () => {
  sent.length = 0;
  const ok = await postRelevanceProvenance(
    makeCtx(),
    makeDeps({ finding_key: "k3:abc" }),
    "k3:abc",
    "accepted",
    { headline: "Null deref" },
  );
  assert.equal(ok, true);
  const body = JSON.parse(sent[0]!.init.body);
  assert.deepEqual(body.finding_facts, { headline: "Null deref" });
  assert.equal(typeof body.finding_facts, "object");
});

test("verdictForFinding maps the four validator verdicts distinctly", () => {
  const base = { id: "B-1", expert: "e", severity: "info" as const, title: "t", body: "b" };
  assert.equal(verdictForFinding({ ...base, validatorVerdict: "confirmed" }), "accepted");
  assert.equal(verdictForFinding({ ...base, validatorVerdict: "revised" }), "revised");
  assert.equal(verdictForFinding({ ...base, validatorVerdict: "rejected" }), "rejected");
  // A finding the validator never judged carries no verdict at all.
  // Recording that as "rejected" would put a rejection into the
  // table that the next review reads as the team's prior verdict.
  assert.equal(verdictForFinding({ ...base }), null);
  assert.equal(verdictForFinding({ ...base, validatorVerdict: "unavailable" }), null);
});

test("recordRunProvenance reports written, skipped, and failed counts", async () => {
  sent.length = 0;
  const counts = await recordRunProvenance(makeCtx(), makeDeps({ finding_key: "k3:abc" }), [
    // Confirmed and keyed: written.
    { id: "B-1", expert: "e", severity: "info", title: "Null deref", body: "b", path: "src/a.ts",
      validatorVerdict: "confirmed" },
    // Never judged: skipped, not written as a rejection.
    { id: "B-2", expert: "e", severity: "info", title: "Other", body: "b", path: "src/b.ts" },
    // No path: no semantic key, so skipped.
    { id: "B-3", expert: "e", severity: "info", title: "No path", body: "b",
      validatorVerdict: "confirmed" },
  ]);
  assert.equal(counts.written, 1, "one record written");
  assert.equal(counts.skipped, 2, "two skipped, not written");
  assert.equal(counts.failed, 0);
});

test("recordRunProvenance counts a failed write as failed, not written", async () => {
  const counts = await recordRunProvenance(makeCtx(), makeDeps("err", 500), [
    { id: "B-1", expert: "e", severity: "info", title: "Null deref", body: "b", path: "src/a.ts",
      validatorVerdict: "confirmed" },
  ]);
  assert.equal(counts.written, 0, "a rejected write is not a written record");
  assert.equal(counts.failed, 1);
});

// --- BOOP-326: risk areas ------------------------------------------------

test("fetchRiskAreasForRepo reads the receiver's bare-array answer", async () => {
  const areas = await fetchRiskAreasForRepo(
    makeCtx(),
    makeDeps([
      {
        tenant_id: "acme",
        owner: "a",
        repo: "b",
        path: "src/a.ts",
        line_start: 10,
        line_end: 14,
        fixing_pr: "a/b#1",
        bug_kind: "logic",
        severity_at_fix: "blocking",
        created_at: "2026-10-19T00:00:00Z",
      },
    ]),
  );
  assert.ok(areas);
  assert.equal(areas.length, 1);
  assert.equal(areas[0]!.path, "src/a.ts");
  assert.equal(areas[0]!.line_start, 10);
});

test("fetchRiskAreasForRepo sends owner and repo in the URL", async () => {
  sent.length = 0;
  await fetchRiskAreasForRepo(makeCtx(), makeDeps([]));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /\?owner=a&repo=b$/);
});

test("fetchRiskAreasForRepo returns null on an object envelope", async () => {
  const areas = await fetchRiskAreasForRepo(makeCtx(), makeDeps({ areas: [] }));
  assert.equal(areas, null);
});

test("normalizePath strips a leading ./ and a trailing slash", () => {
  assert.equal(normalizePath("./src/a.ts"), "src/a.ts");
  assert.equal(normalizePath("src/a.ts/"), "src/a.ts");
  assert.equal(normalizePath("  ./src/a.ts  "), "src/a.ts");
});

test("areasTouchingPath matches on OVERLAP, not the whole file", () => {
  const areas = [
    { path: "src/a.ts", line_start: 10, line_end: 14 } as any,
  ];
  // An edit inside the recorded range fires.
  assert.equal(areasTouchingPath(areas, "src/a.ts", 12, 13).length, 1);
  // An edit just below it fires (the ranges touch).
  assert.equal(areasTouchingPath(areas, "src/a.ts", 14, 20).length, 1);
  // An edit far away in the same file does NOT fire — a whole-file
  // comparison would fire here, which is the signal becoming noise.
  assert.equal(areasTouchingPath(areas, "src/a.ts", 200, 205).length, 0);
  // A different file does not fire.
  assert.equal(areasTouchingPath(areas, "src/b.ts", 12, 13).length, 0);
  // The path spelling does not decide it.
  assert.equal(areasTouchingPath(areas, "./src/a.ts", 12, 13).length, 1);
});

test("findRiskAreasTouching sends the path and line range in the URL", async () => {
  sent.length = 0;
  await findRiskAreasTouching(makeCtx(), makeDeps([]), "src/a.ts", 10, 20);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /path=src%2Fa\.ts/);
  assert.match(sent[0]!.url, /line_start=10/);
  assert.match(sent[0]!.url, /line_end=20/);
});

test("postRiskArea posts a JSON body and reports the outcome", async () => {
  sent.length = 0;
  const ok = await postRiskArea(
    makeCtx(),
    makeDeps({ tenant_id: "acme" }, 201),
    {
      owner: "a",
      repo: "b",
      path: "src/a.ts",
      line_start: 10,
      line_end: 14,
      fixing_pr: "a/b#1",
      bug_kind: "logic",
      severity_at_fix: "blocking",
    },
  );
  assert.equal(ok, true);
  const body = JSON.parse(sent[0]!.init.body);
  assert.equal(body.path, "src/a.ts");
  assert.equal(body.bug_kind, "logic");
});

test("recordRunRiskAreas records only posted findings the validator confirmed", async () => {
  sent.length = 0;
  const counts = await recordRunRiskAreas(makeCtx(), makeDeps({ tenant_id: "acme" }, 201), [
    // Confirmed, posted, located: written.
    { id: "B-1", expert: "e", severity: "blocking", title: "Null deref", body: "b",
      path: "src/a.ts", line: 12, validatorVerdict: "confirmed" },
    // Rejected by the kill filter: skipped.
    { id: "B-2", expert: "e", severity: "blocking", title: "Other", body: "b",
      path: "src/b.ts", line: 5, rejected_reason: "no path:line",
      validatorVerdict: "confirmed" },
    // Never judged: skipped.
    { id: "B-3", expert: "e", severity: "blocking", title: "Third", body: "b",
      path: "src/c.ts", line: 7 },
    // No location: skipped.
    { id: "B-4", expert: "e", severity: "blocking", title: "Fourth", body: "b",
      validatorVerdict: "confirmed" },
  ]);
  assert.equal(counts.written, 1);
  assert.equal(counts.skipped, 3);
  assert.equal(counts.failed, 0);
});

test("recordRunRiskAreas maps the severity onto the column's vocabulary", async () => {
  sent.length = 0;
  await recordRunRiskAreas(makeCtx(), makeDeps({ tenant_id: "acme" }, 201), [
    { id: "B-1", expert: "e", severity: "follow-up", title: "t", body: "b",
      path: "src/a.ts", line: 12, validatorVerdict: "confirmed" },
  ]);
  const body = JSON.parse(sent[0]!.init.body);
  assert.equal(body.severity_at_fix, "follow-up");
});

test("changedLineRanges reads the touched ranges per path from the diff", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,0 +11,3 @@",
    "+added one",
    "+added two",
    "+added three",
    "@@ -100,0 +104,1 @@",
    "+added later",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -5,0 +6,1 @@",
    "+added",
  ].join("\n");
  const ranges = await changedLineRanges(
    (async () => ({ stdout: diff, exitCode: 0 })) as any,
    "/work/repo",
    "main...head",
  );
  assert.equal(ranges.size, 2);
  assert.deepEqual(ranges.get("src/a.ts"), [
    { start: 11, end: 13 },
    { start: 104, end: 104 },
  ]);
  assert.deepEqual(ranges.get("src/b.ts"), [{ start: 6, end: 6 }]);
});

test("changedLineRanges is empty on a git failure", async () => {
  const ranges = await changedLineRanges(
    (async () => {
      throw new Error("git failed");
    }) as any,
    "/work/repo",
    "main...head",
  );
  assert.equal(ranges.size, 0);
});

test("the risk-area block is capped at RISK_AREAS_MAX_BLOCK", () => {
  // The cap is what stops the block growing with the repo's bug
  // history — it is prepended to every expert prompt. A test that
  // only asserted the constant's value would not notice the cap
  // being removed from the code that uses it, so this builds more
  // areas than the cap allows and checks the CAPPED LIST is
  // bounded.
  const many = Array.from({ length: RISK_AREAS_MAX_BLOCK + 5 }, (_, i) => ({
    path: "src/a.ts",
    line_start: i + 1,
    line_end: i + 1,
    fixing_pr: "a/b#1",
    bug_kind: "logic" as const,
    severity_at_fix: "info" as const,
  }));
  const capped = capRiskAreas(many);
  assert.equal(capped.length, RISK_AREAS_MAX_BLOCK);
  // The block renders exactly the capped list.
  const entries = buildRiskAreaBlock(capped)
    .split("\n")
    .filter((l) => l.startsWith("- **"));
  assert.equal(entries.length, RISK_AREAS_MAX_BLOCK);
});

test("RISK_AREAS_MAX_BLOCK bounds what the prompt block carries", () => {
  // The cap is prepended to every expert prompt, so it stays small
  // enough for a prompt.
  assert.ok(RISK_AREAS_MAX_BLOCK > 0);
  assert.ok(RISK_AREAS_MAX_BLOCK <= 50, "the cap stays small enough for a prompt");
});
