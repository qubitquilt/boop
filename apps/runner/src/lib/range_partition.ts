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
//   1. Every changed range belongs to exactly one packet, routed by a
//      deterministic three-rule ladder (BOOP-1395):
//        a. "contract": the first contract card whose `files` include the path.
//        b. "same-directory": the first card (with a runnable bundle) owning a
//           sibling file in the same directory with matching docs/code kind.
//        c. "always-on-bucket": the runnable always-on concern bundle for the
//           file's kind (`documentation` for docs, `maintainability` otherwise).
//
//   2. Contracts are grouped by their primary concern bundle. Cards
//      whose assigned bundle is the same become one packet; residual
//      always-on-bucket ranges merge into an existing packet with that
//      primary bundle or form one residual packet.
//
//   3. The stage is fail-open by plan. A range left unassigned (because
//      its card resolved no runnable bundle or no always-on fallback
//      bundle has a runnable skill), or a natural packet count above
//      the tier's packet ceiling, produces an explicit rejection
//      (`PlanResult.ok` is false). The caller falls back rather than
//      dispatching a partial review.
//
// The stage is NOT on the review's path yet (#1377 does the cutover).
// Nothing here writes to the review: the plan rides on the run's
// state and nowhere else.

import path from "node:path";
import type {
  ContractAssignment,
  ContractCard,
  Packet,
  PacketRange,
  Plan,
  PlanResult,
  RangeOwnership,
  RangeOwnershipRule,
} from "../types.ts";
import { rangeKey } from "../types.ts";
import { alwaysOnBundlesForContractKind, bundleSkills } from "./experts/registry.ts";
import type { ChangedLineRange } from "./git.ts";

const DOCS_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".txt", ".adoc"]);

/**
 * isDocsPath classifies a path as documentation for unowned-range
 * fallback routing (BOOP-1395): docs files route to the `docs`
 * always-on bundle (`documentation`) and never attach to a non-docs
 * sibling contract.
 */
function isDocsPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized.startsWith("docs/") || normalized.includes("/docs/")) {
    return true;
  }
  const ext = path.posix.extname(normalized);
  return DOCS_EXTENSIONS.has(ext);
}

