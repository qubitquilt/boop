// Tests for the range partition (BOOP-1373).
//
// The partition is the stage that makes a coverage miss impossible
// to express: every changed range belongs to exactly one packet, and
// the coverage report is the set equality that proves it. These
// tests pin the behavior the ticket owes:
//
//   1. Every changed range lands in exactly one packet.
//   2. A range no contract card owns rejects the plan.
//   3. Contracts sharing a primary bundle share a packet.
//   4. The packet ceiling is reported, never silently applied.
//   5. The partition is deterministic.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

import {
  PACKET_CEILING,
  partitionRanges,
  readCeiling,
  resolveCeiling,
} from "./range_partition.ts";
import {
  alwaysOnBundlesForContractKind,
  configureResolvedBundles,
  configureResolvedSkills,
} from "./experts/registry.ts";
import { rangePartitionSubStage } from "./workflow_context_stages.ts";
import type {
  ContractAssignment,
  ContractCard,
  ContractKind,
  Ctx,
  Deps,
  State,
} from "../types.ts";
import type { ChangedLineRange } from "./git.ts";

afterEach(() => {
  configureResolvedBundles(null);
  configureResolvedSkills(null);
});

// A card builder with the fields the partition reads.
function card(
  contract: string,
  kind: ContractKind,
  files: string[],
): ContractCard {
  return {
    contract,
    kind,
    files,
    callers: [],
    workflow: "the review",
    change: "it changed",
    ranges: [],
  };
}

// An assignment builder with the fields the partition reads.
//
// The bundle list mirrors the real assignment shape: the always-on
// bundle for the contract's kind first, then the model's choice.
// Bundles that appear in the always-on set are not duplicated.
function assignment(contract: string, kind: ContractKind, bundles: string[]): ContractAssignment {
  const alwaysOn = alwaysOnBundlesForContractKind(kind);
  const merged = [...alwaysOn];
  for (const b of bundles) {
    if (!merged.includes(b)) merged.push(b);
  }
  return { contract, kind, bundles: merged, selected: null, degraded: false };
}

// A ranges map from a path to its ranges.
function ranges(entries: Array<[string, ChangedLineRange[]]>): Map<string, ChangedLineRange[]> {
  return new Map(entries);
}

test("every changed range lands in exactly one packet", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["src/b.ts", [{ start: 5, end: 8 }, { start: 20, end: 30 }]],
      ]),
      cards: [card("a", "api", ["src/a.ts"]), card("b", "behavior", ["src/b.ts"])],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "behavior", ["failure"]),
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.coverage.changedRanges, 3);
  assert.equal(plan.coverage.assignedRanges, 3);
  assert.equal(plan.coverage.complete, true);

  // Every range appears exactly once across the packets.
  const seen = new Set<string>();
  for (const packet of plan.packets) {
    for (const r of packet.ranges) {
      const key = `${r.path}:${r.start}:${r.end}`;
      assert.equal(seen.has(key), false, `the range ${key} was assigned twice`);
      seen.add(key);
    }
  }
  assert.equal(seen.size, 3);
});

test("a range repeated in the input is not in exactly one packet", () => {
  const result = partitionRanges(
    {
      // The same range twice in one path's list. The set equality
      // still holds (one distinct range, one assigned), so only the
      // exactly-once half of the contract can reject it.
      ranges: ranges([["src/a.ts", [{ start: 1, end: 10 }, { start: 1, end: 10 }]]]),
      cards: [card("a", "api", ["src/a.ts"])],
      assignments: [assignment("a", "api", ["maintainability"])],
    },
    8,
  );

  assert.equal(result.ok, false);
  const plan = result.plan!;
  assert.equal(plan.coverage.changedRanges, 1);
  assert.equal(plan.coverage.assignedRanges, 1);
  assert.equal(plan.coverage.complete, false);
});

