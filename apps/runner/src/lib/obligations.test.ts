// BOOP-319: the obligations pass.
//
// The contract this file pins:
//
//   1. The scan's JSON becomes reliance triples, and the pass's
//      budget is the verifier count.
//   2. A verifier must physically read both ends. A verdict from a
//      call that did not is discarded — the property is settled by the
//      code on both sides, and an answer that never looked at it is
//      not evidence.
//   3. A violated obligation becomes a finding that survives the
//      kill filter: a finding with no path:line is dropped, so the
//      violation has to carry the line.
//   4. The pass is fail-open: a failure anywhere costs findings, never
//      the review.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OBLIGATIONS_MAX_VERIFIERS,
  buildObligationScanPrompt,
  parseObligations,
  parseVerdict,
  runObligationsPass,
  verifyObligation,
} from "./obligations.ts";
import { killFilter } from "./kill_filter.ts";
import { buildAgentTools } from "./tools.ts";
import { createReadCoverage, hasOpenedPath } from "./reading_coverage.ts";
import type { Ctx, Deps } from "../types.ts";

const TRIPLE = {
  where: "src/a.ts",
  reliesOn: "src/b.ts",
  property: "the caller keeps the cache key in sync with the value",
};

/** A second reliance, so a throw on the first does not end the pass. */
const SECOND_TRIPLE = {
  where: "src/c.ts",
  reliesOn: "src/d.ts",
  property: "the second one still gets checked",
};

const CTX = {
  prBaseRef: "main",
  prHeadSha: "a".repeat(40),
  paths: { repoDir: "/work/repo" },
  openrouterModel: "test-model",
  // The tools have to be on: without them a verifier cannot read a
  // file, so no verdict can be trusted.
  toolsEnabled: true,
  execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  fs: {
    readFile: async () => "file body\n",
    writeFile: async () => {},
    unlink: async () => {},
    mkdir: async () => {},
    rm: async () => {},
  },
} as unknown as Ctx;

const VERDICT_OK = JSON.stringify({
  verdict: "violated",
  reason: "the key is not updated",
  line: 42,
});

/**
 * makeDeps fakes the model. The fake marks the paths it "read" on the
 * read tracker the runner handed it, which is what the read_file tool
 * does. The tool-to-tracker handoff itself is covered by a test that
 * drives the real tool.
 */
function makeDeps(opts: {
  scan?: string;
  verify?: (obligation: { where: string; reliesOn: string }) => {
    text: string;
    reads?: string[];
    /** The verifier ran a whole-range diff. */
    readAll?: boolean;
    throw?: boolean;
  };
}) {
  const calls: Array<{ stage?: string; prompt: string }> = [];
  const startedWithResolved: number[] = [];
  let resolved = 0;
  const deps = {
    callOpenRouter: async (
      prompt: string,
      callOpts: {
        stage?: string;
        readCoverage?: { readFiles: Set<string>; openedFiles: Set<string> };
      },
    ) => {
      calls.push({ stage: callOpts.stage, prompt });
      if (callOpts.stage === "obligations:scan") {
        return { text: opts.scan ?? JSON.stringify({ obligations: [TRIPLE] }), model: "m" };
      }
      // How many verifiers had already resolved when this one
      // started. Sequential verification would see 0, 1, 2, ...; the
      // pass runs them together, so every one starts with 0.
      startedWithResolved.push(resolved);
      const parsed = parseObligations(opts.scan ?? "");
      const obligation = parsed[0] ?? TRIPLE;
      const outcome = opts.verify?.(obligation) ?? {
        text: JSON.stringify({ verdict: "holds", reason: "it holds" }),
      };
      if (outcome.throw) throw new Error("the verifier blew up");
      // The read tool's effect: the paths the verifier OPENED. The
      // trust rule asks that question, and a diff does not answer it.
      for (const p of outcome.reads ?? []) {
        callOpts.readCoverage?.openedFiles.add(p);
      }
      if (outcome.readAll && callOpts.readCoverage) {
        callOpts.readCoverage.readAll = true;
      }
      // The verifier is only resolved once the call returns, so a
      // verifier that starts later sees the count of the ones that
      // already finished.
      await Promise.resolve();
      resolved++;
      return { text: outcome.text, model: "m" };
    },
    paths: { repoDir: "/work/repo", configSrc: "/config" },
    fs: {
      readFile: async () => "file body\n",
      writeFile: async () => {},
      unlink: async () => {},
      mkdir: async () => {},
      rm: async () => {},
    },
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    log: () => {},
    errlog: () => {},
  } as unknown as Deps;
  return { deps, calls, startedWithResolved };
}