/** dirOf returns the POSIX directory of a repo-relative path ("." at root). */
function dirOf(filePath: string): string {
  return path.posix.dirname(filePath.replace(/\\/g, "/"));
}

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
    const addRunnable = (name: string) => {
      const trimmed = name.trim();
      if (
        trimmed !== "" &&
        bundleSkills(trimmed).length > 0 &&
        !resolved.includes(trimmed)
      ) {
        resolved.push(trimmed);
      }
    };
    if (a) {
      if (typeof a.selected === "string") {
        addRunnable(a.selected);
      }
      for (const b of a.bundles) {
        addRunnable(b);
      }
    }
    if (resolved.length === 0) {
      for (const b of alwaysOnBundlesForContractKind(card.kind)) {
        addRunnable(b);
      }
    }
    bundlesByCard.set(index, resolved);
    primaryBundleByCard.set(index, resolved[0] ?? "");
  });

  // The first card that owns each path. A card owns a path when
  // its `files` include it.
  const ownerByPath = new Map<string, number>();
  // The first card (with a non-empty primary bundle) owning a file in
  // each directory, separated by docs vs code so a docs file never
  // joins a non-docs code contract (BOOP-1395).
  const dirOwnerCode = new Map<string, number>();
  const dirOwnerDocs = new Map<string, number>();
  cards.forEach((card, index) => {
    const hasPrimary = (primaryBundleByCard.get(index) ?? "") !== "";
    const dirMap = card.kind === "docs" ? dirOwnerDocs : dirOwnerCode;
    for (const file of card.files) {
      if (!ownerByPath.has(file)) ownerByPath.set(file, index);
      if (hasPrimary) {
        const dir = dirOf(file);
        if (!dirMap.has(dir)) dirMap.set(dir, index);
      }
    }
  });

  type AssignedRange = {
    range: PacketRange;
    rule: RangeOwnershipRule;
    owner: string;
  };

  // Assign every range to exactly one owner (BOOP-1395):
  //   1. "contract": the first contract card whose `files` include path.
  //   2. "same-directory": the first card (with an eligible bundle)
  //      owning another file in the same directory with matching
  //      docs/code classification.
  //   3. "always-on-bucket": the always-on concern bundle for the
  //      file's kind (`documentation` for docs, `maintainability`
  //      otherwise), when that bundle is eligible in the run's menu.
  // A range with no card, no sibling, and no eligible always-on bundle
  // stays unassigned and rejects the plan cleanly.
  const rangesByCard = new Map<number, AssignedRange[]>();
  const rangesByFallbackBundle = new Map<string, AssignedRange[]>();
  const noFallbackKeys = new Set<string>();
  for (const [filePath, rangeList] of ranges) {
    const directOwner = ownerByPath.get(filePath);
    if (directOwner !== undefined) {
      const list = rangesByCard.get(directOwner) ?? [];
      const ownerName = cards[directOwner]!.contract;
      for (const r of rangeList) {
        list.push({
          range: { path: filePath, start: r.start, end: r.end },
          rule: "contract",
          owner: ownerName,
        });
      }
      rangesByCard.set(directOwner, list);
      continue;
    }

    const docs = isDocsPath(filePath);
    const siblingOwner = (docs ? dirOwnerDocs : dirOwnerCode).get(dirOf(filePath));
    if (siblingOwner !== undefined) {
      const list = rangesByCard.get(siblingOwner) ?? [];
      const ownerName = cards[siblingOwner]!.contract;
      for (const r of rangeList) {
        list.push({
          range: { path: filePath, start: r.start, end: r.end },
          rule: "same-directory",
          owner: ownerName,
        });
      }
      rangesByCard.set(siblingOwner, list);
      continue;
    }

    const fallbackKind = docs ? "docs" : "behavior";
    const fallbackBundle = alwaysOnBundlesForContractKind(fallbackKind).find(
      (b) => bundleSkills(b).length > 0,
    );
    if (fallbackBundle) {
      const list = rangesByFallbackBundle.get(fallbackBundle) ?? [];
      for (const r of rangeList) {
        list.push({
          range: { path: filePath, start: r.start, end: r.end },
          rule: "always-on-bucket",
          owner: fallbackBundle,
        });
      }
      rangesByFallbackBundle.set(fallbackBundle, list);
    } else {
      for (const r of rangeList) {
        noFallbackKeys.add(rangeKey(filePath, r.start, r.end));
      }
    }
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
  // to those cards (plus any always-on-bucket ranges that share the
  // same primary bundle).
  const packets: Packet[] = [];
  const ownership: RangeOwnership[] = [];
  const packetByPrimary = new Map<string, Packet>();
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
    const packetOwned: AssignedRange[] = [];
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
        for (const item of list) {
          packetRanges.push(item.range);
          packetOwned.push(item);
        }
      }
    }
    if (!hasRanges) continue;
    const assignedIndex = packetIndex++;
    const packet: Packet = {
      index: assignedIndex,
      bundles: packetBundles,
      contracts,
      ranges: packetRanges,
    };
    packetByPrimary.set(bundle, packet);
    packets.push(packet);
    for (const item of packetOwned) {
      ownership.push({
        path: item.range.path,
        start: item.range.start,
        end: item.range.end,
        packet: assignedIndex,
        rule: item.rule,
        owner: item.owner,
      });
    }
  }

  // Merge or append always-on-bucket ranges (BOOP-1395). When an
  // existing packet already has that primary bundle, the unowned
  // ranges join it rather than spending an extra packet against the
  // tier ceiling; otherwise a residual packet is added for that
  // bundle.
  for (const [bundle, items] of rangesByFallbackBundle) {
    if (items.length === 0) continue;
    const existingPacket = packetByPrimary.get(bundle);
    if (existingPacket !== undefined) {
      for (const item of items) {
        existingPacket.ranges.push(item.range);
        ownership.push({
          path: item.range.path,
          start: item.range.start,
          end: item.range.end,
          packet: existingPacket.index,
          rule: item.rule,
          owner: item.owner,
        });
      }
    } else {
      const assignedIndex = packetIndex++;
      const packet: Packet = {
        index: assignedIndex,
        bundles: [bundle],
        contracts: [],
        ranges: items.map((item) => item.range),
      };
      packetByPrimary.set(bundle, packet);
      packets.push(packet);
      for (const item of items) {
        ownership.push({
          path: item.range.path,
          start: item.range.start,
          end: item.range.end,
          packet: assignedIndex,
          rule: item.rule,
          owner: item.owner,
        });
      }
    }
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
    ownership,
    ceiling: packetCeiling,
    ceilingExceeded,
  };

  if (!complete) {
    // Distinguish the three causes an unassigned range can have:
    //   1. The owning card resolved no runnable concern bundle
    //      (`emptyBundleUnassigned`).
    //   2. No card or sibling owned the path and no always-on fallback
    //      bundle had a runnable skill (`noFallbackBundleUnassigned`).
    //   3. Any other ownership gap (`otherUnassigned`).
    let emptyBundleUnassigned = 0;
    if (emptyBundleCards.size > 0) {
      const countedEmpty = new Set<string>();
      for (const [ci, cardRanges] of rangesByCard) {
        if (!emptyBundleCards.has(ci)) continue;
        for (const item of cardRanges) {
          const key = rangeKey(item.range.path, item.range.start, item.range.end);
          if (!assignedKeys.has(key) && !countedEmpty.has(key)) {
            countedEmpty.add(key);
            emptyBundleUnassigned++;
          }
        }
      }
    }

    let noFallbackBundleUnassigned = 0;
    for (const key of noFallbackKeys) {
      if (!assignedKeys.has(key)) noFallbackBundleUnassigned++;
    }

    const otherUnassigned = Math.max(
      0,
      unassigned - emptyBundleUnassigned - noFallbackBundleUnassigned,
    );

    const causeParts: string[] = [];
    if (emptyBundleUnassigned > 0) {
      causeParts.push(
        `${emptyBundleUnassigned} changed range(s) whose contract(s) resolved no concern bundle`,
      );
    }
    if (noFallbackBundleUnassigned > 0) {
      causeParts.push(
        `${noFallbackBundleUnassigned} changed range(s) no contract owns and no always-on fallback bundle has a runnable skill`,
      );
    }
    if (otherUnassigned > 0) {
      causeParts.push(`${otherUnassigned} changed range(s) no contract owns`);
    }

    const reason =
      doubleAssigned > 0
        ? `the plan assigned ${doubleAssigned} changed range(s) to more than one packet`
        : causeParts.length > 0
          ? `the plan left ${unassigned} changed range(s) unassigned: ${causeParts.join(" and ")}`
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