test("BOOP-1395: a range no contract card owns is covered by same-directory or always-on-bucket, and rejects only when no eligible bundle applies", () => {
  const sameDir = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        // No card owns this path, but src/a.ts is in the same directory.
        ["src/orphan.ts", [{ start: 3, end: 4 }]],
      ]),
      cards: [card("a", "api", ["src/a.ts"])],
      assignments: [assignment("a", "api", ["failure", "maintainability"])],
    },
    8,
  );

  assert.equal(sameDir.ok, true, sameDir.reason);
  const sameDirPlan = sameDir.plan!;
  assert.equal(sameDirPlan.coverage.complete, true);
  assert.equal(sameDirPlan.coverage.changedRanges, 2);
  assert.equal(sameDirPlan.coverage.assignedRanges, 2);
  assert.equal(sameDirPlan.packets.length, 1);
  const orphanRule = sameDirPlan.ownership?.find((o) => o.path === "src/orphan.ts");
  assert.equal(orphanRule?.rule, "same-directory");
  assert.equal(orphanRule?.owner, "a");
  assert.equal(orphanRule?.packet, 0);

  // When a bound bundle menu excludes the always-on fallback bundle
  // and no sibling contract shares the directory, the unowned range
  // stays unassigned and rejects the plan.
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "free",
      quota: 3,
      bundles: [{ name: "failure", eligible_skills: ["silent-fallbacks"] }],
    }),
  );
  const restricted = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["other/orphan.ts", [{ start: 3, end: 4 }]],
      ]),
      cards: [card("a", "api", ["src/a.ts"])],
      assignments: [assignment("a", "api", ["failure"])],
    },
    8,
  );
  assert.equal(restricted.ok, false);
  assert.match(restricted.reason, /unassigned/);
  assert.equal(restricted.plan!.coverage.complete, false);
  assert.equal(restricted.plan!.coverage.changedRanges, 2);
  assert.equal(restricted.plan!.coverage.assignedRanges, 1);
});

test("contracts sharing a primary bundle share a packet", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["src/b.ts", [{ start: 1, end: 10 }]],
        ["src/c.ts", [{ start: 1, end: 10 }]],
      ]),
      cards: [
        card("a", "api", ["src/a.ts"]),
        card("b", "api", ["src/b.ts"]),
        // ops kind has no always-on bundle, so the assigned bundle
        // becomes its primary without a maintainability prefix.
        card("c", "ops", ["src/c.ts"]),
      ],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "api", ["maintainability"]),
        assignment("c", "ops", ["failure"]),
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 2);

  const maintainability = plan.packets.find((p) => p.bundles[0] === "maintainability");
  assert.ok(maintainability, "the maintainability packet is missing");
  assert.deepEqual(maintainability.contracts, ["a", "b"]);
  assert.equal(maintainability.ranges.length, 2);

  const failure = plan.packets.find((p) => p.bundles[0] === "failure");
  assert.ok(failure, "the failure packet is missing");
  assert.deepEqual(failure.contracts, ["c"]);
  assert.equal(failure.ranges.length, 1);
});

test("the packet ceiling is reported, never silently applied", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["src/b.ts", [{ start: 1, end: 10 }]],
        ["src/c.ts", [{ start: 1, end: 10 }]],
      ]),
      cards: [
        card("a", "api", ["src/a.ts"]),
        // ops has no always-on bundle; each gets a unique primary
        // without the maintainability prefix.
        card("b", "ops", ["src/b.ts"]),
        card("c", "ops", ["src/c.ts"]),
      ],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "ops", ["failure"]),
        assignment("c", "ops", ["interface"]),
      ],
    },
    2,
  );

  // Three packets against a ceiling of two: the plan says so
  // instead of dropping a packet.
  assert.equal(result.ok, false);
  assert.match(result.reason, /ceiling/);
  const plan = result.plan!;
  assert.equal(plan.ceilingExceeded, true);
  assert.equal(plan.ceiling, 2);
  assert.equal(plan.packets.length, 3);
  // The coverage still holds: the rejection is about the ceiling,
  // not about a missing range.
  assert.equal(plan.coverage.complete, true);
});

test("a ceiling-less plan reports no ceiling and does not exceed one", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["src/b.ts", [{ start: 1, end: 10 }]],
      ]),
      cards: [card("a", "api", ["src/a.ts"]), card("b", "behavior", ["src/b.ts"])],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "behavior", ["failure"]),
      ],
    },
    // No Job quota and a tier the ladder does not name: no ceiling.
    null,
  );

  // The plan is accepted on coverage alone, and it says "no ceiling"
  // with the same null a serialized plan carries, not Infinity.
  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.ceiling, null);
  assert.equal(plan.ceilingExceeded, false);
});

