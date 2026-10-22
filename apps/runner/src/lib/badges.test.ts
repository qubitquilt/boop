import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BADGE_BASE,
  badge,
  confidenceBadge,
  inlineTierBadge,
  verdictBadge,
} from "./badges.ts";

test("badge mints a shields flat-square URL with readable alt text", () => {
  const out = badge("B1 Blocking", "finding", "critical");
  assert.match(out, /^!\[B1 Blocking: finding\]\(https:\/\/img\.shields\.io/);
  assert.ok(out.includes(`${BADGE_BASE}/B1%20Blocking-finding-critical?style=flat-square`));
});

test("badge encodes literal dashes and spaces for shields", () => {
  const out = badge("Follow-up", "Follow-up", "important");
  assert.ok(out.includes("/Follow--up-Follow--up-important?style=flat-square"));
  const spaced = badge("Verdict", "Changes requested", "critical");
  assert.ok(spaced.includes("/Verdict-Changes%20requested-critical?style=flat-square"));
});

test("confidenceBadge maps the three values to distinct colors", () => {
  assert.ok(confidenceBadge("high").includes("-brightgreen"));
  assert.ok(confidenceBadge("medium").includes("-yellow"));
  assert.ok(confidenceBadge("low").includes("-critical"));
  // An unknown value degrades to medium.
  assert.equal(confidenceBadge("banana"), confidenceBadge("medium"));
});

test("verdictBadge maps the three verdicts", () => {
  assert.ok(verdictBadge("approved").includes("Approved-brightgreen"));
  assert.ok(verdictBadge("changes-requested").includes("Changes%20requested-critical"));
  assert.ok(verdictBadge("commented").includes("Commented-blue"));
});

test("inlineTierBadge derives the tier from the narrator id", () => {
  const b1 = inlineTierBadge("B1");
  assert.ok(b1?.startsWith("![B1 Blocking]("), b1 ?? "null");
  assert.ok(inlineTierBadge("F2")?.includes("Follow--up-important"));
  assert.ok(inlineTierBadge("O3")?.includes("Optional-success"));
  assert.ok(inlineTierBadge("Q1")?.includes("Inquiry-blueviolet"));
  // Canonical-shaped `B-1` normalizes to the same badge as `B1`.
  assert.equal(inlineTierBadge("B-1"), inlineTierBadge("B1"));
  // No id, unknown prefix → no badge (never guess a tier).
  assert.equal(inlineTierBadge(null), null);
  assert.equal(inlineTierBadge(""), null);
  assert.equal(inlineTierBadge("X9"), null);
});