test("the obligation prompt names an unavailable range when no scope was established", () => {
  // Coordinates exist, but the run did not establish a scope. The
  // prompt must not derive `base...head` for the model to run.
  const prompt = buildObligationScanPrompt(CTX, {
    paths: { repoDir: "/work/repo" },
  } as never);
  assert.match(prompt, /\(unavailable — do not run git_diff\)/);
});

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

test("an unusable scan yields no triples", () => {
  assert.deepEqual(parseObligations(null), []);
  assert.deepEqual(parseObligations("not json"), []);
  assert.deepEqual(parseObligations(JSON.stringify({})), []);
});

test("the verdict parser accepts only the three verdicts", () => {
  // A violation names its anchor. One that does not cannot be
  // posted — the kill filter drops a finding with no path:line — so
  // the parser treats it as unusable rather than producing a finding
  // that is silently lost.
  assert.deepEqual(parseVerdict('{"verdict":"violated","reason":"x","line":7}'), {
    verdict: "violated",
    reason: "x",
    line: 7,
  });
  assert.equal(parseVerdict('{"verdict":"violated","reason":"x"}'), null);
  assert.equal(parseVerdict('{"verdict":"maybe","reason":"x"}'), null);
  // The line must be a positive integer. A truthy non-integer would
  // ride past the pass guard and die in the kill filter, which is the
  // silent-loss shape this file exists to prevent.
  for (const line of ["0", "4.5", '"42"', "null", "true"]) {
    assert.equal(
      parseVerdict(`{"verdict":"violated","reason":"x","line":${line}}`),
      null,
      `a line of ${line} is not an anchor`,
    );
  }
  // A line that is not a number at all is dropped, and a verdict
  // that does not need an anchor still stands.
  assert.deepEqual(
    parseVerdict('{"verdict":"holds","reason":"x","line":"nope"}'),
    { verdict: "holds", reason: "x" },
  );
  assert.equal(parseVerdict('{"verdict":"holds"}'), null);
  assert.equal(parseVerdict("not json"), null);
});