test("the partition is deterministic", () => {
  const input = {
    ranges: ranges([
      ["src/a.ts", [{ start: 1, end: 10 }]],
      ["src/b.ts", [{ start: 1, end: 10 }]],
    ]),
    cards: [card("a", "api", ["src/a.ts"]), card("b", "behavior", ["src/b.ts"])],
    assignments: [
      assignment("a", "api", ["maintainability"]),
      assignment("b", "behavior", ["failure"]),
    ],
  };

  const first = partitionRanges(input, 8);
  const second = partitionRanges(input, 8);
  assert.deepEqual(first, second);
});

test("a contract with no assignment falls back to its always-on bundle", () => {
  const result = partitionRanges(
    {
      ranges: ranges([["src/a.ts", [{ start: 1, end: 10 }]]]),
      cards: [card("a", "api", ["src/a.ts"])],
      assignments: [],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 1);
  // The api kind's always-on bundle is maintainability.
  assert.equal(plan.packets[0]!.bundles[0], "maintainability");
});

test("a path two cards own goes to the first card, and only once", () => {
  const result = partitionRanges(
    {
      ranges: ranges([["src/shared.ts", [{ start: 1, end: 10 }]]]),
      // Card b uses ops kind (no always-on bundle) so the two cards
      // get distinct primary bundles and separate packets.
      cards: [card("a", "api", ["src/shared.ts"]), card("b", "ops", ["src/shared.ts"])],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "ops", ["failure"]),
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.coverage.assignedRanges, 1);
  assert.equal(plan.coverage.complete, true);
  // The range belongs to the first card's packet.
  const owner = plan.packets.find((p) =>
    p.ranges.some((r) => r.path === "src/shared.ts"),
  );
  assert.ok(owner);
  assert.deepEqual(owner.contracts, ["a"]);
});

test("a card with no file of its own gets no packet", () => {
  const result = partitionRanges(
    {
      ranges: ranges([["src/a.ts", [{ start: 1, end: 10 }]]]),
      // Card b uses ops kind (no always-on bundle) so it gets its own
      // bundle group; cards that share maintainability would be in the
      // same packet regardless of ranges.
      cards: [card("a", "api", ["src/a.ts"]), card("b", "ops", ["src/other.ts"])],
      assignments: [
        assignment("a", "api", ["maintainability"]),
        assignment("b", "ops", ["failure"]),
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 1);
  assert.deepEqual(plan.packets[0]!.contracts, ["a"]);
});

test("readCeiling reads a usable number and rejects the rest", () => {
  assert.equal(readCeiling("8"), 8);
  assert.equal(readCeiling(" 3 "), 3);
  assert.equal(readCeiling(undefined), null);
  assert.equal(readCeiling(""), null);
  assert.equal(readCeiling("abc"), null);
  assert.equal(readCeiling("0"), null);
  assert.equal(readCeiling("-2"), null);
});

test("resolveCeiling prefers the Job's ceiling over the tier ladder", () => {
  assert.equal(resolveCeiling("5", "team"), 5);
  assert.equal(resolveCeiling(null, "team"), PACKET_CEILING.team);
  assert.equal(resolveCeiling(undefined, "free"), PACKET_CEILING.free);
  assert.equal(resolveCeiling(null, "enterprise"), PACKET_CEILING.enterprise);
  // A tier the ladder does not name, and no Job ceiling: no ceiling.
  assert.equal(resolveCeiling(null, "unknown_tier"), null);
  assert.equal(resolveCeiling(null, null), null);
});

test("the tier ladder is the one the receiver carries", () => {
  assert.deepEqual(
    { ...PACKET_CEILING },
    { free: 3, team: 5, business: 8, enterprise: 12 },
  );
});

// --- the stage -----------------------------------------------------------

/**
 * A deps seam whose git call returns the diff hunks the ranges are
 * read from. The `git diff --unified=0` output is the real shape the
 * runner parses.
 */
function makeDeps(hunks: string): { deps: Deps; logs: string[] } {
  const logs: string[] = [];
  const deps = {
    execFile: async (_cmd: string, args: string[]) => {
      // The range read is the only git call the stage makes.
      if (args.includes("--unified=0")) {
        return { stdout: hunks, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    log: (tag: string, msg: string) => {
      logs.push(`${tag}: ${msg}`);
    },
    errlog: (tag: string, msg: string) => {
      logs.push(`${tag}: ${msg}`);
    },
  } as unknown as Deps;
  return { deps, logs };
}

// The hunks `git diff --unified=0` emits for two changed files.
const TWO_FILE_HUNKS = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -0,0 +1,10 @@",
  "+one",
  "diff --git a/src/b.ts b/src/b.ts",
  "--- a/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -0,0 +5,8 @@",
  "+two",
  "",
].join("\n");

test("the stage builds a plan whose coverage is complete", async () => {
  const { deps } = makeDeps(TWO_FILE_HUNKS);
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts", "src/b.ts"], crossChecked: false },
  } as unknown as Ctx;
  // Card b uses ops kind (no always-on bundle), so the two cards
  // get distinct primary bundles and separate packets.
  const state: State = {
    contractCards: [card("a", "api", ["src/a.ts"]), card("b", "ops", ["src/b.ts"])],
    contractAssignments: [
      assignment("a", "api", ["maintainability"]),
      assignment("b", "ops", ["failure"]),
    ],
  };

  const result = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(result);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.plan?.coverage.changedRanges, 2);
  assert.equal(result.plan?.coverage.assignedRanges, 2);
  assert.equal(result.plan?.coverage.complete, true);
  assert.equal(result.plan?.packets.length, 2);
});

test("BOOP-1395: the stage covers an unowned sibling file and rejects when no eligible fallback bundle exists", async () => {
  const { deps } = makeDeps(TWO_FILE_HUNKS);
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts", "src/b.ts"], crossChecked: false },
  } as unknown as Ctx;
  // Only one card: src/b.ts shares src/ with card a so it joins card a's packet.
  const state: State = {
    contractCards: [card("a", "api", ["src/a.ts"])],
    contractAssignments: [assignment("a", "api", ["maintainability"])],
  };

  const covered = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(covered);
  assert.equal(covered.ok, true, covered.reason);
  assert.equal(covered.plan?.coverage.complete, true);
  assert.equal(
    covered.plan?.ownership?.find((o) => o.path === "src/b.ts")?.rule,
    "same-directory",
  );

  // When a card owns a path but resolves no concern bundle, the stage
  // still rejects the plan cleanly.
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "free",
      quota: 3,
      bundles: [{ name: "failure", eligible_skills: ["silent-fallbacks"] }],
    }),
  );
  const opsState: State = {
    contractCards: [card("a", "ops", ["src/a.ts"])],
    contractAssignments: [assignment("a", "ops", [])],
  };
  const rejected = await rangePartitionSubStage(ctx, deps, {}, opsState);
  assert.ok(rejected);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.plan?.coverage.complete, false);
});

