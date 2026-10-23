import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BADGE_BASE,
  TIER_COLORS,
  badge,
  confidenceBadge,
  inlineTierBadge,
  tierGroupBadge,
  verdictBadge,
} from "./badges.ts";

test("badge mints a shieldcn URL with readable alt text", () => {
  const out = badge("B1 Blocking", "finding", "critical");
  assert.match(out, /^!\[B1 Blocking: finding\]\(https:\/\/shieldcn\.dev\/badge\//);
  assert.ok(out.includes(`${BADGE_BASE}/badge/B1%20Blocking-finding-critical.svg?size=xs`));
});

test("badge encodes literal dashes and spaces for shieldcn", () => {
  const out = badge("Follow-up", "Follow-up", "important");
  assert.ok(out.includes("/badge/Follow--up-Follow--up-important.svg?size=xs"));
  const spaced = badge("Verdict", "Changes requested", "critical");
  assert.ok(spaced.includes("/badge/Verdict-Changes%20requested-critical.svg?size=xs"));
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

test("tierGroupBadge joins the id and the tier into one group image", () => {
  const b1 = tierGroupBadge("B1", "blocking");
  assert.equal(
    b1,
    "![B1 Blocking](https://shieldcn.dev/group/badge/B1-grey+badge/Blocking-critical.svg?size=xs&color=critical)",
  );
  // A dash in the tier is escaped as a literal dash, not split.
  assert.ok(
    tierGroupBadge("F2", "follow-up")?.includes(
      "/group/badge/F2-grey+badge/Follow--up-important.svg?size=xs&color=important",
    ),
  );
});

test("tierGroupBadge refuses an unknown tier or an empty id", () => {
  assert.equal(tierGroupBadge("B1", "mystery"), null);
  assert.equal(tierGroupBadge("", "blocking"), null);
});

test("every tier color is a color shieldcn knows", () => {
  // An unknown color name resolves to NO color upstream: the badge
  // would silently render in the neutral default instead of the
  // tier's hue. The names below are shieldcn's, not shields.io's.
  const known = new Set([
    "brightgreen",
    "green",
    "yellow",
    "orange",
    "red",
    "blue",
    "purple",
    "violet",
    "grey",
    "lightgrey",
    "critical",
    "important",
    "success",
    "informational",
    "inactive",
  ]);
  for (const [tier, color] of Object.entries(TIER_COLORS)) {
    assert.ok(known.has(color), `${tier} uses ${color}`);
  }
});

test("inlineTierBadge derives the tier from the narrator id", () => {
  const b1 = inlineTierBadge("B1");
  assert.ok(b1?.startsWith("![B1 Blocking]("), b1 ?? "null");
  assert.ok(inlineTierBadge("F2")?.includes("+badge/Follow--up-important.svg"));
  assert.ok(inlineTierBadge("O3")?.includes("+badge/Optional-success.svg"));
  assert.ok(inlineTierBadge("Q1")?.includes("+badge/Inquiry-violet.svg"));
  assert.ok(inlineTierBadge("I1")?.includes("+badge/Info-informational.svg"));
  // Canonical-shaped `B-1` normalizes to the same badge as `B1`.
  assert.equal(inlineTierBadge("B-1"), inlineTierBadge("B1"));
  // No id, unknown prefix → no badge (never guess a tier).
  assert.equal(inlineTierBadge(null), null);
  assert.equal(inlineTierBadge(""), null);
  assert.equal(inlineTierBadge("X9"), null);
});
