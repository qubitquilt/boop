import { test } from "node:test";
import assert from "node:assert/strict";

import { killFilter, detectTestGapClusters, isTestGapTitle } from "./kill_filter.ts";
import type { Finding } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

function finding(overrides: Partial<Finding>): Finding {
  return {
    id: "f",
    expert: "x",
    severity: "info",
    title: "title",
    body: "a body with at least five words here",
    ...overrides,
  };
}

test("killFilter: drops findings with no path:line", () => {
  const out = killFilter([
    finding({ id: "ok", path: "a.ts", line: 1 }),
    finding({ id: "no-path", line: 1 }),
    finding({ id: "no-line", path: "a.ts" }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].id, "ok");
  assert.equal(out.rejected.length, 2);
  const reasons = out.rejected.map((f) => f.rejected_reason).sort(compareCodeUnit);
  assert.deepEqual(reasons, ["no path:line", "no path:line"]);
});

test("killFilter: drops findings with body under 5 words", () => {
  const out = killFilter([
    finding({ id: "ok", body: "five words is the minimum threshold here", path: "a.ts", line: 1 }),
    finding({ id: "short1", body: "tiny", path: "b.ts", line: 2 }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].id, "ok");
  assert.equal(out.rejected.length, 1);
  assert.match(out.rejected[0].rejected_reason || "", /body under 5 words/);
});

test("killFilter: keeps findings with longer bodies", () => {
  const long = "this is a sufficiently long body that the kill filter will keep";
  const out = killFilter([
    finding({ id: "ok", body: long, path: "a.ts", line: 1 }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.rejected.length, 0);
});

test("killFilter: empty input is a no-op", () => {
  const out = killFilter([]);
  assert.equal(out.findings.length, 0);
  assert.equal(out.rejected.length, 0);
  assert.equal(out.keptCount, 0);
  assert.equal(out.rejectedCount, 0);
});

test("killFilter: tallies emitted = kept + rejected", () => {
  const out = killFilter([
    finding({ id: "1", path: "a.ts", line: 1 }),
    finding({ id: "2" }),
    finding({ id: "3", body: "tiny" }),
  ]);
  assert.equal(out.keptCount, 1);
  assert.equal(out.rejectedCount, 2);
});

// --- BOOP-360 / ADR-RETRO-C-04: verified non-issues survive --------------

test("killFilter: a verified non-issue with no anchor survives the no-anchor rule (BOOP-360)", () => {
  // The #25551 shape: the k6 observation had no path:line — the
  // verification IS the finding — and the kill filter's no-anchor
  // drop erased it from the run.
  const out = killFilter([
    finding({
      id: "k6-verified",
      kind: "non-issue",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop, so nothing is filed here.",
      // no path, no line
    }),
    finding({ id: "orphan", title: "some orphan" }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].id, "k6-verified");
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0].reject_stage, "kill_filter.no_anchor");
  // The counts keep the non-issue apart from the kept findings.
  assert.equal(out.nonIssueCount, 1);
  assert.equal(out.keptCount, 0);
  assert.equal(out.rejectedCount, 1);
  // The tally: emitted == kept + non_issues + rejected.
  assert.equal(
    out.keptCount + out.nonIssueCount + out.rejectedCount,
    2,
  );
});

test("killFilter: a non-issue is still subject to the too-short rule", () => {
  // Only the no-anchor rule gains an exemption (ADR-RETRO-C-04);
  // a stub body is noise whatever kind it claims.
  const out = killFilter([
    finding({ id: "stub", kind: "non-issue", body: "tiny" }),
  ]);
  assert.equal(out.findings.length, 0);
  assert.equal(out.nonIssueCount, 0);
  assert.match(out.rejected[0].rejected_reason || "", /body under 5 words/);
});

test("killFilter: a non-issue with a full anchor survives and counts by kind (BOOP-360)", () => {
  // A non-issue whose anchor happens to be a full path:line clears
  // every rule and survives — but it is still a non-issue, so the
  // kind-based count includes it and the kept tally does not.
  const out = killFilter([
    finding({
      id: "anchored",
      kind: "non-issue",
      path: "scripts/k6.smoke.ts",
      line: 10,
      body: "the k6 run finished byte-identical to develop",
    }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.nonIssueCount, 1);
  assert.equal(out.keptCount, 0);
});

// --- BOOP-73: sibling test-gap consolidation signal ---------------------

test("isTestGapTitle: gap-class titles match, topic-only titles do not", () => {
  // Gap class: topic (test/coverage) + a lack cue.
  assert.equal(isTestGapTitle("Route registration table has no coverage test"), true);
  assert.equal(isTestGapTitle("Cross-tenant repo access path not explicitly tested"), true);
  assert.equal(isTestGapTitle("LoadByTags coverage unverified through the entry point"), true);
  // Topic without a lack cue ("add tests here") is not a gap.
  assert.equal(isTestGapTitle("Add tests for the retry path"), false);
  assert.equal(isTestGapTitle("Coverage report should be attached"), false);
  // Lack cue without the topic is not a test gap.
  assert.equal(isTestGapTitle("No error handling in the parser"), false);
});

test("detectTestGapClusters: 3 same-shape test-gap findings in one package form one cluster", () => {
  // The canon#5 shape: same theme, different anchors, one
  // parent directory.
  const cluster = detectTestGapClusters([
    finding({ id: "F2", severity: "follow-up", title: "Route registration table has no coverage test", path: "internal/apiserver/server.go", line: 75 }),
    finding({ id: "F4", severity: "follow-up", title: "Cross-tenant repo access path not explicitly tested", path: "internal/apiserver/endpoints.go", line: 115 }),
    finding({ id: "F5", severity: "follow-up", title: "LoadByTags coverage unverified through the entry point", path: "internal/apiserver/server.go", line: 95 }),
  ]);
  assert.equal(cluster.length, 1);
  assert.equal(cluster[0].theme, "test-gap");
  assert.equal(cluster[0].severity, "follow-up");
  assert.deepEqual(cluster[0].ids, ["F2", "F4", "F5"]);
  assert.deepEqual(cluster[0].paths, [
    "internal/apiserver/server.go",
    "internal/apiserver/endpoints.go",
    "internal/apiserver/server.go",
  ]);
});

test("detectTestGapClusters: below three siblings, different directories, severities, or themes → no cluster", () => {
  // Two siblings is noise, not a theme.
  assert.equal(detectTestGapClusters([
    finding({ id: "a", severity: "follow-up", title: "No coverage test for the route matrix", path: "internal/apiserver/server.go", line: 1 }),
    finding({ id: "b", severity: "follow-up", title: "No coverage test for the route matrix", path: "internal/apiserver/endpoints.go", line: 2 }),
  ]).length, 0);
  // Different parent directories → different subsystems.
  assert.equal(detectTestGapClusters([
    finding({ id: "a", severity: "follow-up", title: "No coverage test", path: "internal/apiserver/server.go", line: 1 }),
    finding({ id: "b", severity: "follow-up", title: "No coverage test", path: "internal/rulesvc/rulesvc.go", line: 2 }),
    finding({ id: "c", severity: "follow-up", title: "No coverage test", path: "internal/store/store.go", line: 3 }),
  ]).length, 0);
  // Mixed severities never merge (the matrix finding keeps the
  // highest sibling's severity; a cluster must not blur tiers).
  assert.equal(detectTestGapClusters([
    finding({ id: "a", severity: "blocking", title: "No coverage test", path: "internal/apiserver/server.go", line: 1 }),
    finding({ id: "b", severity: "follow-up", title: "No coverage test", path: "internal/apiserver/endpoints.go", line: 2 }),
    finding({ id: "c", severity: "blocking", title: "No coverage test", path: "internal/apiserver/main.go", line: 3 }),
  ]).length, 0);
  // Findings that merely share a file are not a theme.
  assert.equal(detectTestGapClusters([
    finding({ id: "a", severity: "info", title: "Naming nit in the parser", path: "internal/apiserver/server.go", line: 1 }),
    finding({ id: "b", severity: "info", title: "Magic value in the parser", path: "internal/apiserver/server.go", line: 2 }),
    finding({ id: "c", severity: "info", title: "Silent fallback in the parser", path: "internal/apiserver/server.go", line: 3 }),
  ]).length, 0);
  // Pathless findings never cluster.
  assert.equal(detectTestGapClusters([
    finding({ id: "a", severity: "info", title: "No coverage test" }),
    finding({ id: "b", severity: "info", title: "No coverage test" }),
    finding({ id: "c", severity: "info", title: "No coverage test" }),
  ]).length, 0);
});