test("the plan's reason names both causes when both are present", async () => {
  // Two different reasons a range can go unassigned: a card that owns
  // the path but resolves no concern bundle, and a path no card owns.
  // When both happen the reason has to name both, or an operator fixes
  // one cause and finds the other waiting.
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "free",
      quota: 3,
      bundles: [{ name: "failure", eligible_skills: ["silent-fallbacks"] }],
    }),
  );
  const hunks = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -0,0 +1,10 @@",
    "+one",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -0,0 +5,8 @@",
    "+two",
    "diff --git a/other/c.ts b/other/c.ts",
    "--- a/other/c.ts",
    "+++ b/other/c.ts",
    "@@ -0,0 +2,3 @@",
    "+three",
    "",
  ].join("\n");
  const { deps } = makeDeps(hunks);
  const ctx = {
    repoDir: "/repo",
    scope: {
      range: "base...head",
      changedFiles: ["src/a.ts", "src/b.ts", "other/c.ts"],
      crossChecked: false,
    },
  } as unknown as Ctx;
  const state: State = {
    contractCards: [
      card("a", "api", ["src/a.ts"]),
      card("b", "ops", ["src/b.ts"]),
    ],
    contractAssignments: [
      assignment("a", "api", ["failure"]),
      assignment("b", "ops", []),
    ],
  };

  const result = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(result);
  assert.equal(result.ok, false);
  assert.match(result.reason, /resolved no concern bundle/);
  assert.match(result.reason, /no contract owns/);
  assert.equal(result.plan?.coverage.complete, false);
});

test("the stage with no scope produces no plan", async () => {
  const { deps, logs } = makeDeps(TWO_FILE_HUNKS);
  const result = await rangePartitionSubStage(
    { repoDir: "/repo" } as unknown as Ctx,
    deps,
    {},
    {},
  );
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);
  assert.match(result.reason, /scope/);
  assert.ok(logs.some((l) => l.includes("no review scope")));
});