test("a verifier that opened both ends is trusted", async () => {
  const { deps } = makeDeps({
    verify: () => ({ text: VERDICT_OK, reads: ["src/a.ts", "src/b.ts"] }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.trusted, true);
  assert.equal(verdict.trusted ? verdict.verdict : null, "violated");
});

test("a verifier that did not open both ends is not trusted", async () => {
  const { deps } = makeDeps({
    verify: () => ({ text: VERDICT_OK, reads: ["src/a.ts"] }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.trusted, false);
});

test("a path-scoped diff does not count as opening the file", async () => {
  // The diff shows the CHANGES to a file, not the file. A verifier
  // that ran a diff and never opened the file has not read the
  // reliance, and the trust rule must not take the diff for an open.
  const { deps } = makeDeps({
    verify: () => ({ text: VERDICT_OK, reads: [] }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.trusted, false);
});

test("a whole-range diff does not count as opening the ends", async () => {
  // The diff covers the review's range. A path the scan invented may
  // be outside it entirely, so a whole-range read says nothing about
  // it.
  //
  // The flag goes on the tracker the VERIFIER's tools write to — the
  // one `verifyObligation` creates — and not on the caller's. The
  // verifier replaces the caller's tracker with its own, so a flag
  // set on the caller's never reached the check, and the test passed
  // with or without the short-circuit it was named for.
  const { deps } = makeDeps({
    verify: (_obligation) => ({ text: VERDICT_OK, reads: [], readAll: true }),
  });
  const verdict = await verifyObligation(TRIPLE, CTX, deps);
  assert.equal(verdict.trusted, false);
});

test("the read tracker the verifier created is the one the tools write to", async () => {
  // The fake above writes the coverage by hand, so nothing exercised
  // the handoff between the tools the runner builds and the tracker
  // it checks. This drives the real read_file tool against a stubbed
  // filesystem: one absolute path and one "./"-prefixed path, the two
  // shapes a model actually uses.
  const readFiles = new Set<string>();
  const deps = {
    callOpenRouter: async () => ({ text: "{}", model: "m" }),
    paths: { repoDir: "/work/repo", configSrc: "/config" },
    fs: {
      readFile: async (p: string) => {
        readFiles.add(p);
        return "file body\n";
      },
      writeFile: async () => {},
      unlink: async () => {},
      mkdir: async () => {},
      rm: async () => {},
    },
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    log: () => {},
    errlog: () => {},
  } as unknown as Deps;
  const coverage = createReadCoverage();
  const tools = buildAgentTools(CTX, { ...deps, readCoverage: coverage } as Deps);
  const readFile = tools.find(
    (t) => (t as { function?: { name?: string } }).function?.name === "read_file",
  ) as { function: { execute: (args: { path: string }) => Promise<unknown> } } | undefined;
  assert.ok(readFile, "the review surface must register read_file");
  await readFile.function.execute({ path: "/work/repo/src/a.ts" });
  await readFile.function.execute({ path: "./src/b.ts" });
  // The tracker holds repo-relative paths, whichever shape the
  // model used.
  assert.ok(coverage.readFiles.has("src/a.ts"), "the absolute path must normalize to the repo-relative key");
  assert.ok(coverage.readFiles.has("src/b.ts"));
  // And the obligations check reads the same tracker.
  assert.equal(hasOpenedPath(coverage, "src/a.ts", "/work/repo"), true);
  assert.equal(hasOpenedPath(coverage, "src/b.ts", "/work/repo"), true);
  assert.equal(hasOpenedPath(coverage, "src/c.ts", "/work/repo"), false);
});

test("a violated obligation becomes a finding that survives the kill filter", async () => {
  const { deps } = makeDeps({
    verify: () => ({ text: VERDICT_OK, reads: ["src/a.ts", "src/b.ts"] }),
  });
  const findings = await runObligationsPass(CTX, deps);
  assert.equal(findings.length, 1);
  const finding = findings[0]!;
  assert.equal(finding.expert, "coupled-invariants");
  assert.equal(finding.path, "src/a.ts");
  // The line is the anchor: the kill filter drops a finding with no
  // path:line, so a violation without one never reaches the author.
  assert.equal(finding.line, 42);
  assert.match(finding.title, /the cache key in sync/);
  assert.match(finding.body, /src\/b\.ts/);
  assert.match(finding.body, /the key is not updated/);
  // Follow-up, not Blocking: a false positive that blocks a merge
  // costs more than one that asks for attention.
  assert.equal(finding.severity, "follow-up");
  // And it survives the filter that runs next.
  const kept = killFilter(findings);
  assert.equal(kept.findings.length, 1, "the kill filter must keep it");
  assert.equal(kept.rejected.length, 0);
});

test("a violation with no line does not become a finding", async () => {
  // A finding with no path:line is dropped by the kill filter, so a
  // violation the verifier could not anchor never reaches the author.
  const { deps } = makeDeps({
    verify: () => ({
      text: JSON.stringify({ verdict: "violated", reason: "the key drifts" }),
      reads: ["src/a.ts", "src/b.ts"],
    }),
  });
  assert.deepEqual(await runObligationsPass(CTX, deps), []);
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
    verify: () => ({ text: VERDICT_OK, reads: [] }),
  });
  assert.deepEqual(await runObligationsPass(CTX, deps), []);
});

test("a verifier that throws is skipped and the pass continues", async () => {
  // The second half of the name is the part a single triple cannot
  // see: a throw on the first verifier must not take the second one
  // with it.
  let verifiers = 0;
  const { deps } = makeDeps({
    scan: JSON.stringify({ obligations: [TRIPLE, SECOND_TRIPLE] }),
    verify: () => {
      verifiers += 1;
      return verifiers === 1
        ? { text: "", throw: true }
        : { text: VERDICT_OK, reads: [SECOND_TRIPLE.where, SECOND_TRIPLE.reliesOn] };
    },
  });
  // Fail-open: the pass yields the second finding rather than
  // throwing, and the first one is simply skipped.
  const findings = await runObligationsPass(CTX, deps);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, SECOND_TRIPLE.where);
});

test("without tools the pass spends no call at all", async () => {
  // Without read_file a verifier cannot open a file, so no verdict
  // can be trusted — and the pass would spend the scan plus five
  // verifier calls to learn that.
  const { deps, calls } = makeDeps();
  const noTools = { ...CTX, toolsEnabled: false } as Ctx;
  assert.deepEqual(await runObligationsPass(noTools, deps), []);
  assert.equal(calls.length, 0, "no call may be made without tools");
});

test("the pass verifies at most its budget", async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    where: `a${i}.ts`,
    reliesOn: `b${i}.ts`,
    property: "p",
  }));
  const { deps, calls } = makeDeps({ scan: JSON.stringify({ obligations: many }) });
  await runObligationsPass(CTX, deps);
  const verifies = calls.filter((c) => c.stage === "obligations:verify");
  assert.equal(verifies.length, OBLIGATIONS_MAX_VERIFIERS);
});

test("the verifiers run together, not one at a time", async () => {
  // Awaited one at a time, five of them against a 120 s ceiling would
  // add ten minutes of runner wall clock to a review.
  const many = Array.from({ length: 5 }, (_, i) => ({
    where: `a${i}.ts`,
    reliesOn: `b${i}.ts`,
    property: "p",
  }));
  const { deps, startedWithResolved } = makeDeps({
    scan: JSON.stringify({ obligations: many }),
  });
  await runObligationsPass(CTX, deps);
  assert.equal(startedWithResolved.length, 5);
  assert.deepEqual(
    startedWithResolved,
    [0, 0, 0, 0, 0],
    "every verifier must start before any of them resolves",
  );
});
