// The range partition (BOOP-1373).
//
// Contracts and bundles exist; the changed ranges still have to be
// handed out. This module is the plan builder: a mechanical stage
// that gives every changed range to exactly one packet, groups the
// contracts by bundle, and computes the coverage as set equality
// over the ranges.
//
// A plan that leaves a range unassigned is rejected, not dispatched:
// coverage is the failure this whole effort is aimed at, and a panel
// of ten agents reading everything misses a file by accident. A plan
// that owns every range makes the miss impossible to express.
//
// Three rules shape the result.
//
//   1. Every changed range belongs to exactly one packet. The range
//      is assigned to the first contract card that owns its path.
//
//   2. Contracts are grouped by their primary concern bundle. Cards
//      whose assigned bundle is the same become one packet.
//
//   3. The stage is fail-open by plan. A range that no card owns,
//      and a natural packet count above the tier's packet ceiling,
//      both produce an explicit rejection (`PlanResult.ok` is
//      false). The caller falls back rather than dispatching a
//      partial review.
//
// The stage is NOT on the review's path yet (#1377 does the cutover).
// Nothing here writes to the review: the plan rides on the run's
// state and nowhere else.

import type {
  ContractAssignment,
  ContractCard,
  Packet,
  PacketRange,
  Plan,
  PlanResult,
} from "../types.ts";
import { rangeKey } from "../types.ts";
import { alwaysOnBundlesForContractKind } from "./experts/registry.ts";
import type { ChangedLineRange } from "./git.ts";

/**
 * A partition input: the changed line ranges per path, the contract
 * cards, and the contract assignments that decide each contract's
 * concern bundle.
 */
export type PartitionInput = {
  /** The changed line ranges per path, read from git. */
  ranges: Map<string, ChangedLineRange[]>;
  /** The contract cards the survey named. */
  cards: ContractCard[];
  /** The concern-bundle assignment per contract, from #1372. */
  assignments: ContractAssignment[];
};

/**
 * partitionRanges is the pure plan builder.
 *
 * Same input, same plan: the function reads no git, calls no model,
 * and decides nothing about quality — only how to hand every range
 * to exactly one packet.
 *
 * @param input The ranges, cards, and assignments.
 * @param packetCeiling The tier's packet ceiling (max packets per
 *   review). When the natural packet count exceeds it, the plan is
 *   rejected rather than silently capped. Null means the run named no
 *   ceiling: the plan reports none and is rejected only for a range
 *   that is not in exactly one packet.
 * @returns The plan, or a rejection with the reason.
 */