test("the stage with no contract cards produces no plan", async () => {
  const { deps, logs } = makeDeps(TWO_FILE_HUNKS);
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts"], crossChecked: false },
  } as unknown as Ctx;
  const result = await rangePartitionSubStage(ctx, deps, {}, {});
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);
  assert.match(result.reason, /contract card/);
  assert.ok(logs.some((l) => l.includes("no contract cards")));
});

test("the stage applies the Job's packet ceiling", async () => {
  const { deps } = makeDeps(TWO_FILE_HUNKS);
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts", "src/b.ts"], crossChecked: false },
    // The Job carries the tier's ceiling.
    skillQuota: "1",
  } as unknown as Ctx;
  // Card b uses ops kind (no always-on bundle) so the two cards
  // get distinct primary bundles and two packets.
  const state: State = {
    contractCards: [card("a", "api", ["src/a.ts"]), card("b", "ops", ["src/b.ts"])],
    contractAssignments: [
      assignment("a", "api", ["maintainability"]),
      assignment("b", "ops", ["failure"]),
    ],
  };

  const result = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(result);
  // Two packets against a ceiling of one: rejected, and the packets
  // are still all there.
  assert.equal(result.ok, false);
  assert.match(result.reason, /ceiling/);
  assert.equal(result.plan?.packets.length, 2);
  assert.equal(result.plan?.coverage.complete, true);
});

test("the stage reports no ceiling when neither the Job nor the tier names one", async () => {
  const { deps } = makeDeps(TWO_FILE_HUNKS);
  // No `skillQuota`, and a tier the ladder does not name: the run has
  // no ceiling, and the stage passes that through as null rather than
  // handing the partition an Infinity.
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts", "src/b.ts"], crossChecked: false },
    skillsTier: "unknown_tier",
  } as unknown as Ctx;
  // Card b uses ops kind (no always-on bundle) so the two cards
  // get distinct primary bundles and two packets.
  const state: State = {
    contractCards: [card("a", "api", ["src/a.ts"]), card("b", "ops", ["src/b.ts"])],
    contractAssignments: [
      assignment("a", "api", ["maintainability"]),
      assignment("b", "ops", ["failure"]),
    ],
  };

  const result = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(result);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.plan?.ceiling, null);
  assert.equal(result.plan?.ceilingExceeded, false);
});

test("the stage applies the tier ladder ceiling when there is no Job quota", async () => {
  const { deps } = makeDeps(TWO_FILE_HUNKS);
  // No Job quota, but a named tier: the stage should use the ladder
  // value for that tier.
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/a.ts", "src/b.ts"], crossChecked: false },
    skillsTier: "business",
  } as unknown as Ctx;
  const state: State = {
    contractCards: [card("a", "api", ["src/a.ts"]), card("b", "ops", ["src/b.ts"])],
    contractAssignments: [
      assignment("a", "api", ["maintainability"]),
      assignment("b", "ops", ["failure"]),
    ],
  };

  const result = await rangePartitionSubStage(ctx, deps, {}, state);
  assert.ok(result);
  assert.equal(result.plan?.ceiling, 8);
  // Two packets against a business ceiling of 8: well within bounds.
  assert.equal(result.plan?.ceilingExceeded, false);
});

test("BOOP-1394: a packet carries the assignment's selected bundle first and keeps always-on", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/a.ts", [{ start: 1, end: 10 }]],
        ["src/b.ts", [{ start: 1, end: 10 }]],
        ["src/c.ts", [{ start: 1, end: 10 }]],
      ]),
      cards: [
        card("a", "api", ["src/a.ts"]),
        card("b", "api", ["src/b.ts"]),
        card("c", "ops", ["src/c.ts"]),
      ],
      assignments: [
        // Selected bundle first, always-on second.
        { contract: "a", kind: "api", bundles: ["failure", "maintainability"], selected: "failure", degraded: false },
        // Even if a caller passes always-on first in `bundles`, `selected` still leads.
        { contract: "b", kind: "api", bundles: ["maintainability", "behavior"], selected: "behavior", degraded: false },
        // A kind with no always-on bundle still gets its selected bundle.
        { contract: "c", kind: "ops", bundles: ["boundaries"], selected: "boundaries", degraded: false },
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 3);
  assert.deepEqual(plan.packets[0]!.bundles, ["failure", "maintainability"]);
  assert.deepEqual(plan.packets[1]!.bundles, ["behavior", "maintainability"]);
  assert.deepEqual(plan.packets[2]!.bundles, ["boundaries"]);
});

