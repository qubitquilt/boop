// BOOP-319: the obligations pass.
//
// The contract this file pins:
//
//   1. The scan's JSON becomes reliance triples, and the pass is
//      bounded.
//   2. A verifier must physically read both ends. A verdict from a
//      call that did not is discarded — the property is settled by the
//      code on both sides, and an answer that never looked at it is
//      not evidence.
//   3. A violated obligation becomes a finding; everything else
//      becomes nothing.
//   4. The pass is fail-open: a failure anywhere costs findings, never
//      the review.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OBLIGATIONS_MAX_TRIPLES,
  OBLIGATIONS_MAX_VERIFIERS,
  parseObligations,
  parseVerdict,
  runObligationsPass,
  verifyObligation,
} from "./obligations.ts";
import type { Ctx, Deps, ReadCoverageLike } from "../types.ts";

const TRIPLE = {
  where: "src/a.ts",
  reliesOn: "src/b.ts",
  property: "the caller keeps the cache key in sync with the value",
};

const CTX = {
  prBaseRef: "main",
  prHeadSha: "a".repeat(40),
  paths: { repoDir: "/work/repo" },
  openrouterModel: "test-model",
} as unknown as Ctx;

/**
 * makeDeps fakes the model. The fake marks the paths it "read" on the
 * read tracker the runner handed it, which is what the read_file tool
 * would do.
 */
function makeDeps(opts: {
  scan?: string;
  verify?: (obligation: { where: string; reliesOn: string }) => {
    text: string;
    reads?: string[];
    throw?: boolean;
  };
}) {
  const calls: Array<{ stage?: string; prompt: string }> = [];
  const deps = {
    callOpenRouter: async (prompt: string, callOpts: { stage?: string; readCoverage?: ReadCoverageLike }) => {
      calls.push({ stage: callOpts.stage, prompt });
      if (callOpts.stage === "obligations:scan") {
        return { text: opts.scan ?? JSON.stringify({ obligations: [TRIPLE] }), model: "m" };
      }
      const parsed = parseObligations(opts.scan ?? "");
      const obligation = parsed[0] ?? TRIPLE;
      const outcome = opts.verify?.(obligation) ?? { text: JSON.stringify({ verdict: "holds", reason: "it holds" }) };
      if (outcome.throw) throw new Error("the verifier blew up");
      // The read tool's effect: the paths the verifier looked at.
      for (const p of outcome.reads ?? []) {
        callOpts.readCoverage?.readFiles.add(p);
      }
      return { text: outcome.text, model: "m" };
    },
    paths: { repoDir: "/work/repo", configSrc: "/config" },
    fs: { readFile: async () => "" },
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    log: () => {},
    errlog: () => {},
  } as unknown as Deps;
  return { deps, calls };
}

test("the scan's JSON becomes reliance triples", () => {
  const triples = parseObligations(
    JSON.stringify({ obligations: [TRIPLE, { where: "a.ts" }] }),
  );
  assert.equal(triples.length, 1);
  assert.deepEqual(triples[0], TRIPLE);
});

test("a triple whose two ends are the same file is dropped", () => {
  // A single file cannot hold a cross-location reliance.
  const triples = parseObligations(
    JSON.stringify({
      obligations: [{ ...TRIPLE, reliesOn: TRIPLE.where }],
    }),
  );
  assert.deepEqual(triples, []);
});

test("the scan is bounded", () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    where: `a${i}.ts`,
    reliesOn: `b${i}.ts`,
    property: "p",
  }));
  assert.equal(
    parseObligations(JSON.stringify({ obligations: many })).length,
    OBLIGATIONS_MAX_TRIPLES,
  );
});

test("an unusable scan yields no triples", () => {
  assert.deepEqual(parseObligations(null), []);
  assert.deepEqual(parseObligations("not json"), []);
  assert.deepEqual(parseObligations(JSON.stringify({})), []);
});

test("the verdict parser accepts only the three verdicts", () => {
  assert.deepEqual(parseVerdict('{"verdict":"violated","reason":"x"}'), {
    verdict: "violated",
    reason: "x",
  });
  assert.equal(parseVerdict('{"verdict":"maybe","reason":"x"}'), null);
  assert.equal(parseVerdict('{"verdict":"holds"}'), null);
  assert.equal(parseVerdict("not json"), null);
});

test("a verifier that read both ends is trusted", async () => {
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "violated", reason: "the key is not updated" }),
      reads: ["src/a.ts", "src/b.ts"],
    }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.verdict, "violated");
  assert.equal(verdict.readBothEnds, true);
});

test("a verifier that did not read both ends is not trusted", async () => {
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "violated", reason: "the key is not updated" }),
      reads: ["src/a.ts"],
    }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.readBothEnds, false);
});

test("a violated obligation becomes a finding", async () => {
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "violated", reason: "the key is not updated" }),
      reads: ["src/a.ts", "src/b.ts"],
    }),
  });
  const findings = await runObligationsPass(CTX, deps);
  assert.equal(findings.length, 1);
  const finding = findings[0]!;
  assert.equal(finding.expert, "coupled-invariants");
  assert.equal(finding.path, "src/a.ts");
  assert.match(finding.title, /the cache key in sync/);
  assert.match(finding.body, /src\/b\.ts/);
  assert.match(finding.body, /the key is not updated/);
  // Follow-up, not Blocking: a false positive that blocks a merge
  // costs more than one that asks for attention.
  assert.equal(finding.severity, "follow-up");
});

test("an obligation that holds becomes nothing", async () => {
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "holds", reason: "they agree" }),
      reads: ["src/a.ts", "src/b.ts"],
    }),
  });
  assert.deepEqual(await runObligationsPass(CTX, deps), []);
});

test("a violation nobody read is not a finding", async () => {
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "violated", reason: "trust me" }),
      reads: [],
    }),
  });
  assert.deepEqual(await runObligationsPass(CTX, deps), []);
});

test("a verifier that throws is skipped and the pass continues", async () => {
  const { deps } = makeDeps({ verify: () => ({ text: "", throw: true }) });
  // Fail-open: the pass yields nothing rather than throwing.
  assert.deepEqual(await runObligationsPass(CTX, deps), []);
});

test("the pass is bounded by the verifier budget", async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    where: `a${i}.ts`,
    reliesOn: `b${i}.ts`,
    property: "p",
  }));
  const { deps, calls } = makeDeps({ scan: JSON.stringify({ obligations: many }) });
  const findings = await runObligationsPass(CTX, deps);
  // The scan is one call; the verifiers are capped.
  const verifies = calls.filter((c) => c.stage === "obligations:verify");
  assert.equal(verifies.length, OBLIGATIONS_MAX_VERIFIERS);
  assert.ok(findings.length <= OBLIGATIONS_MAX_VERIFIERS);
});
