// #1006: live attempt comparison on frozen inputs.
//
// The bar:
//   - both attempts carry input/configuration/code digests and
//     provider/model in the report;
//   - matching uses the existing cross-run provenance identity, not the
//     positional per-run finding id;
//   - added, removed, changed and unchanged findings are reported;
//   - different frozen inputs are reported as non-comparable;
//   - a source read failure is null, never an empty list.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  compareAttemptFindings,
  comparisonFinding,
  fetchAttemptFindings,
  recordAttemptComparison,
} from "./attempt_compare.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "correctness",
    severity: "blocking",
    title: "null dereference",
    body: "the guard is missing",
    path: "src/a.ts",
    line: 10,
    ...overrides,
  };
}

const sourceAttempt = {
  attempt: 1,
  inputDigest: "a".repeat(64),
  configurationDigest: "b".repeat(64),
  codeDigest: "abc1234",
  sourceRunID: "boop-acme-boop-7-abc1234",
  model: "vendor/old",
  provider: "openrouter",
};

const targetAttempt = {
  attempt: 2,
  inputDigest: "a".repeat(64),
  configurationDigest: "c".repeat(64),
  codeDigest: "abc1234",
  model: "vendor/new",
  provider: "openrouter",
};

test("the report records both attempts' digests, lineage and provider/model (#1006)", () => {
  const report = compareAttemptFindings([finding()], [finding()], sourceAttempt, targetAttempt, "run-1");
  assert.equal(report.kind, "attempt-comparison");
  assert.equal(report.source_attempt, 1);
  assert.equal(report.target_attempt, 2);
  assert.equal(report.input_digest, sourceAttempt.inputDigest);
  assert.equal(report.source_input_digest, sourceAttempt.inputDigest);
  assert.equal(report.configuration_digest, targetAttempt.configurationDigest);
  assert.equal(report.source_configuration_digest, sourceAttempt.configurationDigest);
  assert.equal(report.code_digest, "abc1234");
  assert.equal(report.source_code_digest, "abc1234");
  assert.equal(report.inputs_match, true);
  assert.equal(report.model, "vendor/new");
  assert.equal(report.source_model, "vendor/old");
  assert.equal(report.provider, "openrouter");
});

test("the comparison matches on the existing cross-run identity, not finding id (#1006)", () => {
  // The per-run ids are positional and differ; the provenance key is the
  // same issue. The report must pair them.
  const report = compareAttemptFindings(
    [finding({ id: "B-1" })],
    [finding({ id: "F-9" })],
    sourceAttempt,
    targetAttempt,
    "run-1",
  );
  assert.equal(report.counts.unchanged, 1);
  assert.equal(report.counts.added, 0);
  assert.equal(report.counts.removed, 0);
});

test("a changed severity is a changed finding naming the field (#1006)", () => {
  const report = compareAttemptFindings(
    [finding({ severity: "blocking" })],
    [finding({ severity: "follow-up" })],
    sourceAttempt,
    targetAttempt,
    "run-1",
  );
  assert.equal(report.counts.changed, 1);
  assert.deepEqual(report.findings.changed[0]?.fields, ["severity"]);
  assert.equal(report.counts.unchanged, 0);
});

test("added and removed findings are reported separately (#1006)", () => {
  const source = [finding({ title: "old issue" })];
  const target = [finding({ title: "new issue" })];
  const report = compareAttemptFindings(source, target, sourceAttempt, targetAttempt, "run-1");
  assert.equal(report.counts.added, 1);
  assert.equal(report.counts.removed, 1);
  assert.equal(report.findings.added[0]?.headline, "new issue");
  assert.equal(report.findings.removed[0]?.headline, "old issue");
});

test("changed source inputs make the pair non-comparable (#1006)", () => {
  const report = compareAttemptFindings(
    [finding()],
    [finding()],
    sourceAttempt,
    { ...targetAttempt, inputDigest: "d".repeat(64) },
    "run-1",
  );
  assert.equal(report.inputs_match, false);
});