test("BOOP-1395: unowned code and docs files route deterministically without rejecting the plan", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/api/handler.ts", [{ start: 1, end: 10 }]],
        ["src/api/helper.ts", [{ start: 2, end: 8 }]],
        ["src/api/NOTES.md", [{ start: 1, end: 5 }]],
        ["scripts/build.ts", [{ start: 10, end: 20 }]],
        ["README.md", [{ start: 1, end: 4 }]],
      ]),
      cards: [card("handler", "api", ["src/api/handler.ts"])],
      assignments: [
        {
          contract: "handler",
          kind: "api",
          bundles: ["failure", "maintainability"],
          selected: "failure",
          degraded: false,
        },
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.coverage.complete, true);
  assert.equal(plan.coverage.changedRanges, 5);
  assert.equal(plan.coverage.assignedRanges, 5);
  // 3 packets: failure (handler + same-directory helper.ts),
  // documentation (NOTES.md + README.md), maintainability (scripts/build.ts).
  assert.equal(plan.packets.length, 3);

  const byPath = new Map(plan.ownership!.map((o) => [o.path, o]));
  assert.equal(byPath.get("src/api/handler.ts")?.rule, "contract");
  assert.equal(byPath.get("src/api/helper.ts")?.rule, "same-directory");
  assert.equal(byPath.get("src/api/helper.ts")?.owner, "handler");
  // Docs in the same directory as a code contract never join the code contract.
  assert.equal(byPath.get("src/api/NOTES.md")?.rule, "always-on-bucket");
  assert.equal(byPath.get("src/api/NOTES.md")?.owner, "documentation");
  assert.equal(byPath.get("README.md")?.rule, "always-on-bucket");
  assert.equal(byPath.get("README.md")?.owner, "documentation");
  assert.equal(byPath.get("scripts/build.ts")?.rule, "always-on-bucket");
  assert.equal(byPath.get("scripts/build.ts")?.owner, "maintainability");
  assert.equal(
    result.plan!.ownership!.length,
    result.plan!.coverage.assignedRanges,
    "ownership ledger matches assigned_ranges count",
  );
});

test("BOOP-1395: residual fallback skips an always-on bundle with no runnable skills", () => {
  configureResolvedBundles(
    JSON.stringify({
      version: 1,
      plan: "custom",
      quota: 5,
      bundles: [
        { name: "failure", eligible_skills: ["silent-fallbacks"] },
        { name: "maintainability", eligible_skills: [] },
      ],
    }),
  );

  const result = partitionRanges({
    ranges: ranges([
      ["src/api/handler.ts", [{ start: 1, end: 10 }]],
      ["scripts/build.ts", [{ start: 10, end: 20 }]],
    ]),
    cards: [card("handler", "api", ["src/api/handler.ts"])],
    assignments: [
      {
        contract: "handler",
        kind: "api",
        bundles: ["failure"],
        selected: "failure",
        degraded: false,
      },
    ],
  }, null);

  assert.equal(result.ok, false);
  assert.match(result.reason, /unassigned/);
  assert.match(result.reason, /no always-on fallback bundle has a runnable skill/);
  assert.equal(result.plan!.coverage.complete, false);
  assert.equal(result.plan!.coverage.changedRanges, 2);
  assert.equal(result.plan!.coverage.assignedRanges, 1);
  assert.equal(result.plan!.ownership!.length, result.plan!.coverage.assignedRanges);
});

test("BOOP-1395: residual fallback skips an always-on bundle whose skills are excluded by the skill menu", () => {
  configureResolvedBundles(
    JSON.stringify({
      version: 1,
      plan: "custom",
      quota: 5,
      bundles: [
        { name: "failure", eligible_skills: ["silent-fallbacks"] },
        { name: "maintainability", eligible_skills: ["mixed-responsibilities"] },
      ],
    }),
  );
  configureResolvedSkills(
    JSON.stringify({
      version: 1,
      quota: 5,
      skills: [{ name: "silent-fallbacks" }],
    }),
  );

  const result = partitionRanges({
    ranges: ranges([
      ["src/api/handler.ts", [{ start: 1, end: 10 }]],
      ["scripts/build.ts", [{ start: 10, end: 20 }]],
    ]),
    cards: [card("handler", "api", ["src/api/handler.ts"])],
    assignments: [
      {
        contract: "handler",
        kind: "api",
        bundles: ["failure"],
        selected: "failure",
        degraded: false,
      },
    ],
  }, null);

  assert.equal(result.ok, false);
  assert.match(result.reason, /no always-on fallback bundle has a runnable skill/);
  assert.equal(result.plan!.coverage.complete, false);
  assert.equal(result.plan!.coverage.assignedRanges, 1);
});