export function partitionRanges(
  input: PartitionInput,
  packetCeiling: number | null,
): PlanResult {
  const { ranges, cards, assignments } = input;

  // The ordered bundle list per card index (BOOP-1394). The
  // assignment's selected bundle comes first so the model's choice is
  // the primary concern that groups the packet; every other bundle on
  // the assignment (such as the kind's always-on bundle) rides along
  // on the packet so both questions are asked. When no assignment is
  // available, the always-on bundle for the card's kind stands alone.
  const assignmentByContract = new Map<string, ContractAssignment>();
  for (const a of assignments) {
    assignmentByContract.set(a.contract, a);
  }
  const bundlesByCard = new Map<number, string[]>();
  const primaryBundleByCard = new Map<number, string>();
  cards.forEach((card, index) => {
    const a = assignmentByContract.get(card.contract);
    const resolved: string[] = [];
    if (a) {
      if (typeof a.selected === "string" && a.selected.trim() !== "") {
        resolved.push(a.selected.trim());
      }
      for (const b of a.bundles) {
        const trimmed = b.trim();
        if (trimmed !== "" && !resolved.includes(trimmed)) {
          resolved.push(trimmed);
        }
      }
    }
    if (resolved.length === 0) {
      for (const b of alwaysOnBundlesForContractKind(card.kind)) {
        if (b !== "" && !resolved.includes(b)) resolved.push(b);
      }
    }
    bundlesByCard.set(index, resolved);
    primaryBundleByCard.set(index, resolved[0] ?? "");
  });

  // The first card that owns each path. A card owns a path when
  // its `files` include it.
  const ownerByPath = new Map<string, number>();
  cards.forEach((card, index) => {
    for (const file of card.files) {
      if (!ownerByPath.has(file)) ownerByPath.set(file, index);
    }
  });

  // Assign every range to exactly one card: the first card whose
  // files include the range's path. A path no card owns leaves its
  // ranges unassigned, and the plan is rejected.
  const rangesByCard = new Map<number, PacketRange[]>();
  for (const [path, rangeList] of ranges) {
    const owner = ownerByPath.get(path);
    if (owner === undefined) continue;
    const list = rangesByCard.get(owner) ?? [];
    for (const r of rangeList) {
      list.push({ path, start: r.start, end: r.end });
    }
    rangesByCard.set(owner, list);
  }

  // Group card indices by primary bundle, keeping first-seen order.
  const cardIndicesByBundle = new Map<string, number[]>();
  cards.forEach((_card, index) => {
    const bundle = primaryBundleByCard.get(index) ?? "";
    const list = cardIndicesByBundle.get(bundle);
    if (list) list.push(index);
    else cardIndicesByBundle.set(bundle, [index]);
  });

  // Track which card indices have no primary bundle (empty-string
  // sentinel). Cards that own ranges but whose bundle resolves to
  // nothing leave those ranges assigned to no packet — a different
  // failure from a range whose path has no card owner.
  const emptyBundleCards = new Set<number>();

  // Build the packets: one per bundle group that has at least one
  // assigned range. The packet's contracts are the group's cards in
  // survey order; its ranges are the union of the ranges assigned
  // to those cards.
  const packets: Packet[] = [];
  let packetIndex = 0;
  for (const [bundle, indices] of cardIndicesByBundle) {
    // A card whose kind has no always-on bundle and no assignment
    // gets the empty-string sentinel. No packet is built for it:
    // a packet whose only bundle resolves no skills would review
    // nothing and raise no error — a silent hole in coverage.
    if (bundle === "") {
      for (const ci of indices) emptyBundleCards.add(ci);
      continue;
    }
    const packetRanges: PacketRange[] = [];
    const contracts: string[] = [];
    const packetBundles: string[] = [bundle];
    let hasRanges = false;
    for (const ci of indices) {
      contracts.push(cards[ci]!.contract);
      for (const b of bundlesByCard.get(ci) ?? []) {
        if (b !== "" && !packetBundles.includes(b)) packetBundles.push(b);
      }
      const list = rangesByCard.get(ci);
      if (list && list.length > 0) {
        hasRanges = true;
        packetRanges.push(...list);
      }
    }
    if (!hasRanges) continue;
    packets.push({
      index: packetIndex++,
      bundles: packetBundles,
      contracts,
      ranges: packetRanges,
    });
  }

  // The coverage report: set equality over the changed ranges.
  //
  // The sets are built from the ranges' keys, so a range that
  // appears twice in the changed set counts once — the coverage
  // claim is about the ranges, not about the entries. A range
  // assigned to two packets would inflate the assigned count
  // without covering a new range, so the assignment map catches it.
  const changedKeys = new Set<string>();
  for (const [path, rangeList] of ranges) {
    for (const r of rangeList) changedKeys.add(rangeKey(path, r.start, r.end));
  }
  const assignedKeys = new Set<string>();
  const assignedTo = new Map<string, number>();
  let doubleAssigned = 0;
  for (const p of packets) {
    for (const r of p.ranges) {
      const key = rangeKey(r.path, r.start, r.end);
      assignedKeys.add(key);
      if (assignedTo.has(key)) {
        doubleAssigned++;
      } else {
        assignedTo.set(key, p.index);
      }
    }
  }

  const changed = changedKeys.size;
  const assigned = assignedKeys.size;
  // Every changed range is in exactly one packet: the assigned set
  // covers the changed set, and no range was handed to two packets.
  const complete = assigned === changed && doubleAssigned === 0;
  const unassigned = changed - assigned;

  // A run with no ceiling cannot exceed one, and says so the same way
  // a bounded plan does: `ceilingExceeded` is false, not "unknown".
  // `ceiling` stays null rather than Infinity, which would serialize
  // back to null and make an in-process reader and a serialized reader
  // disagree.
  const ceilingExceeded = packetCeiling !== null && packets.length > packetCeiling;

  const plan: Plan = {
    packets,
    coverage: {
      changedRanges: changed,
      assignedRanges: assigned,
      complete,
    },
    ceiling: packetCeiling,
    ceilingExceeded,
  };

  if (!complete) {
    // Distinguish the two causes an unassigned range can have:
    //   1. No card owns the path (ownership failure).
    //   2. The owning card resolved no concern bundle (bundle failure).
    //   A card can own ranges and resolve no bundle when its kind has
    //   no always-on bundle and the model named nothing (a degraded
    //   ops contract, for example).
    let emptyBundleUnassigned = 0;
    if (emptyBundleCards.size > 0) {
      for (const [ci, cardRanges] of rangesByCard) {
        if (!emptyBundleCards.has(ci)) continue;
        for (const r of cardRanges) {
          if (!assignedKeys.has(rangeKey(r.path, r.start, r.end))) {
            emptyBundleUnassigned++;
          }
        }
      }
    }

    // The two causes can happen together: a range whose path no card
    // owns, and a range whose owning card resolved no bundle. When
    // both are present the reason has to name both, or an operator
    // fixes one cause and finds the other waiting.
    const ownershipUnassigned = unassigned - emptyBundleUnassigned;

    const reason =
      doubleAssigned > 0
        ? `the plan assigned ${doubleAssigned} changed range(s) to more than one packet`
        : emptyBundleUnassigned > 0 && ownershipUnassigned > 0
          ? `the plan has ${emptyBundleUnassigned} changed range(s) whose contract(s) resolved no concern bundle and ${ownershipUnassigned} changed range(s) no contract owns`
          : emptyBundleUnassigned > 0
            ? `the plan has ${emptyBundleUnassigned} changed range(s) whose contract(s) resolved no concern bundle`
            : `the plan left ${unassigned} changed range(s) unassigned`;
    return {
      ok: false,
      plan,
      reason,
    };
  }
  if (ceilingExceeded) {
    return {
      ok: false,
      plan,
      reason: `the plan needs ${packets.length} packets, above the ceiling of ${packetCeiling}`,
    };
  }
  return { ok: true, plan, reason: "" };
}