test("a finding with no stable identity is reported unkeyed, not guessed (#1006)", () => {
  const row = comparisonFinding(finding({ path: "", title: "" }));
  assert.equal(row.key, "");
  const report = compareAttemptFindings(
    [finding({ path: "", title: "" })],
    [finding({ path: "", title: "" })],
    sourceAttempt,
    targetAttempt,
    "run-1",
  );
  assert.equal(report.findings.unkeyed.source.length, 1);
  assert.equal(report.findings.unkeyed.target.length, 1);
  assert.equal(report.counts.unchanged, 0);
});

function depsWith(respond: (url: string, init: RequestInit) => { status: number; body?: string }) {
  const calls: { url: string; method?: string; body?: string }[] = [];
  const deps = {
    fetchImpl: async (url: string, init: RequestInit = {}) => {
      calls.push({
        url: String(url),
        method: init.method,
        body: typeof init.body === "string" ? init.body : undefined,
      });
      const res = respond(String(url), init);
      return {
        status: res.status,
        text: async () => res.body ?? "",
      } as unknown as Response;
    },
    env: {},
    log: () => {},
    errlog: () => {},
  } as unknown as Pick<Deps, "fetchImpl" | "log" | "errlog"> & { env: Record<string, string> };
  return { deps, calls };
}

const ctx = {
  dashboardUrl: "http://receiver:8080",
  dashboardToken: "runner-token",
  jobName: "boop-acme-boop-7-abc1234",
} as unknown as Ctx;

test("fetchAttemptFindings reads the source attempt snapshot (#1006)", async () => {
  const { deps, calls } = depsWith(() => ({
    status: 200,
    body: JSON.stringify({ findings: [{ id: "B-1", lens: "correctness", severity: "blocking", headline: "x", rationale: "y", path: "a.ts", line: 3 }] }),
  }));
  const rows = await fetchAttemptFindings(ctx, deps, 1);
  assert.equal(rows?.length, 1);
  assert.equal(rows?.[0]?.title, "x");
  assert.equal(calls[0]?.url, "http://receiver:8080/api/runs/boop-acme-boop-7-abc1234/attempts/1/findings");
});

test("a failed source read is null, not an empty list (#1006)", async () => {
  const { deps } = depsWith(() => ({ status: 503 }));
  assert.equal(await fetchAttemptFindings(ctx, deps, 1), null);
});

test("recordAttemptComparison posts the report with lineage (#1006)", async () => {
  const report = compareAttemptFindings([finding()], [finding()], sourceAttempt, targetAttempt, "run-1");
  const { deps, calls } = depsWith(() => ({ status: 200, body: "{}" }));
  assert.equal(await recordAttemptComparison(ctx, deps, 2, report), true);
  assert.equal(calls[0]?.url, "http://receiver:8080/api/runs/boop-acme-boop-7-abc1234/attempts/2/comparison");
  const sent = JSON.parse(calls[0]?.body ?? "{}") as { source_attempt?: number; report?: { kind?: string } };
  assert.equal(sent.source_attempt, 1);
  assert.equal(sent.report?.kind, "attempt-comparison");
});

test("duplicate provenance keys keep their multiplicity (#1006)", () => {
  // The provenance key is line-independent; two findings on different
  // lines can share it. Neither may disappear from the report.
  const source = [
    finding({ id: "B-1", line: 10, title: "same title" }),
    finding({ id: "B-2", line: 20, title: "same title" }),
  ];
  const target = [
    finding({ id: "F-1", line: 10, title: "same title" }),
    finding({ id: "F-2", line: 20, title: "same title", severity: "follow-up" }),
    finding({ id: "F-3", line: 30, title: "same title" }),
  ];
  const report = compareAttemptFindings(source, target, sourceAttempt, targetAttempt, "run-1");
  assert.equal(report.counts.source, 2);
  assert.equal(report.counts.target, 3);
  assert.equal(report.counts.unchanged, 1);
  assert.equal(report.counts.changed, 1);
  assert.equal(report.counts.added, 1);
  assert.equal(report.counts.removed, 0);
  assert.deepEqual(report.findings.changed[0]?.fields, ["severity"]);
  assert.equal(report.findings.added[0]?.id, "F-3");
});