test("BOOP-1395: primary packet path rejects a card whose assigned bundle has no runnable skills", () => {
  configureResolvedBundles(
    JSON.stringify({
      version: 1,
      plan: "custom",
      quota: 5,
      bundles: [{ name: "maintainability", eligible_skills: [] }],
    }),
  );

  const result = partitionRanges({
    ranges: ranges([["src/api/handler.ts", [{ start: 1, end: 10 }]]]),
    cards: [card("handler", "api", ["src/api/handler.ts"])],
    assignments: [
      {
        contract: "handler",
        kind: "api",
        bundles: ["maintainability"],
        selected: "maintainability",
        degraded: false,
      },
    ],
  }, null);

  assert.equal(result.ok, false);
  assert.match(result.reason, /resolved no concern bundle/);
  assert.equal(result.plan!.coverage.complete, false);
  assert.equal(result.plan!.packets.length, 0);
});

test("BOOP-1395: always-on residual ranges merge into an existing packet with the same primary bundle", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/api/handler.ts", [{ start: 1, end: 10 }]],
        ["scripts/build.ts", [{ start: 10, end: 20 }]],
      ]),
      cards: [card("handler", "api", ["src/api/handler.ts"])],
      assignments: [
        {
          contract: "handler",
          kind: "api",
          bundles: ["maintainability"],
          selected: "maintainability",
          degraded: false,
        },
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 1);
  assert.deepEqual(plan.packets[0]!.bundles, ["maintainability"]);
  assert.equal(plan.packets[0]!.ranges.length, 2);
  assert.equal(plan.ownership!.length, plan.coverage.assignedRanges);
  const byPath = new Map(plan.ownership!.map((o) => [o.path, o]));
  assert.equal(byPath.get("src/api/handler.ts")?.rule, "contract");
  assert.equal(byPath.get("src/api/handler.ts")?.packet, 0);
  assert.equal(byPath.get("scripts/build.ts")?.rule, "always-on-bucket");
  assert.equal(byPath.get("scripts/build.ts")?.packet, 0);
});

test("BOOP-1395: docs files in the same directory join a docs contract via same-directory, including docs/ segment paths", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["docs/guide/intro.md", [{ start: 1, end: 10 }]],
        ["docs/guide/diagram.svg", [{ start: 1, end: 5 }]],
      ]),
      cards: [card("guideDocs", "docs", ["docs/guide/intro.md"])],
      assignments: [
        {
          contract: "guideDocs",
          kind: "docs",
          bundles: ["documentation"],
          selected: "documentation",
          degraded: false,
        },
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.packets.length, 1);
  const byPath = new Map(plan.ownership!.map((o) => [o.path, o]));
  assert.equal(byPath.get("docs/guide/intro.md")?.rule, "contract");
  assert.equal(byPath.get("docs/guide/diagram.svg")?.rule, "same-directory");
  assert.equal(byPath.get("docs/guide/diagram.svg")?.owner, "guideDocs");
});

test("BOOP-1395: residual packets still respect the tier packet ceiling", () => {
  const result = partitionRanges(
    {
      ranges: ranges([
        ["src/api/handler.ts", [{ start: 1, end: 10 }]],
        ["scripts/build.ts", [{ start: 10, end: 20 }]],
      ]),
      cards: [card("handler", "api", ["src/api/handler.ts"])],
      assignments: [
        {
          contract: "handler",
          kind: "api",
          bundles: ["failure", "maintainability"],
          selected: "failure",
          degraded: false,
        },
      ],
    },
    1,
  );

  assert.equal(result.ok, false);
  assert.match(result.reason, /ceiling/);
  assert.equal(result.plan!.ceilingExceeded, true);
  assert.equal(result.plan!.coverage.complete, true);
  assert.equal(result.plan!.packets.length, 2);
});

