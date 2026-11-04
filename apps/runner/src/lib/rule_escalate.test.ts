// Tests for the project-rule severity escalator. The escalator
// must promote findings whose bodies violate SKILL.md's
// payload-emoji rule to Blocking, and leave everything else alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import { escalateFindingsRegexOnly } from "./rule_escalate.ts";
import type { Finding } from "../types.ts";

test("escalateFindingsRegexOnly: emoji in code payload gets escalated to Blocking", () => {
  // Shaped after the boop-210 incident: a finding that calls out
  // the 🐾 emoji in a payload built by `rateLimitReply`. The
  // narrator downgraded it to Optional ("keep if intentional");
  // the escalator must promote it because the body violates
  // SKILL.md's payload-emoji rule. The body and anchor below are a
  // stand-in, not a snapshot of the current handler.go.
  const findings: Finding[] = [
    {
      id: "O-1",
      expert: "readability",
      severity: "optional",
      title: "emoji in reply body",
      body:
        "The reply body embeds a 🐾 emoji. Keep it if the voice is intentional, " +
        "but the rest of the codebase keeps emoji in chrome, not payloads — " +
        "a future localization pass will have to strip it. The reply is built " +
        "via fmt.Sprintf so it ends up in the GitHub comment.",
      path: "apps/receiver/internal/webhook/handler.go",
      line: 789,
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.severity, "blocking");
  assert.match(out[0]?.body || "", /SKILL\.md/);
  assert.equal(report.escalated, 1);
});

test("escalateFindingsRegexOnly: emoji in README is left alone (chrome is allowed)", () => {
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "readability",
      severity: "follow-up",
      title: "README header emoji",
      body: "The README starts with a 🐾 emoji. This is chrome usage and is fine.",
      path: "README.md",
      line: 1,
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out[0]?.severity, "follow-up");
  assert.equal(report.escalated, 0);
});

test("escalateFindingsRegexOnly: no emoji in body — left alone", () => {
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "magic number",
      body: "The literal 50 should be a constant. The function calls return fmt.Sprintf elsewhere.",
      path: "apps/receiver/internal/webhook/handler.go",
      line: 42,
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out[0]?.severity, "follow-up");
  assert.equal(report.escalated, 0);
});

test("escalateFindingsRegexOnly: emoji without code-path context is left alone", () => {
  // Emoji in a body that is not on a code path's payload —
  // e.g., a config / docs path.
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "config doc has emoji",
      body: "The 🐾 emoji in this config description is fine because it is documentation.",
      path: "apps/k8s/base/runner-config/skills/boop/SKILL.md",
      line: 1,
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out[0]?.severity, "follow-up");
  assert.equal(report.escalated, 0);
});

test("escalateFindingsRegexOnly: existing Blocking findings pass through unchanged", () => {
  const findings: Finding[] = [
    {
      id: "B-1",
      expert: "readability",
      severity: "blocking",
      title: "real bug",
      body: "No emoji here, just a real bug.",
      path: "apps/receiver/internal/store/installations.go",
      line: 191,
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out[0]?.severity, "blocking");
  assert.equal(out[0]?.body, "No emoji here, just a real bug.");
  assert.equal(report.escalated, 0);
});

test("escalateFindingsRegexOnly: missing fields are passed through", () => {
  const findings: Finding[] = [
    {
      id: "F-1",
      expert: "design-pattern",
      severity: "follow-up",
      title: "no path",
      body: "some body",
    },
  ];
  const { findings: out } = escalateFindingsRegexOnly(findings);
  assert.equal(out[0]?.severity, "follow-up");
});

test("escalateFindingsRegexOnly: a verified non-issue is never escalated (BOOP-360)", () => {
  // The body below hits every trigger the escalator reads — an emoji,
  // an apps/ path, a line, and the string-literal hint — but the
  // finding is a verification receipt, not a defect claim. The
  // short-circuit must fire: escalating one would relabel a passing
  // check as a Blocking finding, and nothing in the summary would
  // show the change (the tier never renders for a non-issue).
  const findings: Finding[] = [
    {
      id: "N-1",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The 🐾 marker in the k6 summary is unchanged; the run " +
        "finished byte-identical to develop via fmt.Sprintf output.",
      path: "apps/runner/scripts/k6.smoke.ts",
      line: 10,
      kind: "non-issue",
    },
  ];
  const { findings: out, report } = escalateFindingsRegexOnly(findings);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.severity, "info", "the receipt keeps its severity");
  assert.equal(out[0]?.body, findings[0].body, "the body is not annotated");
  assert.equal(report.escalated, 0);
});