/**
 * readCeiling reads the packet ceiling. An absent or unusable value
 * returns null; the caller treats it as "no ceiling to enforce".
 */
export function readCeiling(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/**
 * PACKET_CEILING is the tier ladder: how many packets one review
 * dispatches, per tier. It mirrors the receiver's
 * `tier_skill_quotas.max_packets_per_review` (BOOP-1370).
 *
 * The ladder is the fallback for a run whose Job carried no
 * ceiling. The Job's own value wins when it has one: the tenant's
 * quota row is editable, and a stale ladder must not override it.
 */
export const PACKET_CEILING: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  { solo: 3, power_solo: 5, team: 8, enterprise: 12 },
);

/**
 * resolveCeiling picks the packet ceiling for a run.
 *
 * The Job's ceiling wins (`ctx.skillQuota`, the
 * `BOOP_SKILL_QUOTA` env — the tier's packet ceiling since #1370).
 * The tier ladder is the fallback for a run that carries no ceiling.
 * A run with neither has no ceiling: the partition then rejects only
 * on unassigned ranges.
 */
export function resolveCeiling(
  jobCeiling: string | null | undefined,
  tier: string | null | undefined,
): number | null {
  const fromJob = readCeiling(jobCeiling);
  if (fromJob !== null) return fromJob;
  if (typeof tier === "string" && tier.trim() !== "") {
    const fromLadder = PACKET_CEILING[tier.trim()];
    if (typeof fromLadder === "number") return fromLadder;
  }
  return null;
}