test("BOOP-1396: deleted files and pure deletions are covered and reported separately from changed ranges", async () => {
  const deletions = new Map([
    ["src/api/mod.ts", [{ oldStart: 15, oldEnd: 18, deletedFile: false }]],
    ["src/legacy/gone.ts", [{ oldStart: 1, oldEnd: 42, deletedFile: true }]],
  ]);
  const result = partitionRanges(
    {
      ranges: ranges([["src/api/mod.ts", [{ start: 1, end: 5 }]]]),
      deletions,
      cards: [card("apiMod", "api", ["src/api/mod.ts"])],
      assignments: [
        {
          contract: "apiMod",
          kind: "api",
          bundles: ["failure", "maintainability"],
          selected: "failure",
          degraded: false,
        },
      ],
    },
    8,
  );

  assert.equal(result.ok, true, result.reason);
  const plan = result.plan!;
  assert.equal(plan.coverage.changedRanges, 1);
  assert.equal(plan.coverage.assignedRanges, 1);
  assert.equal(plan.coverage.deletedRanges, 2);
  assert.equal(plan.coverage.assignedDeletedRanges, 2);
  assert.equal(plan.coverage.complete, true);
  assert.equal(
    plan.ownership!.length,
    plan.coverage.assignedRanges + (plan.coverage.assignedDeletedRanges ?? 0),
    "ownership ledger matches total assigned ranges plus deletions",
  );
  assert.equal(plan.ownership!.filter((o) => o.kind === "range").length, 1);
  assert.equal(plan.ownership!.filter((o) => o.kind === "deletion").length, 2);

  // mod.ts deletion joins apiMod's failure packet; legacy/gone.ts routes to maintainability.
  assert.equal(plan.packets.length, 2);
  assert.deepEqual(plan.packets[0]!.deletions, [
    { path: "src/api/mod.ts", oldStart: 15, oldEnd: 18, deletedFile: false },
  ]);
  assert.deepEqual(plan.packets[1]!.bundles, ["maintainability"]);
  assert.deepEqual(plan.packets[1]!.deletions, [
    { path: "src/legacy/gone.ts", oldStart: 1, oldEnd: 42, deletedFile: true },
  ]);

  // A pure-deletion-only diff still builds a complete plan through the stage.
  const deletedOnlyDiff = [
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,10 +0,0 @@",
    "-removed",
    "",
  ].join("\n");
  const { deps } = makeDeps(deletedOnlyDiff);
  const ctx = {
    repoDir: "/repo",
    scope: { range: "base...head", changedFiles: ["src/gone.ts"], crossChecked: false },
  } as unknown as Ctx;
  const stageResult = await rangePartitionSubStage(ctx, deps, {}, {
    contractCards: [card("gone", "api", ["src/gone.ts"])],
    contractAssignments: [assignment("gone", "api", ["failure", "maintainability"])],
  });
  assert.equal(stageResult.ok, true, stageResult.reason);
  assert.equal(stageResult.plan?.coverage.changedRanges, 0);
  assert.equal(stageResult.plan?.coverage.deletedRanges, 1);
  assert.equal(stageResult.plan?.coverage.assignedDeletedRanges, 1);
  assert.equal(stageResult.plan?.coverage.complete, true);
});

test("BOOP-1396: an unassigned deletion fails set-equality coverage over the whole change set", () => {
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "free",
      quota: 3,
      bundles: [{ name: "failure", eligible_skills: ["silent-fallbacks"] }],
    }),
  );
  const result = partitionRanges(
    {
      ranges: ranges([["src/a.ts", [{ start: 1, end: 5 }]]]),
      deletions: new Map([
        ["other/gone.ts", [{ oldStart: 1, oldEnd: 10, deletedFile: true }]],
      ]),
      cards: [card("a", "api", ["src/a.ts"])],
      assignments: [assignment("a", "api", ["failure"])],
    },
    8,
  );
  assert.equal(result.ok, false);
  assert.equal(result.plan!.coverage.changedRanges, 1);
  assert.equal(result.plan!.coverage.assignedRanges, 1);
  assert.equal(result.plan!.coverage.deletedRanges, 1);
  assert.equal(result.plan!.coverage.assignedDeletedRanges, 0);
  assert.equal(result.plan!.coverage.complete, false);
});
