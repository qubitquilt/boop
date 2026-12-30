/**
 * Shared types for the Boop runner (QUB-136).
 *
 * These five types are the contract every stage + lib function
 * reads. Defining them once here keeps the macro + sub stage
 * table in workflow.ts compile-time correct and pushes the
 * state / deps / ctx shape into the type-checker.
 *
 * Style notes:
 *  - Most fields are optional because every stage only reads
 *    a subset; making them all required would force every
 *    function that constructs a partial ctx to populate fields
 *    it does not use. The lib functions defensively check
 *    before reading, so the optional shape matches the runtime
 *    contract.
 *  - `unknown` is used in place of `any` wherever a tighter
 *    type would force a refactor; the lib code's defensive
 *    checks (the same checks the production code does today)
 *    narrow the type at the read site.
 *  - `Ctx` carries the narrate stage's `walkthrough` and
 *    `findings` keys so the prompt builder can read them
 *    without a separate type.
 */

import type { ContractKind } from "./lib/experts/bundle_index.gen.ts";

export type { ContractKind };

// --- Contract cards (BOOP-1371) ---------------------------------------

/**
 * ContractRange is one changed line range a contract card owns.
 *
 * The line numbers are the new-side numbers git reports for the
 * review's range, the same numbers `changedLineRanges` returns. The
 * runner owns them: a card names the files a contract lives in, and
 * the runner reads the ranges from git. A model that named its own
 * line numbers would put a hallucination in every packet's scope,
 * and the survey is the one place a wrong line number travels
 * furthest.
 */
export type ContractRange = {
  /** The repository-relative path the range is in. */
  path: string;
  /** The first changed line (new side). */
  start: number;
  /** The last changed line (new side). */
  end: number;
};

/**
 * ContractCard is one contract the change touches.
 *
 * A packet is scoped to a contract, so the cards are the input to
 * that partition: the survey names the contracts, the assignment
 * picks a concern bundle per contract, and the partition gives every
 * changed range to exactly one packet.
 *
 * Every field is the survey's answer except the ranges, which are
 * the runner's (see ContractRange). The guard
 * (`walkthrough_verify.ts`) checks that every file and symbol a card
 * names resolves in the clone; a card that names a missing one is
 * rejected before the card set reaches the caller.
 */
export type ContractCard = {
  /** The contract's name, in the repository's own words. */
  contract: string;
  /** The contract's kind, from the catalog's closed vocabulary. */
  kind: ContractKind;
  /** The changed files the contract lives in. */
  files: string[];
  /**
   * The callers of the contract, as `path::symbol`. A caller with no
   * path is kept: the guard cannot check a symbol it cannot place.
   */
  callers: string[];
  /** The user-visible workflow the contract belongs to. */
  workflow: string;
  /** One line on what changed in the contract. */
  change: string;
  /** The changed line ranges the card owns. */
  ranges: ContractRange[];
};

/**
 * ContractAssignment is one contract's concern bundle.
 *
 * The survey names the contracts; the assignment decides which
 * concern each contract is reviewed under. Every contract gets a
 * record, whatever the model answered: the assignment is fail-open,
 * so a contract whose answer was unusable keeps the always-on
 * bundle its kind carries and says so.
 *
 * `bundles` is the assignment itself. It holds the always-on bundle
 * for the contract's kind first, and the bundle the model named
 * after it, without a duplicate: a contract whose assigned bundle
 * IS the always-on bundle carries it once.
 */
export type ContractAssignment = {
  /** The contract's name, as the survey named it. */
  contract: string;
  /** The contract's kind, from the catalog's closed vocabulary. */
  kind: ContractKind;
  /** The concern bundles the contract is reviewed under. */
  bundles: string[];
  /**
   * The bundle the model named, when it named one that applies to
   * this contract's kind. Null when the model named none (the
   * not-applicable answer) or when its answer could not be used.
   */
  selected: string | null;
  /**
   * True when the model's answer could not be used: no answer, no
   * usable signal, an unknown bundle, or a bundle that does not
   * apply to this contract's kind. The always-on bundle still
   * stands, so a degraded contract is reviewed, just not with the
   * concern the model would have added.
   */
  degraded: boolean;
};

// --- Plan and packets (BOOP-1373) -------------------------------------

/**
 * PacketRange is one changed line range a packet owns.
 *
 * The line numbers are the new-side numbers git reports for the
 * review's range, the same numbers `changedLineRanges` returns; the
 * path is the repository-relative path the range is in.
 */
export type PacketRange = ContractRange;

/**
 * PacketDeletion is one pure deletion hunk or deleted file a packet
 * owns (BOOP-1396).
 *
 * The line numbers are the old-side numbers git reports for a hunk
 * with zero new-side lines (including a deleted file whose `+++` side
 * is `/dev/null`). Tracked separately from `PacketRange` so new-side
 * ranges and deleted lines never collide.
 */
export type PacketDeletion = {
  path: string;
  oldStart: number;
  oldEnd: number;
  deletedFile: boolean;
};

/**
 * deletionKey is the canonical identity of one deleted range (BOOP-1396).
 */
export function deletionKey(
  path: string,
  oldStart: number,
  oldEnd: number,
): string {
  return `${path}:-${oldStart}-${oldEnd}`;
}

/**
 * Packet is one unit of review work: the contracts reviewed under the
 * concern bundles assigned to them, owning a set of changed ranges.
 *
 * A packet is scoped to the contracts it carries, not to a file
 * region: the packet's ranges are the changed lines those contracts
 * own, read from git over the scope the run established. `bundles`
 * are the concern bundles the packet's contracts are reviewed under;
 * the first entry is the packet's primary bundle, whose skill bodies
 * run in this packet.
 */
export type Packet = {
  /** 0-based position in the plan. */
  index: number;
  /** The concern bundles the packet's contracts are reviewed under. */
  bundles: string[];
  /** The contracts the packet carries, in survey order. */
  contracts: string[];
  /** The changed line ranges the packet owns. */
  ranges: PacketRange[];
  /** Pure deletions and deleted files the packet owns, reported separately from ranges (BOOP-1396). */
  deletions?: PacketDeletion[];
};

/**
 * PlanCoverage is the plan's coverage report: set equality over the
 * whole change set (changed ranges and deleted lines, BOOP-1396).
 */
export type PlanCoverage = {
  /** The changed ranges the plan was given. */
  changedRanges: number;
  /** The ranges assigned to packets. */
  assignedRanges: number;
  /** The pure-deletion hunks and deleted files the plan was given (BOOP-1396). */
  deletedRanges?: number;
  /** The deletion hunks assigned to packets (BOOP-1396). */
  assignedDeletedRanges?: number;
  /**
   * True when every changed range and every deletion is assigned to
   * exactly one packet with no duplicates. A consumer that re-derives
   * `complete` from counts alone would miss a duplicate assignment.
   */
  complete: boolean;
};

/**
 * RangeOwnershipRule is the deterministic rule that handed a changed
 * range to its packet (BOOP-1395).
 *
 * - "contract": a survey contract card directly named the range's path.
 * - "same-directory": no card named the path, so the range joined the
 *   first card (with an eligible bundle) owning a sibling file in the
 *   same directory with matching docs/code classification.
 * - "always-on-bucket": no card owned the path or a same-directory
 *   sibling, so the range joined the always-on concern bundle packet
 *   for its file kind (`documentation` for docs, `maintainability`
 *   otherwise).
 */
export type RangeOwnershipRule =
  | "contract"
  | "same-directory"
  | "always-on-bucket";

/**
 * RangeOwnership records which packet received a changed range and
 * which rule put it there (BOOP-1395).
 *
 * The union discriminates on `rule`:
 * - `"contract"` and `"same-directory"` carry the owning contract's name in `owner`.
 * - `"always-on-bucket"` carries the owning always-on concern bundle's name in `owner`.
 */
export type RangeOwnership =
  | {
      path: string;
      start: number;
      end: number;
      packet: number;
      rule: "contract" | "same-directory";
      /** Name of the contract card that owns this range or deletion. */
      owner: string;
      /** "range" for new-side changed ranges, "deletion" for pure deletions/deleted files (BOOP-1396). */
      kind: "range" | "deletion";
    }
  | {
      path: string;
      start: number;
      end: number;
      packet: number;
      rule: "always-on-bucket";
      /** Name of the always-on concern bundle that owns this range or deletion. */
      owner: string;
      /** "range" for new-side changed ranges, "deletion" for pure deletions/deleted files (BOOP-1396). */
      kind: "range" | "deletion";
    };

/**
 * Plan is the mechanical partition of the changed ranges into packets.
 *
 * Every changed range belongs to exactly one packet: the coverage
 * report counts each range once, and `plan.coverage.complete` is the
 * mechanical check that every changed range was assigned and none was
 * assigned to more than one packet. A plan that leaves a range
 * unassigned or duplicates one across packets is rejected:
 * `PlanResult.ok` is false rather than dispatching a partial review.
 */
export type Plan = {
  /** The packets to review, in order. */
  packets: Packet[];
  /** The coverage report. */
  coverage: PlanCoverage;
  /**
   * The ownership record per assigned range: which packet owns it and
   * which deterministic rule assigned it (BOOP-1395).
   *
   * Optional only for compatibility with pre-#1395 serialized plans and
   * test fixtures; `partitionRanges` always populates it.
   */
  ownership?: RangeOwnership[];
  /**
   * The tier's packet ceiling, or null when the run named none (no
   * Job quota and a tier the ladder does not name).
   */
  ceiling: number | null;
  /**
   * True when the natural packet count exceeds `ceiling`. Always
   * false when `ceiling` is null: a run with no ceiling cannot
   * exceed one.
   */
  ceilingExceeded: boolean;
};

/**
 * PlanResult is the plan builder's answer: a usable plan, or an
 * explicit rejection the caller falls back from.
 */
export type PlanResult = {
  ok: boolean;
  plan: Plan | null;
  /** Why the plan was rejected. Empty when `ok` is true. */
  reason: string;
};

// --- Packet answers (BOOP-1374) -----------------------------------------
//
// A packet reads its own scope and answers its own question. The
// answer keeps the existing `Finding` shape and adds four things
// AROUND it: a verdict, the ranges the packet read, the concerns it
// could not verify, and the non-issues it checked.
//
// `Finding` itself does not change. The kill filter, the line anchor,
// the pre-existing gate, the scope validator, the narrator, the
// summary reconciler and the dashboard all read it, and a shape
// change there is a rewrite of the pipeline rather than an addition.

/**
 * PacketVerdict is the packet's read on its own scope.
 *
 * - "clear": the scope was reviewed and nothing needs attention.
 * - "concerns": the scope was reviewed and at least one finding
 *   stands.
 * - "incomplete": the scope was not fully judged. The unverified
 *   list says what was missing.
 *
 * A packet that produced no answer at all (a failed call, a
 * malformed reply) is "incomplete": the runner cannot claim a scope
 * it never read.
 */
export type PacketVerdict = "clear" | "concerns" | "incomplete";

/**
 * UnverifiedKind is why a packet could not settle a concern.
 *
 * The vocabulary is closed on purpose. The orchestrator (#1375) turns
 * each entry into a bounded follow-up packet, and a follow-up packet
 * is scoped by the kind: a missing caller is answered by a packet
 * that reads the caller, and an external fact is answered by a
 * packet that is allowed to look outside the repo. A free-text
 * reason would give the orchestrator nothing to scope with, which is
 * what the contract's "Unable to verify" line was: prose nothing
 * routes.
 */
export type UnverifiedKind =
  /** The answer needs a file, a caller, or a fixture the packet does not have. */
  | "missing-context"
  /** The file could not be read (deleted, binary, too large, unreadable). */
  | "unreadable"
  /** The concern is about code the packet does not own. */
  | "outside-scope"
  /** The answer depends on how an external system behaves. */
  | "external-fact"
  /** The contract's intent could not be determined from the change. */
  | "unclear-intent";

/**
 * UnverifiedConcern is one concern the packet could not verify.
 *
 * It is a work item, not a sentence: the kind says what kind of
 * follow-up it needs, the question says what was asked, the path and
 * line say where, and `needed` says what would answer it.
 */
export type UnverifiedConcern = {
  /** Why the packet could not settle it. */
  kind: UnverifiedKind;
  /** One line: the question the packet could not answer. */
  question: string;
  /** The path the concern is about, when the packet names one. */
  path?: string;
  /** The line the concern is about, when the packet names one. */
  line?: number;
  /** What would answer the question: a file, a symbol, a fixture. */
  needed?: string;
};

/**
 * PacketNonIssue is one check the packet ran and deliberately did
 * not flag.
 *
 * The shared review contract asks for these: noticing what was not
 * broken is part of the review. The packet keeps them beside its
 * findings rather than inside them, because a passing check is not a
 * defect row.
 */
export type PacketNonIssue = {
  /** One line: what the packet checked. */
  check: string;
  /** One line: why it is not a finding. */
  reason: string;
  /** The path the check was about, when the packet names one. */
  path?: string;
};

/**
 * PacketAnswer is one packet's answer: the findings in the existing
 * shape, plus the four things that surround them.
 */
export type PacketAnswer = {
  /** The findings, in the existing `Finding` shape, unchanged. */
  findings: Finding[];
  /** The packet's read on its own scope. */
  verdict: PacketVerdict;
  /**
   * The ranges the packet says it read. The runner keeps only the
   * ranges the packet owns: a range the packet was never given is
   * not something it can have read.
   */
  rangesRead: PacketRange[];
  /** The concerns the packet could not verify. */
  unverified: UnverifiedConcern[];
  /** The checks the packet ran and deliberately did not flag. */
  nonIssues: PacketNonIssue[];
};

/**
 * BundleRemap records a finding whose `bundle` named something outside
 * the packet's own bundles and was attributed to the primary bundle
 * (#1672). The reviewer sees the remap in the run's coverage report,
 * so a finding's evidence is never silently re-attributed.
 */
export type BundleRemap = {
  /** The 0-based index of the packet that produced the finding. */
  packet: number;
  /** The finding's id. */
  findingId: string;
  /** The bundle name the finding named. */
  rawBundle: string;
  /** The packet's primary bundle it was attributed to. */
  fallbackBundle: string;
};

/**
 * PacketResult is one packet's outcome: its answer, and what the
 * runner knows about how that answer came about.
 *
 * A packet that failed carries an empty answer and the failure. A
 * packet whose reply could not be parsed carries an empty answer and
 * `malformed`. Neither is a failed run: the other packets' answers
 * stand, and the orchestrator (#1375) sees the gap explicitly.
 */
export type PacketResult = {
  /** The packet's 0-based position in the plan. */
  index: number;
  /** The answer. Empty when the packet produced none. */
  answer: PacketAnswer;
  /** True when the reply could not be parsed into an answer. */
  malformed: boolean;
  /** True when the packet's call failed. */
  failed: boolean;
  /** Why the packet has no answer, for the run log. */
  reason: string;
  /** The packet's telemetry row, when the call ran. */
  telemetry: LensTelemetry | null;
  /** Findings whose unknown bundle was remapped, when any occurred. */
  bundleRemaps?: BundleRemap[];
};

// --- The answer orchestrator (BOOP-1375) ---------------------------------
//
// The packets answer; something has to read the answers. The
// orchestrator is that reader: one call that takes the plan and every
// packet's answer and returns the review's decisions.
//
// The asymmetry the repo already states governs here too: keeping a
// wrong comment costs the author a few seconds, dropping a right one
// destroys a finding silently. So a finding the orchestrator cannot
// judge is KEPT, and every drop carries a recorded reason.

/**
 * OrchestratorAction is where one finding goes.
 *
 * - "inline": the finding becomes a line-specific comment.
 * - "summary": the finding stays in the summary table.
 * - "drop": the finding does not reach the review, and the drop carries
 *   a reason.
 *
 * This is the review's placement, not a verdict: the verdict that
 * decides it is the shared one (`OrchestratorVerdict`).
 */
export type OrchestratorAction = "inline" | "summary" | "drop";

/**
 * OrchestratorVerdict is the verdict vocabulary the orchestrator uses
 * for its drops.
 *
 * It is the validator's vocabulary, unchanged: `confirmed`, `rejected`,
 * `revised`. The orchestrator does not invent a parallel one — a
 * rejection is a rejection wherever it happens, and the retrospective
 * reads both the same way.
 */
export type OrchestratorVerdict = FindingVerdict["verdict"];

/**
 * OrchestratorDecision is one finding's decision: what was decided, why,
 * and the question it was judged against.
 *
 * The question is the concern bundle's question — the catalog's
 * `questionKind` and its description. It rides on the decision so the
 * decision API (#1376) can ask a finding the question its packet was
 * asked, without re-deriving which packet produced it.
 */
export type OrchestratorDecision = {
  /** The finding's id, as the packet minted it. */
  id: string;
  /** The 0-based index of the packet that produced the finding. */
  packet: number;
  /** The concern bundle the finding was reviewed under. */
  bundle: string;
  /** The question the finding was judged against. */
  question: string;
  /**
   * The verdict, from the shared vocabulary. A finding the orchestrator
   * could not judge carries the fail-forward verdict ("confirmed"): it
   * stands, because nobody proved otherwise.
   */
  verdict: OrchestratorVerdict;
  /** The severity the finding carries after the orchestrator's read. */
  severity: Severity;
  /** Where the finding goes. */
  action: OrchestratorAction;
  /** Why. Empty when the model judged the finding without a reason. */
  reason: string;
  /**
   * True when the orchestrator could not judge the finding and kept it:
   * no answer, an answer outside the vocabulary, or a rejection that
   * carried no reason. The finding stays in the review and the reason
   * says why it was not dropped.
   */
  unjudged: boolean;
};

/**
 * OrchestratorDrop is one finding the orchestrator dropped, with the
 * reason.
 *
 * Every drop carries a reason: a drop without one is not a drop, it is
 * a finding the orchestrator could not judge, and those are kept.
 *
 * The drop does NOT enter the rejected ledger (`state.rejectedFindings`):
 * that ledger's `reject_stage` vocabulary is closed and the receiver
 * mirrors it, and the orchestrator's drops are their own kind of
 * death. They ride on the orchestrator's result until the cutover
 * (#1377) decides where they belong.
 */
export type OrchestratorDrop = {
  /** The finding that was dropped. */
  finding: Finding;
  /** Why it was dropped. Never empty. */
  reason: string;
  /**
   * Which rule dropped it. The coarse bucket; the reason says why.
   *
   * - "duplicate": another packet reported the same finding.
   * - "rejected": the adjudication rejected it.
   */
  cause: "duplicate" | "rejected";
};

/**
 * FollowUpPacket is one bounded follow-up a packet's unverified concern
 * asked for.
 *
 * It is a work item, not prose: the kind says what kind of follow-up
 * it needs, the question says what was asked, the path and line say
 * where, and `needed` says what would answer it.
 */
export type FollowUpPacket = {
  /** The follow-up's own index, in the order the concerns were read. */
  index: number;
  /** The 0-based index of the packet that raised the concern. */
  source: number;
  /** Why the packet could not settle the concern. */
  kind: UnverifiedKind;
  /** The question the packet could not answer. */
  question: string;
  /** The path the concern is about, when the packet named one. */
  path?: string;
  /** The line the concern is about, when the packet named one. */
  line?: number;
  /** What would answer the question: a file, a symbol, a fixture. */
  needed?: string;
  /** The primary concern bundle the follow-up is reviewed under. */
  bundle: string;
  /** All concern bundles carried by the source packet when there is more than one. */
  bundles?: string[];
  /** The contracts the follow-up covers. */
  contracts: string[];
  /** The changed ranges the follow-up reads. */
  ranges: PacketRange[];
  /** Pure deletions and deleted files the follow-up reads, when the source packet owns deletions (BOOP-1396). */
  deletions?: PacketDeletion[];
  /**
   * How many packets raised this same concern. Two packets that
   * touched the same contract can ask the same question; they share
   * one follow-up.
   */
  merged: number;
};

/**
 * OrchestratorResult is what the orchestrator decided.
 *
 * The six outputs the ticket names: the deduped findings, the inline
 * set, the summary set, the dropped set (each drop with a reason), the
 * follow-up packets, and the uncovered contracts. The decisions ride
 * beside them: one per finding, carrying the question it was judged
 * against.
 */
export type OrchestratorResult = {
  /** The deduped findings, in packet order. */
  findings: Finding[];
  /** The findings that become inline comments. */
  inline: Finding[];
  /** The findings that stay in the summary. */
  summary: Finding[];
  /** The findings the orchestrator dropped, each with a reason. */
  dropped: OrchestratorDrop[];
  /** One decision per finding, with the question it was judged against. */
  decisions: OrchestratorDecision[];
  /** The bounded follow-up packets. */
  followUps: FollowUpPacket[];
  /**
   * The completeness score of every packet that answered (BOOP-1376).
   *
   * The score says whether a packet finished its own scope. It has
   * one power: a packet that scored badly earns a follow-up packet.
   * It never removes a finding.
   */
  completeness: import("./lib/packet_completeness.ts").PacketCompleteness[];
  /** The contracts no packet answered. */
  uncoveredContracts: string[];
  /**
   * True when the adjudication call failed or its answer could not be
   * read. Every finding was kept in that case: a degraded run still
   * reviews.
   */
  degraded: boolean;
  /** The telemetry of the one call. */
  telemetry: Telemetry | null;
};

// --- The finding's assignment (BOOP-1376) --------------------------------
//
// A packet answers ONE question about the contracts it carries. The
// finding it produces either answers that question or answers a
// different one. The assignment is what says which question, so a
// decision can judge the finding against the assignment it was given
// instead of against "is this finding real?" alone.
//
// The question is the concern bundle's, read through the registry's
// one owner (`bundleQuestion`), so the packet's prompt and the
// decision state cannot disagree about what was asked.

export type FindingAssignment = {
  /** The 0-based index of the packet that produced the finding. */
  packet: number;
  /** The concern bundle the packet was reviewed under. */
  bundle: string;
  /** The question the packet was asked. */
  question: string;
  /** The contracts the packet carried. */
  contracts: string[];
};

// --- Contract card / range helpers (used by lib/range_partition.ts) ---
export function rangeKey(path: string, start: number, end: number): string {
  return `${path}\u0000${start}\u0000${end}`;
}

// --- Ctx ----------------------------------------------------------------

// DedupeRecordEntry: one canonical finding the narrator merged
// away (same substance as a surviving finding; the summary table
// shows one row where the kill-filter output had two). `foldedInto`
// is the narrator id of the surviving row (B1/F1/…) when exactly
// one kept row shares the dropped finding's path — the row the
// merge most likely absorbed it — else null (folded into prose
// with no mechanical anchor). `method` names how the merge
// happened so a future deduplicator can be distinguished from the
// narrator's prose choice.
export type DedupeRecordEntry = {
  id: string;
  path: string;
  line: number;
  foldedInto: string | null;
  method: string;
};

// BOOP-82: one canonical finding the posted summary renders in the
// "Also flagged (not inlined)" section — a finding with neither a
// posted inline comment nor a Findings-table row. `id` is the
// canonical Finding.id (findings.json's posted[].id); `severity` and
// `title` come off the same finding; `path`/`line` are the finding's
// canonical anchor (a non-positive line or empty path renders the
// section's "no anchor" cell). Set by the narrate sub-stage next to
// `dedupeRecord`; the artifact writer emits it into findings.json as
// `overflow` and counts it in the manifest as totals.findingOverflow,
// so the posted − unanchored == comment rows + folded + overflow
// invariant is checkable from the bundle alone.
export type OverflowRow = {
  id: string;
  severity: string;
  path: string;
  line: number;
  title: string;
};

// ReviewDeltaStatus is the three-way answer BOOP-302's range-diff can
// give. The distinction is load-bearing: `empty` means the PR patch is
// unchanged (rebase/squash only) and must NOT be read as a git failure,
// while `unavailable` means the delta could not be built and the caller
// falls back to the raw range.
export type ReviewDeltaStatus = "available" | "empty" | "unavailable";

/**
 * Ctx: the PR context threaded through every stage.
 *
 * loadConfig() in lib/config.ts produces the base shape. The
 * orchestrator (index.ts) mutates reviewId after the run starts.
 * The narrate sub-stage augments it with walkthrough + findings
 * when calling the LLM.
 */
export type Ctx = {
  prOwner: string;
  prRepo: string;
  prNumber: string | number;
  prHeadSha: string;
  prBaseRef: string;
  // Local-flow only (BOOP_PR_META_DIR): the per-PR meta dir
  // above the head-SHA run dir, holding the grounding
  // narrative + runs.jsonl index. Unset in production K8s runs
  // — there the pr-narrative sub-stage reads the PR's latest
  // pr_summaries row back from the receiver instead (BOOP-124).
  prMetaDir?: string;
  previousHeadSha: string | null;
  repoDir: string;
  configSrc: string;
  // BOOP-533: optional so a test fixture ctx stays small. Production
  // loadConfig always supplies both. A null digest with no mounted
  // definition selects the bundled parity definition.
  workflowDigest?: string | null;
  workflowDefinitionPath?: string;
  // BOOP-564: the runner holds no App credential. The Job mounts a
  // per-Job narrowed installation token as a 0400 file and points
  // BOOP_GITHUB_TOKEN_PATH at it; config always supplies the path
  // (the default is the receiver's mount path).
  githubTokenPath: string;
  // BOOP-565: the profile the run executes under (BOOP_PROFILE),
  // the facet the run identity hashes. Only `review-autofix` may
  // push; `review` reaches the fix stage at most as a refusal.
  // Optional so a test fixture ctx stays small; production loadConfig
  // always supplies it (default `review`).
  runnerProfile?: string;
  openrouterKeyPath: string;
  statusCommentId: number | null;
  reactionCommentId: number | null;
  // BOOP-368 / BOOP-369: the retrigger. RetriggerStage is the
  // stage to run again; RetriggerScope is empty for a macro stage
  // and names the macro stage for a sub-stage. Both null means
  // "resume": the run continues from where the prior run stopped.
  retriggerStage: string | null;
  retriggerScope: string | null;
  reviewNumber: number;
  botLogin: string | null;
  // Wave 1a build stamp from loadConfig (BOOP_VERSION / BOOP_COMMIT
  // image ENV). Optional so a test fixture ctx stays small; production
  // loadConfig always supplies both (dev/unknown fallbacks).
  boopVersion?: string;
  boopCommit?: string;
  triggeredBy: string | null;
  skipSkill: boolean;
  debug: boolean;
  home: string;
  cwd: string;
  localReview: boolean;
  // BOOP-465: the bench emission profile, from BOOP_BENCH_EMISSION
  // (loadConfig). Only the exact value "full" activates the bench
  // profile — the every-finding narrator instruction. Unset or any
  // other value, including "github" (the comparison run's explicit
  // old-shape value), is today's prompt. Product review Jobs never
  // carry this env; the bench adapter resolves and sets it for its
  // own child runs.
  benchEmission?: string | null;
  dashboardUrl: string | null;
  dashboardToken: string | null;
  // Public tenant run-view URL the receiver stamps as
  // BOOP_RUN_URL; null renders no run link (never the
  // in-cluster dashboardUrl).
  runUrl: string | null;
  // Public tenant PR-view URL the receiver stamps as
  // BOOP_PR_URL; null renders the footer's PR label unlinked.
  prUrl: string | null;
  // BOOP-307: repo-relative CI artifact path from
  // BOOP_CI_ARTIFACT_PATH. Null means no artifact configured.
  ciArtifactPath?: string | null;
  jobName: string | null;
  parentRunId: string | null;
  openrouterModel: string | null;
  // Per-agent model + temperature overrides loaded from the
  // runner-config ConfigMap's `agents.yaml`. When unset or a
  // role is absent the runner falls back to ctx.openrouterModel
  // and the SDK's default temperature. Attached by index.ts
  // at boot via loadAgentSettings(); absent on legacy callers
  // (the call sites defensive-check before reading).
  agentSettings?: import("./lib/agents_config.ts").AgentSettings;
  toolsEnabled: boolean;
  // Per-call timeout knobs (Q1 2026 "let it fly"): defaults
  // are generous; operators tighten via BOOP_*_TIMEOUT_MS.
  // The SDK wrapper + walkthrough + experts + narrate each
  // read the relevant field and honour the override. A zero
  // or negative value falls back to the default — the
  // loadConfig parser floors at 1_000 ms to avoid silent
  // zero-timeout kills.
  runnerCallTimeoutMs: number;
  expertTimeoutMs: number;
  // How many experts the dispatch runs at the same time.
  // BOOP_EXPERT_CONCURRENCY; 1 is the sequential run, the
  // default of 3 is the bound the 2026-08-29 boop-214
  // incident (OpenRouter 402 in_flight_budget_exhausted)
  // required. A zero or negative value falls back to the
  // default.
  expertConcurrency: number;
  walkthroughTimeoutMs: number;
  // BOOP-327: the PR's changed files, set by the walkthrough
  // sub-stage so the reference checker can tell an abbreviated
  // path from a hallucinated one. Riding on ctx (not a
  // generateWalkthrough parameter) keeps the module's (ctx, deps)
  // shape: an override that forwards just (ctx, deps) cannot
  // silently drop it.
  changedPaths?: readonly string[];
  // stepCap → agent-loop step bound (lib/opencode/bridge.ts).
  stepCap: number;
  // STE polisher controls. Forwarded from loadConfig so the workflow
  // sub-stages can read them without re-parsing env. The polisher
  // loop is a no-op when steLintEnabled=false (the mechanical pass
  // still runs and emits drift telemetry).
  steLintEnabled: boolean;
  steMaxDrift: number;
  steMaxIterations: number;
  // BOOP-455: the review Job's activeDeadlineSeconds, forwarded
  // by the receiver as BOOP_JOB_DEADLINE_SECS. Zero/unset = no
  // budget signal — every stage runs. Positive = the wall clock
  // the run must finish inside; the workflow computes the
  // remaining budget from it and skips optional stages
  // (adversary-traps, the STE polisher loop) when it runs low.
  jobDeadlineSecs: number;
  // BOOP-157: the auto-fix budget slice (parsed in loadConfig).
  // The fix stage reads these; 409's diff bounds and 411's loop are
  // the consumers.
  autofixDeadlineMs: number;
  autofixMaxIterations: number;
  autofixMaxFiles: number;
  autofixMaxLines: number;
  // Meta-review challenge/refine loop knobs. metaReviewPasses
  // bounds the challenge → refine iterations (default 2);
  // validateEnabled toggles the validator LLM call (default
  // on; BOOP_VALIDATE_ENABLED=0 disables). The loop always
  // exits fail-forward: after the pass budget is spent the
  // run continues with whatever findings survived.
  metaReviewPasses?: number;
  validateEnabled?: boolean;
  // BOOP-90: the Decisions API (Jev) module. `decisionModel`
  // pins the model id; unset means the built-in default.
  //
  // There is deliberately no `decisionsEnabled` field here. The
  // module-wide brake (BOOP_DECISIONS_ENABLED=0) and every
  // per-decision switch are read from `Deps.env` by
  // `isDecisionEnabled` in lib/decisions/policy.ts, at the seam
  // where the gate fires. A second copy on Ctx would be a brake
  // nobody pulls, and a new decision would need a field here to
  // stay consistent with a gate that never read it.
  decisionModel?: string | null;
  reviewId?: string;
  // Narration augmentation: the narrate sub-stage injects the
  // walkthrough + findings so the LLM prompt can consume them
  // without re-reading from state.
  walkthrough?: string;
  // Set by the narrate sub-stage when the walkthrough the runner
  // forwarded is the placeholder (LLM call failed, empty response,
  // or refusal detected). The narrator prompt shortens its data
  // section in that case so the model is not asked to orient on a
  // "(walkthrough unavailable — experts are reading the diff
  // directly)" line and forced to either hallucinate or refuse.
  walkthroughIsPlaceholder?: boolean;
  findings?: Finding[];
  // Pre-rendered "Prior findings: N fixed, N still open,
  // N not verifiable" block. Set by the prior-findings
  // sub-stage on re-review; the prompt builder prepends it
  // to the narrator's data section so the narrator sees
  // the prior-finding classification as source material.
  priorFindingsBlock?: string;
  // BOOP-68: pre-rendered prior-adjudications block for the expert
  // prompts. Set by the prior-adjudications sub-stage (which runs
  // before dispatch) from the seeded or receiver-fed prior findings;
  // empty on a first review, so the expert prompt renders
  // byte-identical to the pre-BOOP-68 shape. Read by
  // buildExpertPrompt only — the narrator keeps its own
  // priorFindingsBlock triage block.
  priorAdjudicationsBlock?: string;
  // Pre-rendered "PR narrative (established analysis)" block.
  // Set by the pr-narrative sub-stage when a grounding
  // narrative exists (authored fresh or reused from the PR's
  // meta dir). The narrator + experts read it as the common
  // base so every re-review starts from the same analysis
  // instead of re-deriving intent from scratch.
  prNarrativeBlock?: string;
  // BOOP-108: pre-rendered code-graph briefing (counts and
  // paths for the changed symbols' callers / callees / blast
  // radius). Set by the code-graph sub-stage when the tenant
  // has the flag on AND the repo has an index. Read by the
  // experts and the narrator.
  //
  // Capped hard and deliberately rendered as counts and paths
  // rather than source: this block is prepended to three expert
  // prompts plus the narrator's, so its token cost is multiplied
  // by the dispatch width. The graph says *where to look*;
  // read_file and the `code_search` tool fetch the code.
  tokenadeIndexBlock?: string;
  // BOOP-323: bounded co-change pointers mined from commit history.
  // Set by the code-graph sub-stage after the structural briefing;
  // advisory context only.
  coChangeBlock?: string;
  // BOOP-299: the repo's learnings document, as a heading TOC with
  // line ranges plus the path the model reads ranges out of. The
  // body is NEVER inlined — the point of the TOC is that the
  // context cost of the document stays flat as it grows, and a
  // block carrying the body would multiply that cost by the
  // dispatch width exactly like tokenadeIndexBlock does. Set by the
  // `learnings` sub-stage when the tenant has the flag on.
  learningsBlock?: string;
  // BOOP-299: absolute path of the seeded learnings document,
  // from BOOP_LEARNINGS_FILE. This is NOT the switch for the
  // `read_learnings` tool — buildAgentTools keys that off
  // learningsAvailable, because this field is populated at boot
  // whether or not the `learnings` flag is on.
  learningsFile?: string;
  // BOOP-320: where a verification script is written, from
  // BOOP_VERIFICATION_SCRATCH_DIR. Absent means the default: a
  // sibling of the work tree, so the auto-fixer never stages the
  // script.
  verificationScratchDir?: string;
  // BOOP-299: the document has been seeded to learningsFile and is
  // safe to read. This is the switch buildAgentTools keys
  // `read_learnings` off — deliberately NOT learningsFile, which
  // loadConfig populates at boot whether or not the flag is on, and
  // NOT learningsBlock, which would couple tool registration to how
  // the prompt happens to render. The `learnings` sub-stage sets it
  // in the same breath as a successful seed, so the prompt and the
  // tool can never disagree.
  learningsAvailable?: boolean;
  // Preloaded repo learnings for local reviews using remote tenant context.
  // When set (including null for "checked remote and none existed"),
  // fetchRepoLearnings returns it directly without needing dashboard creds.
  preloadedLearnings?: { body: string; revision: number } | null;
  // BOOP-324: pre-rendered approved mined rules block. Set by the
  // `mined-rules` sub-stage when the tenant has the flag on. Read
  // by experts and narrator.
  minedRulesBlock?: string;
  // Preloaded approved mined rules for local reviews using remote tenant context.
  preloadedMinedRules?: import("./lib/mined_rules.ts").ApprovedMinedRule[];
  // BOOP-325: the team's prior verdict per finding, keyed by the
  // runner's per-run finding id. Set by the `relevance-provenance`
  // sub-stage, which runs BEFORE meta-review because the validator
  // is the consumer. The value is the record the receiver holds for
  // the finding's semantic key (lens | path | normalized title), so
  // a finding that moved down the file still matches the row the
  // team decided on.
  provenanceByFindingId?: Record<string, import("./lib/relevance_provenance.ts").RelevanceProvenanceRecord>;
  // BOOP-326: pre-rendered risk area block. Set by the `risk-areas`
  // sub-stage when the PR touches known bug locations. Read by
  // experts and narrator.
  riskAreasBlock?: string;
  // Coverage gaps the walkthrough surfaced (file too large,
  // language unknown). The prompt
  // builder passes them to the narrator so the TL;DR
  // leads with what was *not* covered.
  coverageGaps?: string[];
  // BOOP-297: the deterministic file-selection scope, rendered as a
  // prompt block. Like ctx.tokenadeIndexBlock, it is written once by the
  // select sub-stage and read by the walkthrough and narrator prompts.
  // Empty when selection was skipped or selected nothing.
  reviewScopeBlock?: string;
  // BOOP-306: the repository's own conventions (AGENTS.md + repo skill
  // files), rendered as a DATA block. Set by the repo-context
  // sub-stage; empty when the repo ships neither file.
  repoContextBlock?: string;
  // BOOP-307: the configured CI artifact, rendered behind untrusted
  // markers. Empty when no artifact is configured or readable.
  ciArtifactBlock?: string;
  // #1364: parsed BOOP_STACK_PLAN_JSON from loadConfig (null for
  // default-branch or non-stack PRs).
  stackPlan?: import("./lib/stack_plan.ts").StackPlan | null;
  // #1367: parsed BOOP_STACK_VECTOR_JSON from loadConfig (null for
  // non-stacked PRs).
  stackVector?: import("./lib/stack_vector.ts").StackVector | null;
  // #1367: parsed BOOP_STACK_ANCESTOR_DELTA_JSON from loadConfig (null
  // unless re-enqueued after an ancestor synchronize).
  stackAncestorDelta?: import("./lib/stack_vector.ts").StackAncestorDelta | null;
  // #1364: resolved stack plan rendered behind the prompt's shared
  // untrusted marker pair by attachSharedUntrustedBlocks. Empty when
  // the stack_plan flag is off or the stack plan is not resolved.
  stackPlanBlock?: string;
  // #1363: stack seams computed in fork-point coordinates by the scope
  // sub-stage when the stack_seams flag is on and stackPlan is resolved.
  stackSeams?: import("./lib/stack_seams.ts").StackSeamsResult | null;
  // #1363: stack seams rendered behind the prompt's shared untrusted
  // marker pair by attachSharedUntrustedBlocks. Empty when the
  // stack_seams flag is off or the PR has no resolved stack plan.
  stackSeamsBlock?: string;
  // BOOP-305: the per-language rule bindings for this run, one per
  // rule file that won at least one selected path. Set by the rules
  // sub-stage; read by the experts, which merge the matching
  // checklists over the skill contract. Absent when the rule layer
  // is off, when the rules directory is unreadable, or when
  // selection did not run.
  ruleBindings?: import("./lib/rules/rules.ts").RuleBinding[];
  // BOOP-73: sibling test-gap clusters the kill filter
  // flagged among the kept findings. The prompt builder
  // tells the narrator to render each cluster as ONE table
  // row whose Summary cell lists the surfaces; the inlines
  // carry the per-surface detail.
  testGapClusters?: import("./lib/kill_filter.ts").TestGapCluster[];
  // BOOP-358: the CALLER's pre-computed diff range, when the caller
  // forwards one. It is the caller's pin and nothing else writes it:
  // the resolved scope lives in `ctx.scope`, so the checkpoint gate
  // can read this field to decide whether a caller pinned the range
  // without mistaking the scope's own answer for a pin.
  diffRange?: string;
  // BOOP-358: the resolved review scope — the range the review walks
  // and the authoritative changed-file set. Written once by the scope
  // sub-stage and read by every consumer that needs to know what the
  // PR changed.
  //
  // Unset means the scope was never resolved (a resumed pod whose
  // scope sub-stage a prior pod passed). Consumers fall back to
  // deriving the range themselves, which is the pre-BOOP-358
  // behaviour: doubt reviews MORE, never less.
  scope?: import("./lib/diff_scope.ts").DiffScope;
  // BOOP-301: the checkpoint gate's answer. Only `true` permits the
  // previousHead...head range. `false` and absent both review full:
  // absent is the resume path (the sub-stage was already recorded, so
  // it is skipped) and the old-caller path, and neither may inherit a
  // delta whose gate did not run in this process.
  checkpointAllowsNarrowing?: boolean;
  // BOOP-302: the re-review delta, computed as a range-diff over two
  // synthetic squash commits (lib/git.ts reviewDelta). `available`
  // carries the post-processed delta in reviewDeltaText; `empty` means
  // the PR's patch is unchanged since the previous review (a rebase or
  // squash only); `unavailable` means git could not build it and every
  // consumer falls back to the raw review range. Unset on a first
  // review.
  reviewDeltaStatus?: ReviewDeltaStatus;
  reviewDeltaText?: string;
  // Optional: PR title forwarded by the receiver (jobbuilder
  // // pulls it from the webhook payload). The classifier
  // // prompt uses it as the primary signal; when absent the
  // // prompt writes "(no title)" and the filename + diff
  // // stats alone are the signal.
  prTitle?: string;
  // Optional: PR description body (local review flow passes it
  // from `gh pr view`; the K8s webhook path may add it later).
  // The pr-narrative author prompt uses it as the intent
  // signal; when absent the prompt writes "(no PR description)".
  prBody?: string;
  // Optional: paths is sometimes attached by test fixtures
  // (production wires paths through deps, not ctx). Accept the
  // shape defensively.
  paths?: { repoDir: string; configSrc: string };
  // BOOP-8: pre-rendered <available-tests> block the prompt
  // builder inlines. Populated by the narrate sub-stage from
  // state.setupManifest; absent when the manifest has no tests.
  // The block is empty string -> omitted; non-empty -> the model
  // sees each test's name + command and can pick which to run
  // via run_command.
  availableTests?: string;
  // The skills the dispatch stage ran this review (lens names
  // from state.lensTelemetry). The narrator prompt inlines ONLY
  // these skills' markdown — a 30-skill catalog inlined
  // wholesale would balloon the prompt with checklists that
  // never ran.
  dispatchedSkills?: string[];
  // BOOP-15: when the receiver has provisioned a tenant PVC
  // (BOOP-14), tenantRepo is the "(tenant, owner, name)"
  // triple and repoMountPath is the on-PVC subPath. cloneRepo
  // branches on tenantRepo: empty -> legacy clone path;
  // present -> cached fetch + checkout. Sourced from
  // BOOP_TENANT_REPO + BOOP_REPO_MOUNT_PATH env vars in
  // lib/config.ts:loadConfig; absent on legacy single-tenant
  // clusters (the BOOP-14 / BOOP-15 path was never
  // onboarded).
  tenantRepo?: string | null;
  repoMountPath?: string | null;
  // BOOP-551: the isolated mode's paths. The shared git cache the
  // review borrows objects from, and the directory this review's
  // structural index lives in. Both absent in the shared mode. See
  // the receiver's repo_mode.go for the mode.
  tenantCacheDir?: string | null;
  tokenadeDir?: string | null;
  // BOOP-44 D1: feature flags the receiver resolved for this
  // tenant at Job-submit time (BOOP_FEATURE_FLAGS_JSON, parsed
  // once in loadConfig). Absent in tests and in the local flow —
  // every flag then reads as disabled, which is the safe
  // default for optional behavior.
  featureFlags?: import("./lib/flags.ts").FeatureFlags;
  // BOOP-329: the deepest review depth the tenant's plan buys.
  // Absent = the base tier, the tight end of the ladder: a cap
  // that could not be read must tighten the review, not lift it.
  reviewMaxDepth?: import("./lib/review_depth.ts").ReviewDepth;
  // BOOP-30: per-tenant config docs delivered by the
  // receiver as inline Job env vars (BOOP_PERSONA_JSON,
  // BOOP_MODELS_JSON, BOOP_DEFAULT_SKILL_SET_JSON,
  // BOOP_CUSTOM_SKILLS_JSON). Raw document strings; consumers
  // parse + validate at their seam and log a corrupt doc
  // instead of failing the run. Null/absent → built-in
  // defaults apply.
  personaJson?: string | null;
  personaAddendumJson?: string | null;
  personaSlug?: string | null;
  skillsJson?: string | null;
  skillQuota?: string | null;
  skillsTier?: string | null;
  // BOOP-1378: the resolved bundle set (the packet set), capped by
  // the tier's packet ceiling. The registry binds it as the run's
  // bundle menu at boot: the concern bundles the plan may assign and
  // a packet may dispatch under. Null/absent = the static bundle
  // catalog applies.
  packetSetJson?: string | null;
  // BOOP-49: the pr_type_experts table, {"<pr-type>": [...]}.
  prTypeExpertsJson?: string | null;
  modelsJson?: string | null;
  defaultSkillSetJson?: string | null;
  customSkillsJson?: string | null;
  // Parsed at boot (index.ts) from customSkillsJson: custom
  // lens name → the authored entry. The dispatch stage appends
  // these names to the panel, bounded by the tier quota
  // (BOOP-341); makeCustomExpert builds the system prompt from
  // the shared contract + the body (no file read) and honours
  // the entry's own model/temperature. Null/empty when the
  // tenant ships none.
  customLenses?: Record<string, CustomLens>;
};

/**
 * CustomLens is one tenant-authored review lens as it arrives
 * in BOOP_CUSTOM_SKILLS_JSON (BOOP-341). `prompt` is required
 * and the receiver's validator enforces it; `model` and
 * `temperature` are the v2 first-class per-lens overrides and
 * take precedence over the agents.yaml / models-doc settings of
 * the same name (makeCustomExpert).
 */
export type CustomLens = {
  name: string;
  prompt: string;
  model?: string;
  temperature?: number;
};

// --- Deps ---------------------------------------------------------------

/**
 * Deps: the DI bag every lib function reads.
 *
 * Two flavours in practice: a full production deps (built in
 * makeDeps in index.ts) and a minimal test deps (a recording
 * object in workflow_test_helpers.ts). The shared fields are listed
 * first; the conditional fields below are null in tests.
 */
export type Deps = {
  // Scoped structured events for this run, stage, or expert.
  runEvents?: import("./lib/run_events.ts").EventContext;
  // File system + subprocess
  fs: FsLike;
  execFile: ExecFileLike;
  spawnFn?: SpawnFn;

  // BOOP-109: whether this repo has a code-graph index AND the
  // tenant is in the rollout. Resolved once in the fetch stage
  // (right after checkout — only the runner knows if this repo
  // was onboarded after BOOP-107) and read by buildAgentTools to
  // decide whether to register the `code_search` tool.
  //
  // A plain boolean rather than a probe because buildAgentTools is
  // sync. Undefined means off, which is the safe default for
  // every caller that has not gone through the fetch stage.
  tokenadeIndexAvailable?: boolean;

  // BOOP-111: the tenant's resolved feature flags, mirrored onto
  // deps so the prompt builder can describe `git_log` under its
  // own `code_history` flag. Same source as ctx.featureFlags
  // (BOOP_FEATURE_FLAGS_JSON); deps is the surface the tool and
  // prompt layers already read.
  featureFlags?: import("./lib/flags.ts").FeatureFlags;

  // GitHub / Octokit
  fetchImpl: FetchLike;
  OctokitCtor?: OctokitCtorLike;

  // Environment snap
  env: { OPENROUTER_API_KEY: string } & Record<string, string>;

  // Paths
  paths: {
    repoDir: string;
    configSrc: string;
    netrc: string;
    gitconfig: string;
  };

  // Cleanup
  cleanup: CleanupRegistry;

  // Logging
  log: LogFn;
  errlog: LogFn;
  // Optional log accumulator. When set, every log call also
  // appends the JSON-encoded line to this array so the local
  // CLI can write a full run.jsonl artifact (Q1 2026 retro:
  // the operator chasing a partial-failure placeholder had
  // no on-disk record of which experts ran and which
  // models they used; the artifact only had aggregate
  // telemetry). Production runs leave this unset — the log
  // already streams to stdout where kubectl logs picks it
  // up. The local-run wrapper allocates a [] here so the
  // artifact path can read finalState.runLog.
  runLog?: string[];

  // Octokit slot
  setOctokit: (octokit: OctokitLike | null) => void;
  getOctokit: () => OctokitLike | null;

  // Ctx helper (QUB-99)
  currentCtx: () => Ctx;

  // Status
  postStatus: (stage: string, detail?: string) => Promise<void>;

  // Stage helpers
  cloneRepo: (token: string, ctx: Ctx, deps: Deps) => Promise<void>;
  expertOverrides?: Record<string, ExpertOverrideValue>;
  // Q3 2026: in-flight expert-dispatch snapshot. When set,
  // runExperts reads this file on entry (skipping experts
  // whose results are already there), appends each expert's
  // findings + telemetry as it completes, and writes the
  // file back. The file lives under the review's workdir
  // (or anywhere the operator points it) so a retry can
  // pick up where the previous attempt left off. The
  // format is JSON: { completed: [...], findings: [...],
  // lensTelemetry: [...], failed: [...] }.
  dispatchSnapshotPath?: string;
  generateWalkthrough?: (
    ctx: Ctx,
    deps: Deps,
  ) => Promise<{ walkthrough: string; telemetry: Telemetry | null }>;
  sleep?: (ms: number) => Promise<void>;
  // Pre-computed diff range forwarded by the caller (e.g. the
  // prompt builder) so the git_diff tool does not have to
  // re-derive it from ctx.
  diffRange?: string;
  // Per-stage POST helper (QUB-109 waterfall). Optional; the
  // dashboard.ts default is used when the runner does not
  // attach a custom hook.
  postStage?: (
    stageName: string,
    ctx: Ctx,
    deps: Deps,
    opts?: PostStageOpts,
  ) => void | Promise<void>;
  // Per-read retry overrides for the SKILL / lens loaders.
  // The default values live in prompt.ts; tests inject lower
  // counts to exercise the failure path immediately.
  retries?: { skill: number; lens: number };
  // Per-call SDK overrides (Q1 2026 "let it fly"). The SDK
  // wrapper reads these off `deps` directly: `stepCap`
  // caps the agent tool loop, `timeoutMs` is
  // the per-call ceiling in ms. Surfaced as Deps fields so
  // a test can inject lower values without rebuilding the
  // env. Production wires them from ctx.stepCap /
  // ctx.runnerCallTimeoutMs in index.ts.
  stepCap?: number;
  timeoutMs?: number;
  // BOOP-455: the run's wall-clock budget — the same value
  // `state.runBudget` carries. `runStages` stamps it here so the
  // dispatch pool can bound its own calls by the time the Job has
  // left: the expert calls set their own per-call timeout (the
  // 15-min expert ceiling) and so never inherit the
  // budget-tightened `deps.timeoutMs` the other stages read.
  // Unset when the receiver forwarded no deadline (local runs, an
  // older receiver): the dispatch then runs unbounded, as it
  // always did.
  runBudget?: RunBudget;
  // Walkthrough model override. Production uses ctx.openrouterModel;
  // an operator can force a specific model for the walkthrough via
  // this dep.
  walkthroughModel?: string;
   // BOOP-59: per-Job prompt-cache key. workflow.ts pins this
   // to `boop-<jobName>` once per run so every dispatch stage
   // (walkthrough, classify, expert, narrator, ste polisher,
   // validator) shares the same cache prefix. Per-stage keys
   // are layered on top when the stage's prefix shape diverges
   // enough to warrant a separate cache. The key flows to
   // `ResponsesRequest.promptCacheKey` via callOpenRouter.
   promptCacheKey?: string;
   // Broadcast session id. The same value the Decisions API
   // client sends (`ctx.jobName`, see decisions/client.ts), so
   // chat calls and decisions group under one OpenRouter
   // Broadcast session per run. Flows to
   // `ResponsesRequest.session_id` via callOpenRouter.
   sessionId?: string;
   // BOOP-65: the run id (ctx.reviewId) stamped onto every
   // stream sink's meta.json + the artifact manifest's streams
   // block. Threaded by index.ts alongside streamsDir.
   runId?: string;
   // BOOP-65: the `<outDir>/streams/<runId>` directory the
   // per-stage stream sinks write into. Unset on runs without
   // an artifact dir (production K8s today) — the sinks are
   // disabled and no stream files are written. The local
   // review CLI sets it to <outputDir>/streams/<reviewId>.
   streamsDir?: string;
   // BOOP-65: the per-stage sink built by `withStreamSink`
   // (lib/streams.ts) and consumed by callOpenRouter via the
   // CallDeps spread. Stage functions receive a deps copy with
   // this field set for their stage; the shared runtime deps
   // object itself never carries one.
   streamSink?: StreamSink;
  // Underlying fetch. The graphQL helper in github/auth
  // accepts either `fetch` (the default) or `fetchImpl`
  // (the override); production wires the global fetch and
  // tests inject a fake.
  fetch: FetchLike;

  // Retry policy
  stageMaxAttempts?: number;
  stageBackoffBaseMs?: number;
  stageBackoffMaxMs?: number;

  // BOOP-19: the per-Job artifact runtime (see CallDeps
  // above). Built once in index.ts; the call sites spread it
  // into their callOpenRouter args, tools reads it for
  // run_command + git_diff captures, and the end-of-run path
  // flushes it via postRunnerArtifactsIfAny.
  artifacts?: import("./lib/artifacts.ts").ArtifactsRuntime;

  // #1004: serve model and recorded tool calls from a recording instead
  // of the provider. Every stage spreads `...deps` into CallDeps, so a
  // replay runtime reaches callModel without a per-stage override. A
  // lookup miss throws ReplayMissError; nothing falls back to a live
  // call.
  replay?: import("./lib/replay.ts").ReplayRuntime;

  // Test seam — callOpenRouter override for the SDK call
  callOpenRouter?: (prompt: string, deps: CallDeps) => Promise<CallResult>;

  // BOOP-90: test seam for the Decisions API call. Production
  // leaves this unset and the call sites resolve the real client
  // (lib/decisions/client.ts); tests inject canned answers so no
  // test asserts on a shape the provider invented.
  decide?: (
    req: Omit<
      import("./lib/decisions/types.ts").DecisionsRequest,
      "model"
    >,
    deps?: Partial<import("./lib/decisions/client.ts").CallDecisionsDeps>,
  ) => Promise<import("./lib/decisions/types.ts").DecisionsResponse>;
  // BOOP-90: the per-run collector for `decisions:<name>` lens
  // rows. A stage pushes a row when it serves a decision; the
  // workflow flushes the array with the expert lens telemetry at
  // end of run. Optional so a stage that runs without the
  // collector (tests, a partial deps bag) skips the push rather
  // than failing.
  decideLensTelemetry?: LensTelemetry[];

  // BOOP-308: the per-run read tracker the tools mark and the narrate
  // stage reads. Absent on callers that do not run the select stage
  // (tests, previews); tools then do not record and no nudge fires.
  readCoverage?: import("./lib/reading_coverage.ts").ReadCoverage;
};

// --- State --------------------------------------------------------------

/**
 * State: the shared state every stage mutates.
 *
 * The orchestrator owns the State object; the stages read and
 * write fields on it. The fields are populated lazily (the
 * handshake stage writes installationToken + providerApiKey +
 * octokit; the walkthrough sub-stage writes walkthrough; etc.)
 * so any given stage reads only a subset.
 */
export type State = {
  // Auth
  installationToken?: string;
  // The selected provider's credential (openrouter, opencode, or a
  // custom BOOP_LLM_PROVIDER). Named for the role, not the vendor:
  // apiKeyGate and every model call read it whichever provider runs.
  providerApiKey?: string;
  octokit?: OctokitLike;

  // Walkthrough
  walkthrough?: string;
  walkthroughTelemetry?: Telemetry | null;

  // BOOP-1371: the contract cards the survey produced. Populated
  // by the survey sub-stage; absent when the survey did not run or
  // produced nothing. The cards are the input to the packet
  // partition (a later ticket), and an empty set is a normal
  // outcome: the caller falls back to the chunk partition.
  contractCards?: ContractCard[];
  contractSurveyTelemetry?: Telemetry | null;

  // BOOP-1372: the concern bundle each contract is reviewed under.
  // Populated by the assignment sub-stage from the cards above; an
  // empty set is a normal outcome (the survey named no contracts),
  // and the caller falls back to the chunk partition.
  contractAssignments?: ContractAssignment[];

  // BOOP-1374: one result per packet, in plan order. Populated by
  // the packet dispatch stage; each result carries the packet's
  // answer (the findings, the verdict, the ranges read, the
  // unverified concerns, the non-issues) and what the runner knows
  // about how that answer came about. The orchestrator (#1375)
  // reads them; an absent set means the packet dispatch never ran.
  packetResults?: PacketResult[];

  // BOOP-1375: what the orchestrator decided about the packets'
  // answers. Populated by the orchestrator sub-stage; absent when the
  // stage did not run. It carries the deduped findings, the inline and
  // summary sets, the dropped set (each drop with its reason), the
  // bounded follow-up packets, and the contracts no packet answered.
  orchestrator?: OrchestratorResult;

  // BOOP-1373: the plan the partition built. Populated by the plan
  // sub-stage when the partition produced a usable plan; absent when
  // it did not, and the dispatch stage falls back to the chunk
  // partition and the skill dispatch. The packet dispatch and the
  // orchestrator read it: a packet is scoped to the plan, and the
  // orchestrator adjudicates the plan's packets.
  plan?: Plan;

  // BOOP-1377: why the plan could not be produced, when it could not.
  // The fail-open record: the dispatch stage reads it, runs the
  // fallback, and the summary states that the fallback ran. Absent
  // when the plan was produced.
  planFallback?: import("./lib/plan_fallback.ts").PlanFallback;

  // BOOP-1379: the coverage the review publishes. Computed once per
  // run, at narrate time, from the tracker's units and the fallback
  // record. It rides the narrator prompt as a coverage gap, and the
  // summary stage publishes it as the runner-owned "Review coverage"
  // section. Absent when the run never reached the narrate stage.
  coverageReport?: import("./lib/reading_coverage.ts").CoverageReport;

  // PR grounding narrative (BOOP-PR-META). Populated by the
  // pr-narrative sub-stage: the narrative text plus the head
  // SHA it was authored/amended against. When authoredAgainstSha
  // matches the current head SHA the narrative is reused
  // verbatim and the classify sub-stage short-circuits.
  prNarrative?: {
    text: string;
    authoredAgainstSha: string;
    classification?: Classification;
  };

  // BOOP-108: the structural briefing before it is rendered into a
  // prompt block. Present only when this run's Tokenade index built
  // and resolved at least one symbol; absent otherwise, and silent.
  tokenadeIndexBriefing?: import("./lib/tokenade_briefing.ts").TokenadeBriefing;

  // BOOP-299: what the `learnings` sub-stage read off the
  // receiver, and what the `reflection` sub-stage needs to decide
  // whether to write. `revision` is the concurrency token the write
  // must quote back; 0 means the repo had no document yet, which
  // is a valid write (the insert path has nothing to conflict
  // with). Absent when the fetch failed — a knowledge feature must
  // never fail a review, so "no document" and "could not read the
  // document" converge on seeding an empty one.
  learnings?: import("./lib/learnings.ts").RepoLearningsDoc;
  // BOOP-324: the approved mined rules read from the receiver.
  minedRules?: import("./lib/mined_rules.ts").ApprovedMinedRule[];
  // BOOP-325: the team's prior verdict per finding, keyed by the
  // runner's per-run finding id. Populated by the
  // `relevance-provenance` sub-stage.
  provenanceByFindingId?: Record<string, import("./lib/relevance_provenance.ts").RelevanceProvenanceRecord>;
  // BOOP-326: the risk areas touching the current change. Populated
  // by the `risk-areas` sub-stage.
  riskAreas?: import("./lib/risk_areas.ts").RiskAreaRecord[];
  // BOOP-299: the reflection turn's token + cost. It is an
  // orchestrator stage, not a lens, so it feeds
  // buildOrchestratorLensRow alongside the walkthrough,
  // classifier, and narrator. Without this the turn's cost is
  // invisible on the dashboard.
  reflectionTelemetry?: Telemetry | null;

  // BOOP-110: test files the structural index says this PR reaches,
  // computed from the diff's own file list. Populated by the
  // structural-context sub-stage, consumed by the narrate stage when
  // rendering `<available-tests>`. Absent when there is no index.
  affectedTests?: string[];
  // True when the changed set exceeded the lookup cap, so
  // `affectedTests` is a partial answer. The narrator must say so.
  affectedTestsTruncated?: boolean;
  // True when the affected-test lookup failed. The narrator gets a
  // failure notice, never the cap caveat that describes a partial
  // success.
  affectedTestsFailed?: boolean;
  // Number of changed source files the PR deleted. The CLI cannot query
  // a missing path, so tests that depended on these files are absent.
  affectedTestsOmitted?: number;

  // BOOP-135: analysis-condition numbers collected during the
  // run (repo size + file count from the clone stage, diff
  // shape from one numstat exec, structural index stats from the
  // graph sub-stage). Absent fields are measurements the run
  // never took; index.ts posts the assembled wire body at
  // end-of-run, best-effort.
  runStatsDraft?: import("./lib/run-stats.ts").RunStatsDraft;
  // BOOP-135: the structural index statistics read once, right after
  // the build in the fetch stage, and passed out via state so the
  // end-of-run POST never re-queries the index.
  tokenadeIndexStats?: import("./lib/tokenade_index.ts").TokenadeIndexStats;

  // Classification
  classification?: Classification;
  classificationTelemetry?: Telemetry | null;

  // Prior findings (re-review deltas). Populated by the
  // prior-findings sub-stage after gather; the narrator
  // reads priorFindingsSummary.block and prepends it to
  // the summary so the author sees "fixed / still open /
  // not verifiable" at the top of the new review.
  priorFindings?: Array<Finding & { status: PriorFindingStatus; rationale: string }>;
  priorFindingsSummary?: PriorFindingSummary;
  // BOOP-68: the pre-rendered prior-adjudications block the expert
  // prompts inline. Set by the prior-adjudications sub-stage (before
  // dispatch) alongside priorFindings above; the rows it was built
  // from are an intermediate and do not live on state.
  priorAdjudicationsBlock?: string;
  // BOOP-318: the tenant's repeatedly-ignored lenses, fetched once by
  // the prior-findings stage. The narrate stage re-applies the cap
  // after meta-review and the adversary pass, which can merge or
  // re-raise a finding from a suppressed lens.
  addressedSignal?: import("./lib/prior_findings.ts").FindingTypeSignal[];

  // Dispatch + meta-review
  findings?: Finding[];
  // Kill-filter rejections. Populated by the kill-filter
  // sub-stage. The runner POSTs the union of findings +
  // rejectedFindings to the receiver so the dashboard's
  // "kill filter ratio" panel sees both.
  rejectedFindings?: Finding[];
  // BOOP-73: sibling test-gap clusters among the kept
  // findings (≥ 3 findings, same severity + title shape,
  // shared parent directory). Presentation only — the
  // narrator is told to render each cluster as one table
  // row whose Summary lists the surfaces; nothing is
  // rejected or merged.
  testGapClusters?: import("./lib/kill_filter.ts").TestGapCluster[];
  // Summary of the meta-review challenge/refine loop,
  // populated by the meta-review sub-stage for telemetry
  // and the dashboard.
  metaReviewSummary?: {
    passes: number;
    reDispatched: string[];
    rejected: number;
    revised: number;
  };
  // BOOP-317: the independent adversary pass's audit trail. `ran` is
  // false on the fail-open / disabled paths, so a retrospective can
  // tell "the skeptic agreed" from "the skeptic never ran".
  adversarySummary?: {
    ran: boolean;
    aiGenerated: boolean;
    // The probability a challenged finding had to clear before action.
    // Lower means more willing to drop; it is a floor, not a score.
    dropThreshold: number;
    dropped: number;
    downgraded: number;
  };
  // BOOP-380: the adversary trap pass's audit trail. `ran` is false on
  // the fail-open / disabled paths, so a retrospective can tell "the
  // pass ran and surfaced nothing" from "the pass never ran".
  // `reason` names the skip when the pass was skipped deliberately —
  // "skipped: review time budget low (BOOP-455)" on a re-review that
  // spent its wall clock on the dispatch adjudication — so the
  // telemetry records WHICH stages were skipped under budget
  // pressure, not just that they didn't run.
  adversaryTrapSummary?: {
    ran: boolean;
    generated: number;
    suppressed: number;
    rejected: number;
    reason?: string;
  };
  // BOOP-471: the pre-existing gate's audit trail. `ran` is false on
  // the skip and fail-soft paths, so a retrospective can tell
  // "checked, nothing stamped" from "the gate never ran"; `reason`
  // names a deliberate skip (no repo, no scope, no base commit). The
  // stamped findings stay in `state.findings` — the demotion is
  // presentational (the summary + inlines stages read the stamps
  // off the kept list).
  preExistingSummary?: {
    ran: boolean;
    checked: number;
    demoted: number;
    reason?: string;
  };
  // True when the review's routing was guessed rather than planned.
  //
  // BOOP-1377: the PR-type classifier left the review path with
  // the classify stage, so the flag now means one thing: the plan
  // could not be produced and the fallback panel ran. The narrate
  // sub-stage reads it to add a coverage gap, and the summary stage
  // reads it to mark coverage partial, so a fallback review never
  // reads as a confident approval. The name is the historical one:
  // the retro agent's rubric reads it as "the routing was guessed",
  // which is exactly what the fallback means.
  classifierDegraded?: boolean;
  lensTelemetry?: LensTelemetry[];
  // Failed experts from the dispatch stage. Populated by
  // runExperts when one or more experts threw (missing lens
  // file, LLM 5xx, parse failure). The dashboard's "expert
  // reliability" panel reads this; the narrator sees zero
  // findings when every expert failed and falls into its
  // placeholder path.
  failedExperts?: Array<{ name: string; err: unknown }>;
  // Set when the narrator threw and the review is the synthesized
  // partial-failure one. The summary stage reads it to mark coverage
  // failed, whatever confidence the synthesized review carries.
  narrateFailed?: boolean;

  // The expert panel the dispatch stage picked for this run
  // (lens names, in dispatch order). Set before runExperts
  // fires; the run-index row (runs.jsonl) derives
  // expertsCompleted/expertsFailed from this list so the
  // per-PR meta dir answers "did the panel actually run?"
  // without re-reading the dispatch snapshot.
  dispatchedExperts?: string[];

  // Findings the narrator folded into another finding's row
  // (or prose) — the summary surfaces fewer findings than the
  // canonical kill-filter output. One entry per folded finding:
  // `foldedInto` is the narrator id of the surviving table row
  // when exactly one kept row shares the finding's path, else
  // null (folded into prose). Populated by the narrate
  // sub-stage from the reconciler's report; the artifact
  // writer emits it into findings.json so the merge is
  // auditable (2026-09-16 retro: two experts posted the same
  // 1s-deadline finding and only the merge's output was
  // visible — no record said so).
  //
  // BOOP-82 partition: this record is the invariant's hidden term —
  // posted findings the summary shows neither as a Findings-table row
  // nor in the "Also flagged (not inlined)" section (merged into
  // prose, rendered as a fold-section bullet, visible only as an
  // inline, or beyond the section's 12-row cap). The visible half of
  // that partition rides `overflowRows`.
  dedupeRecord?: DedupeRecordEntry[];

  // BOOP-82: the findings the summary renders in the "Also flagged
  // (not inlined)" section (at most OVERFLOW_MAX_ROWS rows) — the
  // invariant's visible term, `dedupeRecord`'s hidden half's
  // complement among the no-row findings. The artifact writer emits
  // it into findings.json as `overflow`.
  overflowRows?: OverflowRow[];

  // Review (summary + inlines + confidence)
  review?: Review;

  // Coverage gaps surfaced during the narrate sub-stage (failed
  // experts, missing fixtures, etc.). The
  // runner's `walkthroughCoverageGaps` helper computes these
  // for the narrator's prompt; we mirror them on state so the
  // artifact writer can read what was actually surfaced to
  // the model (the boop-210-5 retro: the artifact's
  // coverage.json was always empty because the writer held a
  // hard-coded `[]`; the runner already had the data).
  coverageGaps?: string[];

  // BOOP-80: the canonical anchors of the Findings-table rows the
  // TL;DR severity gate appended. The rows are runner-owned, not
  // narrator claims, so the summary stage adds these anchors to the
  // placement check's key set — the appended row keeps the ledger's
  // path:line even when no inline comment matches it.
  severityClaimRows?: Array<{ path: string; line: number }>;

  // BOOP-80: the TL;DR gate found a severity mismatch its narrow
  // rewrite could not fix. The gap itself is already in coverageGaps
  // and the run log; this flag is the machine-readable mark.
  severityClaimDegraded?: boolean;

  // BOOP-83: pre-post summary lint report (hit count, repaired vs
  // unrepairable, samples, gaps). Recorded inside postReview before any
  // GitHub call and surfaced in the run artifact + coverageGaps.
  summaryLint?: import("./lib/summary_lint.ts").SummaryLintReport;

  // BOOP-297: the deterministic file-selection result. Populated by
  // the select sub-stage (the first sniff sub-stage). Read by the
  // summary stage to append the coverage footer, and by the progress
  // checklist's gather row. Absent when selection was skipped
  // (collector failure or an empty diff) — absence means "the whole
  // diff was in scope", the pre-ticket behaviour.
  selection?: import("./lib/selection.ts").SelectionResult;

  // BOOP-297 (PR review F3): why a degraded selection run did not
  // select. Set when the collector could not resolve a range or threw;
  // the summary stage renders it as the coverage note so a full-diff
  // run can never read as a full-coverage one. Empty when selection
  // ran, and when the diff was legitimately empty.
  selectionDegradedReason?: string;

  // BOOP-308: which selected paths a read tool touched this run.
  // Created by the select sub-stage when selection ran; read by the
  // narrate stage to emit the one-time coverage nudge.
  readCoverage?: import("./lib/reading_coverage.ts").ReadCoverage;

  // BOOP-300: the chunk coverage of a chunked review. Set by the
  // dispatch sub-stage when the change set was split; read by the
  // summary stage to append the chunk-coverage block, so a chunked
  // review never reads as a complete one.
  chunkCoverage?: import("./lib/chunking.ts").ChunkCoverage;

  // BOOP-305: the per-language rule catalog read from the ConfigMap
  // mount. Populated by the rules sub-stage; the bindings derived
  // from it land on ctx.ruleBindings. Absent when the rule layer is
  // off or the rules directory is unreadable.
  ruleCatalog?: import("./lib/rules/rules.ts").RuleCatalog;

  // BOOP-329: the depth tier this run was reviewed at, and why.
  // Set by the classify sub-stage; read by the dispatch stage
  // (the panel budget) and reported with the run stats.
  reviewDepth?: {
    depth: import("./lib/review_depth.ts").ReviewDepth;
    reason: string;
    // Whether the depth's panel budget applies. False when the
    // changed paths were unknown, so the risk floor could not be
    // evaluated: a floor that might have raised the tier must not
    // quietly narrow the panel.
    panelNarrowed?: boolean;
  };

  // BOOP-309: the model the run was routed to, and why. Set by the
  // fetch stage when the diff size selected a band; absent when
  // the run kept the model it was configured with. The shape
  // derives from the router's own type, so a rename there cannot
  // leave this copy behind.
  routingDecision?: import("./lib/model_routing.ts").RoutingRecord;

  // BOOP-306: the repository context the repo-context sub-stage read,
  // for the artifact log + tests. The prompt reads ctx.repoContextBlock.
  repoContext?: import("./lib/repo_context.ts").RepoContext;

  // BOOP-307: the CI artifact read for this run, for the artifact log.
  ciArtifact?: import("./lib/ci_artifact.ts").CiArtifact | null;
  // BOOP-307: why a configured artifact did not reach the prompt. The
  // narrate stage turns this into a coverage gap so a silent fallback
  // to code-review-only is visible to the author.
  ciArtifactUnavailableReason?: string;

  // #1363: stack seams computed by the scope sub-stage as a separate
  // output when the stack_seams flag is on and stackPlan is resolved.
  stackSeams?: import("./lib/stack_seams.ts").StackSeamsResult | null;

  // QUB-<ste-lint>: STE polisher state. Populated by the
  // ste-lint-mechanical sub-stage; the ste-lint-polisher
  // sub-stage iterates against it. iterations and finalDrift
  // are the audit trail the runner POSTs to the dashboard so
  // an operator can see what the polisher did (or did not do)
  // on a given run.
  steDriftReport?: import("./lib/ste-lint.ts").LintReport[];
  steDriftCount?: number;
  stePolisherIterations?: number;
  stePolisherFinalDrift?: number;

  // QUB-114: bot login
  botLogin?: string;

  // Cleanup result
  cleanup?: { resolved: number; minimized: number; errors: number } | null;

  // The comment ids THIS run posted, recorded so the cleanup stage
  // can exclude them from "prior artifact" retirement (the #668
  // regression: cleanup minimized the summary it had just posted).
  // fixCommentIds covers the auto-fix summary + skip comments, which
  // deliberately carry no boop marker.
  summaryCommentId?: number | null;
  fixCommentIds?: number[];
  // #1367: set when pre-post head-SHA verification detected a moved
  // ancestor base so summary, inlines, and cleanup withhold posting.
  stackVectorMoved?: Extract<import("./lib/stack_vector.ts").StackVectorCheckResult, { ok: false }> | null;

  // What the inlines stage actually landed (the postInlineComments
  // result). The status-comment checklist renders "N posted" from
  // this — the attempted count alone would overstate the row when
  // duplicates are skipped or posts fail. Absent on runs that
  // never reached the inlines stage.
  inlinePostCounts?: { posted: number; skipped: number; attempted: number; unanchored?: number };
  // BOOP-438: inline comments the narrator emitted but the snippet
  // matcher could not anchor. They are folded into the summary and
  // never posted, so the inlines checklist row needs this separate
  // count to tell the author that some findings moved to prose.
  unanchoredInlineCount?: number;
  // BOOP-356: those same folded comments as structured rows, each with
  // the resolved path-in-diff marker (see UnanchoredInline). Set by the
  // narrate sub-stage next to `unanchoredInlineCount`, so the local
  // artifact writer emits them from State rather than re-resolving
  // anchors. Production posting reads only the count; the rows are
  // artifact-facing.
  unanchoredInlines?: UnanchoredInline[];

  // QUB-92 resume: list of macro stage ids that have already
  // passed in a prior pod.
  passed?: string[];
  // Per-macro sub-stage passed list.
  sub?: Record<string, string[]>;

  // BOOP-370: the retry budget each stage has already spent, read
  // from the durable store on start. Keyed by the stage id for a
  // macro stage and "macro/stage" for a sub-stage. A pod death
  // between two attempts must not reset the budget, so the count
  // travels with the state instead of living in the pod.
  stageAttempts?: Record<string, number>;

  // BOOP-373: the durable store could not be read, so the runner
  // does not know what a stage has already spent and every stage
  // starts with a fresh budget. The flag is how an operator tells a
  // budget that held from a budget that reset.
  retryBudgetDegraded?: boolean;

  // BOOP-373: a budget write did not land. This pod still holds
  // the count; the budget only resets if the pod dies. The summary
  // carries it apart from the unreadable store's flag.
  retryBudgetWriteFailed?: boolean;
  // BOOP-368 / BOOP-369: the stages a PRIOR pod passed, as opposed
  // to the ones this pod passed. The distinction is what the
  // retrigger cascade turns on: a stage a prior pod passed left its
  // output in that pod's memory, so a fresh pod has to rebuild it,
  // while a stage this pod passed is still there.
  inheritedPassed?: string[];
  inheritedSub?: Record<string, string[]>;

  // BOOP-371: the verdict each stage's completion got. The gate's
  // answer is the default ("complete"); the decisions API can record
  // a different one when its switch is on.
  stageVerdicts?: Record<string, import("./lib/decisions/new.ts").StageVerdict>;

  // Marker set by the sniff macro-stage so the sub-executor
  // knows which per-macro skip list to apply.
  _subWorkflowOf?: string;

  // Soft-fail flag (a gate or abort path set it).
  parseFailed?: boolean;
  failureReason?: string;
  // BOOP-533: the definition the interpreter walks. Set once before
  // the first stage; absent only on a path that never loaded one (a
  // test that calls runStages directly). `haltReason` is the
  // machine-readable terminal reason, never prose.
  workflowDefinition?: import("./lib/definition.schema.ts").StageFields;
  workflowDigest?: string;
  haltReason?: import("./lib/workflow_definition.ts").WorkflowHaltReason;

  // Per-stage wall-time record. Populated by runStages'
  // onStart/onEnd hooks so the artifact carries a per-stage
  // timing.json. Pre-this field, the only timing the
  // artifact carried was the total durationMs; an operator
  // chasing "which stage hung?" had to correlate timestamps
  // across log lines by hand. The field is appended on every
  // run, including failed ones (a stage with startedAt but
  // no endedAt is the marker for a thrown/hung stage).
  stageTiming?: StageTimingRow[];

  // BOOP-455: the run's wall-clock budget, computed once in
  // runStages from ctx.jobDeadlineSecs (the receiver forwards the
  // Job's activeDeadlineSeconds). Absent when the deadline was not
  // forwarded (local runs, an older receiver) — stages then always
  // run. Optional stages (adversary-traps, the STE polisher loop)
  // read it via remainingBudgetMs and skip when the remaining time
  // falls into the end-of-run reserve, so a budget-pressured
  // re-review still reaches narrate + the summary POST before the
  // Job's deadline kills the pod.
  runBudget?: RunBudget;

  // Accumulated run log (one JSON-encoded line per call to
  // deps.log/deps.errlog). The local-run CLI wires a []
  // here so the artifact writer can serialize it as
  // run.jsonl. Production runs leave this unset — the
  // stdout log is the audit trail.
  runLog?: string[];

  // BOOP-8: parsed setup manifest. Populated by the fetch
  // stage after cloneRepo() completes and `<repoDir>/.boop/
  // setup.yaml` is read. The narrate sub-stage reads the
  // `test[]` list via `availableTestsMessage(state.setupManifest)`
  // to render the `<available-tests>` block the model picks
  // from. Missing file -> EMPTY_MANIFEST (empty arrays, no env).
  setupManifest?: import("./lib/setup.ts").SetupManifest;

  // BOOP-160: the auto-fix pass's structured report. Populated by
  // the fix stage (always, including on every skip path — the skip
  // reason is the audit trail). BOOP-161's commit step and the
  // artifact writer read it.
  autofixReport?: import("./lib/autofix.ts").AutofixReport;

  // #1003: the freeze recording. `freezeRecorded` makes the scope
  // sub-stage's manifest capture once-per-run; `freeze` is the status the
  // capture returned (present with missing/verified flags) for
  // observability and tests. Absent until the freeze boundary is passed.
  freezeRecorded?: boolean;
  freeze?: import("./lib/freeze.ts").FreezeStatus;
  /**
   * #1005: the stable attempt digests the freeze builders produced. Set
   * before artifact recording, so a recording failure (including a run
   * with no artifact runtime) cannot leave the attempt unbound.
   */
  freezeAttempt?: {
    input: string;
    configuration: string;
  };

  // #1005: the immutable review attempt this pod acquired. Absent when
  // the durable store is unconfigured or unreachable — that is a
  // degraded run, not a refusal. `attemptMismatch` is terminal: the pod
  // records the refusal and executes no further stage.
  reviewAttempt?: import("./lib/attempt.ts").ReviewAttempt;
  attemptMismatch?: boolean;

  // BOOP-534 (#1044): PR description, comments, and frozen linked GitHub
  // issue gathered before the freeze boundary, plus the two-dimension
  // review verdict (ticket-completion and code-correctness).
  prContext?: import("./lib/context_gathering.ts").GatheredPrContext;
  reviewVerdict?: import("./lib/review_verdict.ts").TwoDimensionVerdict;
};

export type StageTimingRow = {
  stage: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  ok: boolean | null;
  error?: string;
};

// BOOP-455: the run's wall-clock budget. `startedAt` is the epoch
// ms the run began; `budgetMs` is the total wall time the stages
// may spend before the end-of-run reserve must be protected. The
// helpers live in lib/budget.ts (computeRunBudget /
// remainingBudgetMs); the stage modules import from there.
export type RunBudget = {
  startedAt: number;
  budgetMs: number;
};

// --- Overrides ----------------------------------------------------------

/**
 * Overrides: the per-stage test seam (workflow.ts reads these
 * off the third run arg). All fields optional.
 */
export type Overrides = {
  makeOctokit?: (token: string) => OctokitLike;
  runNarrator?: RunNarratorFn;
  narrate?: (
    findings: Finding[],
    ctx: Ctx,
    deps: Deps,
  ) => Promise<Review>;
  gather?: (findings: Finding[]) => Finding[];
  metaReview?: MetaReviewFn;
  // Validator override for the meta-review challenge pass.
  // Tests inject a canned verdict list; production wires
  // defaultValidateFindings (lib/validate.ts).
  validateFindings?: ValidateFindingsFn;
  // BOOP-317: the independent adversary pass. Tests inject a canned
  // result; production wires defaultAdversaryPass (lib/adversary.ts).
  adversaryPass?: (
    findings: Finding[],
    ctx: Ctx,
    deps: Deps,
  ) => Promise<import("./lib/adversary.ts").AdversaryResult>;
  // BOOP-380: the adversary trap generation pass — the pass's additive
  // half. Tests inject a canned result; production wires runTrapsPass
  // (lib/adversary_traps.ts).
  adversaryTrapPass?: (
    existing: Finding[],
    ctx: Ctx,
    deps: Deps,
  ) => Promise<import("./lib/adversary_traps.ts").AdversaryTrapResult>;
  pickExperts?: (classification: Classification) => string[];
  runExperts?: (
    names: string[],
    ctx: Ctx,
    deps: Deps,
    shared?: ExpertShared,
  ) => Promise<ExpertResult | Finding[]>;
  generateWalkthrough?: (
    ctx: Ctx,
    deps: Deps,
  ) => Promise<{ walkthrough: string; telemetry: Telemetry | null }>;
  // BOOP-1371: the contract survey's test seam. Tests inject a stub
  // so they can drive the survey sub-stage without an LLM call. The
  // seam covers the whole survey — prompt, call, parse, and the
  // reference guard — because the behavior under test is what the
  // stage hands the caller: cards whose references resolve, or an
  // empty set.
  runContractSurvey?: (
    ctx: Ctx,
    deps: Deps,
    input: import("./lib/contract_survey.ts").SurveyInput,
  ) => Promise<import("./lib/contract_survey.ts").SurveyResult>;
  // BOOP-1372: the concern-bundle assignment's test seam. Tests
  // inject a stub so they can drive the assignment sub-stage without
  // a Decisions call. The seam covers the whole assignment — the
  // question, the request, and the reading of the answers — because
  // the behavior under test is what the stage hands the caller: a
  // bundle per contract, always-on bundle included.
  runBundleAssignment?: (
    ctx: Ctx,
    deps: Deps,
    cards: ContractCard[],
  ) => Promise<import("./lib/bundle_assignment.ts").AssignmentResult>;
  // BOOP-1374: the packet dispatch's test seam. Tests inject a stub
  // so they can drive the packet dispatch sub-stage without a model
  // call. The seam covers the whole dispatch — the prompt, the
  // pool, and the answer parse — because the behavior under test is
  // what the stage hands the caller: one answer per packet.
  runPackets?: (
    ctx: Ctx,
    deps: Deps,
    plan: Plan,
    cards: ContractCard[],
  ) => Promise<import("./lib/packet_reader.ts").PacketDispatchResult>;
  // BOOP-1375: the answer orchestrator's test seam. Tests inject a
  // stub so they can drive the orchestrator sub-stage without a model
  // call. The seam covers the whole orchestration — the prompt, the
  // call, the parse, and the decisions — because the behavior under
  // test is what the stage hands the caller: the deduped findings, the
  // inline and summary sets, the drops with their reasons, the bounded
  // follow-ups, and the uncovered contracts.
  runAnswerOrchestrator?: (
    ctx: Ctx,
    deps: Deps,
    plan: Plan,
    answers: PacketResult[],
  ) => Promise<OrchestratorResult>;
  cleanupPriorReview?: (
    token: string,
    ctx: Ctx,
    deps: Deps,
    opts?: {
      excludeCommentIds?: ReadonlyArray<number>;
      excludeReviewId?: string | null;
      excludeHeadSha?: string | null;
    },
  ) => Promise<CleanupResult>;
  postStage?: (
    stageName: string,
    ctx: Ctx,
    deps: Deps,
    opts?: PostStageOpts,
  ) => void;
  // STE polisher loop override. Tests inject a canned
  // runSteLint that returns a fixed Review + telemetry so
  // they can drive the workflow's ste-lint-polisher sub-stage
  // without touching the OpenRouter SDK. Production wires
  // the default (lib/ste-lint-runner.ts) through workflow.ts.
  runSteLint?: (
    review: Review,
    ctx: Ctx,
    deps: Deps,
  ) => Promise<{
    review: Review;
    iterations: number;
    finalDrift: number;
    telemetry: Array<{
      iteration: number;
      driftBefore: number;
      driftAfter: number;
      noImprovement: boolean;
      parseFailed: boolean;
    }>;
  }>;
  // BOOP-299: the reflection turn's test seam. Tests inject a stub
  // that returns a fixed result so they can drive the workflow's
  // reflection sub-stage without an LLM call or a real fs. The
  // seam covers the whole turn — prompt, tools, call, and the
  // read-back comparison — because that comparison is the behavior
  // under test ("a run that changes nothing skips the write"), and
  // stubbing it lower down would not exercise it.
  runReflection?: (
    input: import("./lib/reflection.ts").ReflectionInput,
    doc: import("./lib/learnings.ts").RepoLearningsDoc,
    ctx: Ctx,
    deps: Deps,
  ) => Promise<import("./lib/reflection.ts").ReflectionResult>;
  // BOOP-157: the fix stage's test seam. Tests inject a stub so they
  // can drive the macro stage without the real fixer. Production
  // wires the default — lib/autofix.ts from BOOP-160 (selection →
  // cache prep → agent loop → commit + push, all fail-soft).
  runAutoFix?: (ctx: Ctx, deps: Deps, state: State) => Promise<void>;
};

// --- Stage --------------------------------------------------------------

/**
 * StageFailureMode: what a failure of a stage does to the run.
 *
 * "closed" ends the run — the stage's output is required for the
 * review to be valid. "forward" absorbs the failure: the run
 * continues and the degradation is recorded.
 *
 * The set of "closed" stages is the ceiling on the ways a whole run
 * can fail, which is what keeps full workflow failures rare
 * (docs/workflow-contract.md, clause C8).
 */
export type StageFailureMode = "closed" | "forward";

/**
 * PostStageOpts is what a stage POST carries.
 *
 * The scope is empty for a macro stage and names the macro stage a
 * sub-stage lives in. The status is the stage's outcome, and the
 * attempts are the retry budget it spent.
 */
export type PostStageOpts = {
  ended?: boolean;
  meta?: Record<string, unknown>;
  scope?: string;
  // The outcome vocabulary. The spec names it `RunStageStatus`
  // (apps/api/openapi.yaml) and the receiver enforces it; the
  // runner does not depend on the generated client, so the union is
  // spelled here and a new outcome is a compile error in the runner
  // and a 400 from the receiver.
  status?: "unknown" | "running" | "passed" | "failed" | "retrying";
  attempts?: number;
};

/**
 * Stage<Id>: the macro + sub contract. Each stage is a data
 * record the executor walks; the gate function decides whether
 * the stage proceeds, the run function performs the work.
 *
 * `Id` is the string-literal type for the stage id; the
 * `as const satisfies readonly Stage[]` annotation on STAGES +
 * REVIEW_SUB_STAGES in workflow.ts pins the macro order and
 * the id literals at compile time.
 */
export type Stage<Id extends string = string> = {
  id: Id;
  // Pinned by QUB-93; null = silent on the status thread.
  statusStage: string | null;
  description: string;
  input: string;
  output: string;
  idempotent: boolean;
  retryable: boolean;
  // BOOP-367: the stage's failure mode. It is the contract's data:
  // the contract test compares it with the published contract, and
  // the executor's use of it lands with the cascade (BOOP-368,
  // BOOP-369) and the durable retry budget (BOOP-373).
  failureMode: StageFailureMode;
  gate: (state: State, ctx: Ctx, deps: Deps) => Promise<GateResult>;
  run: (ctx: Ctx, deps: Deps, overrides: Overrides, state: State) => Promise<void>;
};

export type GateResult =
  | { ok: true }
  | { ok: false; reason: string };

// --- Finding + Review ---------------------------------------------------

// BOOP-96: the five places a finding can die. These mirror the store's
// RejectStageFromReason map, which is the fallback for a runner predating
// the field — the two must stay in step, and a test asserts the strings
// match.
export type RetroRejectStage =
  | "kill_filter.no_anchor"
  | "kill_filter.too_short"
  | "validator.rejected"
  | "validator.not_in_diff"
  | "repag.re_gate"
  // BOOP-317: the independent adversary pass dropped a challenged finding.
  | "adversary.rejected";

// The canonical severity ladder, most severe first. Every consumer that
// compares or steps severities reads this tuple rather than restating
// it — a fifth severity added here reaches the validator, the adversary,
// and their tests instead of drifting quietly.
export const SEVERITY_ORDER = [
  "blocking",
  "follow-up",
  "optional",
  "info",
] as const;
export type Severity = (typeof SEVERITY_ORDER)[number];

/**
 * What each severity means, for a decision that has to choose one.
 *
 * Lives beside the ladder it describes and is checked against it
 * (`satisfies`), so a fifth severity added to `SEVERITY_ORDER`
 * breaks the build here instead of drifting into a second, quietly
 * incomplete copy. Both decision call sites that ask "which
 * severity is right?" — the `expert_severity` backstop
 * (lib/decisions/backstops.ts) and the `rule_escalate` decision
 * (lib/decisions/new.ts) — read this table.
 */
export const SEVERITY_CRITERIA: Record<string, string> = {
  blocking: "would survive an honest 'I disagree' and must be fixed before merge",
  "follow-up": "real, fix soon",
  optional: "nice to have",
  info: "context, no action required",
} satisfies Record<Severity, string>;

export type Finding = {
  id: string;
  expert: string;
  severity: Severity;
  title: string;
  body: string;
  path?: string;
  line?: number;
  // BOOP-320: the executed verification result. Present when the
  // expert supplied a script and the runner ran it. `confirmed` means
  // the script passed; `unverified` means the finding was not
  // confirmed — the script failed, the guard refused it, or it timed
  // out — and a finding in that state is not trusted as Blocking. A
  // finding with no verification block was never checked, which is a
  // different fact.
  verification?: Verification;
  // BOOP-321: the structured remediation block. The auto-fixer
  // reads this instead of re-deriving the fix from the finding prose.
  fixInstruction?: FixInstruction;
  // BOOP-301: the verbatim post-diff code the finding's inline anchored
  // to, copied from the narrator's `existing_code` snippet. This is the
  // line-independent half of the pr_findings key: a finding that moves
  // down a file still normalises to this text. Absent on legacy output
  // and on findings the narrator did not inline; those keep the
  // line-based v1 fingerprint.
  snippet?: string;
  // Set by the kill filter on rejected candidates.
  // Posted findings never carry a rejected_reason.
  rejected_reason?: string;
  // BOOP-96: the machine-readable reason the finding died, stamped
  // alongside `rejected_reason` at the point of death. `rejected_reason`
  // stays the human-readable detail a retrospective quotes verbatim;
  // this is the join key it aggregates on, because `posted=false` alone
  // conflates kill-filter, validator, and re-gate deaths.
  reject_stage?: RetroRejectStage;
  // BOOP-66: the challenge pass's one-sentence rationale for a
  // confirmed (or revised) finding, stamped by applyVerdicts when
  // the validator supplied a reason of its own. Absent when the
  // validator was unavailable (the fallback reason is not
  // recorded — it describes the validator, not the finding).
  validatorReason?: string;
  // BOOP-97: the validator's verdict on the same four-value vocabulary.
  // Absent when the validator never judged this finding. Distinct from
  // validatorReason: the reason is prose the validator wrote, the verdict
  // is the enum a retrospective filters on so it need not parse prose to
  // find the fail-forward cases.
  validatorVerdict?: RetroValidatorVerdict;
  // BOOP-317: the adversary pass's action, stamped only when it did
  // something. The vocabulary is the action, not a past-tense variant:
  // "drop" / "downgrade" match AdversaryAction and the receiver column.
  // A kept finding is untouched — "the second opinion agreed" needs no
  // annotation.
  adversaryVerdict?: "drop" | "downgrade";
  adversaryReason?: string;
  // BOOP-380: the finding was GENERATED by the adversary trap pass, not
  // challenged by it — the pass's additive half. The verdict vocabulary
  // above stays about findings the pipeline already had; this stamp
  // marks the pass's own output. In-run provenance: the recorded source
  // that reaches the ledger and the dashboard is the finding's lens
  // ("adversary-trap") and the source note in its body.
  adversaryGenerated?: boolean;
  // BOOP-471: the pre-existing gate's demote marker. The finding's
  // flagged code is present at the base commit: the finding stays a
  // kept finding, but its presentation is demoted — the summary stage
  // moves its row into the labeled "Pre-existing code" section and the
  // inlines stage does not post it. The stamp itself is the explicit
  // marker: it rides the kept finding into findings.json, so the
  // demotion is never a silent reclassification. `preExistingReason`
  // is the mechanical evidence the gate demoted on (the base match),
  // the same reason/artifact pairing the reject stamps use. The gate
  // states what it knows (the code is unchanged at base) and no causal
  // claim about the PR.
  preExisting?: boolean;
  preExistingReason?: string;
  // BOOP-437: the GitHub review-comment id the inline for this finding
  // landed as — freshly posted (the created REST id) or dedup-skipped
  // (the existing comment's id, captured from the dedup listing). The
  // findings batch ships it as `posted_comment_id`; the receiver joins
  // it against the GraphQL thread listing's `databaseId` and caches the
  // thread's node id on the pr_findings row, which is what lets a later
  // run's fixed verdict resolve the thread. Absent on findings that
  // were never inlined, failed to post, or had no resolved anchor.
  postedCommentId?: number;
  // BOOP-360 / ADR-RETRO-C-04: a verified non-issue survives the kill
  // filter's no-anchor rule. The path is the file it verifies (the
  // anchor); the finding never appears in Findings, only in the
  // Non-Issues section, and is counted separately in kill-filter.json.
  kind?: "non-issue";
  // BOOP-1376: the assignment the finding answers: the packet's
  // question and the contracts it carried. Absent on a finding no
  // packet produced (the expert panel's findings, the static analysis
  // pass, the adversary traps), so a decision never judges a finding
  // on a question it was never asked.
  assignment?: FindingAssignment;
  // #1366: stack ownership attribution for stacked PRs. Set when the
  // finding's line lies outside this PR's anchoring diff under a
  // verified StackScope:
  //   - kind === "ancestor": positively attributed via git blame to an
  //     earlier PR in the stack. Moves off this PR into the runner-owned
  //     "Findings in earlier stack PRs" summary section and posts no
  //     inline comment.
  //   - kind === "unknown": line is outside this PR's anchoring diff and
  //     blame could not positively attribute it to a specific ancestor
  //     member. Folds to a summary row rather than guessing an inline.
  // Absent on non-stacked PRs and on lines this PR's anchoring diff
  // changed.
  stackOrigin?: StackOrigin;
};

export type StackOrigin = {
  kind: "ancestor" | "unknown";
  prNumber?: number;
  headRef?: string;
  title?: string;
  commitSha?: string;
  reason?: string;
};

export type RetroValidatorVerdict =
  | "confirmed"
  | "rejected"
  | "revised"
  | "unavailable";

export type Review = {
  summary: string;
  inlineComments: InlineComment[];
  confidence: "high" | "medium" | "low";
  parseError?: string | null;
  telemetry?: Telemetry | null;
  // Coverage gaps the narrator wants the author to see
  // — files / areas the audit could not cover (file too
  // large, language unknown, missing fixtures). The narrator prepends these to the
  // summary's TL;DR so the author knows what was *not*
  // reviewed, not just what was.
  coverageGaps?: string[];
  // Raw LLM output the parser was handed. Surfaced when
  // parseError is non-null so the artifact and the
  // dashboard can show "the model emitted an empty
  // structured block" rather than a silent failure.
  // Optional — older runners don't populate it.
  _rawLlmOutput?: string;
  // Reasoning content the model emitted alongside its
  // final text. Populated only when the model has
  // reasoning enabled (deepseek-v4-flash-0731 with
  // reasoning_effort>0, o1/o3, claude with extended
  // thinking, etc.) and the SDK surfaces the
  // `getReasoningStream()` deltas. Each entry is one
  // reasoning chunk as it arrived on the stream. The
  // artifact writer materialises this to `reasoning.md`
  // on the local CLI; production posts the count to
  // the dashboard (the content itself stays in the
  // runner's memory and is not POSTed to keep the
  // artifact size bounded). Empty / absent when the
  // model did not produce reasoning.
  reasoning?: string[];
};

export type InlineComment = {
  path: string;
  // The resolved post-diff line. `0` is the BOOP-438 sentinel:
  // the comment carried an `existing_code` snippet that could
  // not be anchored to the diff or the file, so it must never
  // be posted at a guessed line — it is flagged as summary-only
  // instead (see `line_anchor.ts` and `postInlineComments`).
  // The legacy `<path>:<line>` form still resolves to its model
  // line (> 0), so older narrator output is unaffected.
  line: number;
  body: string;
  // BOOP-438: the verbatim post-diff code the comment anchors
  // to, when the narrator emitted the JSON inline shape. The
  // runner resolves `line` from this snippet rather than
  // trusting a model-emitted number. Absent on legacy output.
  existingCode?: string;
  // BOOP-438: the last line of the resolved snippet window.
  // Equal to `line` for a single-line anchor; `0` when the
  // comment is unanchorable.
  endLine?: number;
  // The finding label the narrator tagged this inline with: normally its
  // row label (`B1`, `F2`), but the canonical-shaped `B-1` is accepted
  // too — the reconciler normalizes either to the row's
  // `<letters><digits>` key before matching. It maps that label to a
  // table row without relying on positional order (boop-210-5 incident:
  // 4 inlines matched 4 rows by position but postReview stripped the
  // cells anyway because the reconciler's expert pin disagreed with the
  // inline's path:line). Optional for back-compat with older output.
  narratorId?: string;
};

// BOOP-356: one narrator inline comment the anchor resolver folded —
// it appears in the summary's "Findings without a resolved anchor"
// section and is never posted. `State.unanchoredInlines` carries these
// rows (with the resolved path-in-diff marker) so the local artifact
// writer can emit them as structured data — findings.json's
// `unanchored` array — instead of leaving the finding in summary prose
// only (the #25551 retro: the consumer had to artifact-dive to act on
// the one valuable finding).
export type UnanchoredInline = {
  path: string;
  // The finding id the summary bullet shows (the narrator's row
  // label). Absent on legacy id-less comments.
  narratorId?: string;
  // The finding's body — the text the summary prose carries.
  body: string;
  // The resolved path-in-diff marker (line_anchor.ts's membership
  // rule, rename-followed): the finding's path is in the PR's
  // changed-file set. Undefined when the fold happened without a
  // resolvable scope (no checkout, failed scope resolution) — the
  // marker is unknown there, not "out of diff".
  pathInDiff?: boolean;
};

// Classification carries the PR type plus the ranked expert
// list the classifier proposes (most important first). The
// dispatcher takes the top of this list up to the dispatch
// ceiling (the tenant's tier quota when bound, else the
// static ceiling). Ranked order feeds per-expert prompt
// emphasis ("you are priority #N"); it is never a token or
// wall-clock cap. Absent on legacy runs — every consumer must
// treat a missing ranked list as "use the PR-type default
// pool".
export type Classification = {
  type: string;
  confidence: string;
  ranked?: string[];
  // True when the classifier fell back (LLM failure, empty
  // reply, unknown type): the dispatch ran the light default
  // panel and the review's coverage is materially narrower
  // than a classified run. The narrate stage turns this into
  // a coverage gap + a confidence cap (high → medium).
  degraded?: boolean;
};

// --- Telemetry ----------------------------------------------------------

export type Telemetry = {
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  costPromptUsd: number;
  costCompletionUsd: number;
  costUpstreamUsd: number;
  isByok: boolean;
  serverToolCallsExecuted: number;
  serverToolCallsRequested: number;
  requestId?: string;
  durationMs?: number;
  stepCount: number;
  error?: string;
  errorStatusCode?: number;
  errorContentType?: string;
  errorBody?: string;
};

export type LensTelemetry = {
  lens: string;
  /**
   * BOOP-372: the stage the row belongs to. Empty means the run as
   * a whole. The row grain is (run, lens, stage) on the receiver,
   * so the spend can be read per stage and not only per run.
   */
  stage?: string;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  stepCount: number;
  /**
   * True when the row records a failed attempt's spend: the session
   * ran, spent, and threw before it returned an answer (callAgent
   * stamps what the session spent on the error it throws — a
   * provider error, or a run that ended without an answer). The cost
   * is real, so the cost tables include the row; a consumer that
   * means "this lens contributed to the review" must exclude it.
   */
  failed?: boolean;
  /**
   * True when the lens's answer came from the forced final summary
   * turn (lib/opencode/call.ts): the step/budget cap ended the
   * tool-less final turn empty, and one extra no-tools turn
   * salvaged an answer from the findings so far. The lens
   * contributed, but its coverage is partial by construction —
   * coverage derivation reads this instead of reporting the lens
   * as fully covered.
   */
  partial?: boolean;
};

// Prior-finding status vocabulary. The runner's
// classifyPriorFindings() assigns one of these per
// prior finding on a re-review.
export type PriorFindingStatus = "fixed" | "still-open" | "not-verifiable";

// PriorAdjudication is one row of the prior adjudications the expert
// panel reads (BOOP-68). It carries the prior finding's ORIGINAL
// verdict text (the headline + body the ledger row recorded), not the
// mechanical classification rationale — the expert wants to know what
// a prior review concluded, not how git classified the anchor.
//
// `verified-non-issue` is the status of a ledger row stamped
// `kind: "non-issue"` (BOOP-360's verified non-issues): a check that
// ran and passed. Those rows never enter the defect triage, the
// narrator's block, or the prior-findings classification POST — they
// exist for the expert block only.
export type PriorAdjudication = {
  id: string;
  title: string;
  body: string;
  path: string;
  line: number;
  status: PriorFindingStatus | "verified-non-issue";
};

export type PriorFindingSummary = {
  total: number;
  fixed: number;
  stillOpen: number;
  notVerifiable: number;
  block: string; // pre-rendered Markdown for the narrator
};

// --- Expert / shared ----------------------------------------------------

export type ExpertFn = (
  ctx: Ctx,
  deps: Deps,
  shared?: ExpertShared,
) => Promise<ExpertResult>;

/**
 * A null or undefined override keeps the existing fallback: use the
 * catalog expert when present; otherwise runExperts skips the name.
 */
export type ExpertOverrideValue = ExpertFn | null | undefined;

export type ExpertShared = {
  classification?: Classification;
  // Ranked expert list from the classify sub-stage (most
  // important first). Prompt emphasis only; see
  // Classification.ranked.
  ranked?: string[];
  walkthrough?: string;
  findings?: Finding[];
  // BOOP-300: the chunk of the change set this expert pass
  // reviews. Present only in a chunked review; absent means the
  // expert sees the whole diff, as it always has.
  chunkPaths?: string[];
  // The chunk's 0-based position and the plan's chunk count, so
  // the prompt can say which chunk this is.
  chunkIndex?: number;
  chunkCount?: number;
  // BOOP-455: the ceiling for THIS expert's SDK call, in ms. The
  // dispatch pool sets it to what the run's remaining wall-clock
  // budget covers, and the expert takes the smaller of it and its
  // own timeout. Unset means no budget bound (a run with no
  // deadline signal).
  callCeilingMs?: number;
};

// Validator verdict per finding. Produced by the meta-review
// challenge pass (lib/validate.ts). "revised" replaces the
// expert's severity with the validator's severity.
export type FindingVerdict = {
  id: string;
  verdict: "confirmed" | "rejected" | "revised";
  severity?: Finding["severity"];
  reason?: string;
};

/**
 * BOOP-320: the executed verification result.
 *
 * The receipt, not the script. The script is PR-derived content the
 * runner executed and then dropped; what survives is what the script
 * checked, whether it passed, and what it printed.
 */
export type Verification = {
  /** One line, in the expert's words: what the script checked. */
  description: string;
  /** The interpreter the expert asked for. The runner accepts only
   *  "sh" and "python3"; anything else leaves the finding unverified. */
  interpreter: string;
  /**
   * "confirmed" — the script ran and passed.
   * "unverified" — the finding was not confirmed. Five outcomes carry
   *   that one status, and `reason` is the discriminator: the script
   *   ran and exited non-zero, the guard refused it, it timed out, it
   *   was killed for printing more than the output cap, or it could
   *   not be written or run at all. A finding in this state is not
   *   trusted as Blocking.
   *
   * A finding with no verification block at all was never checked, and
   * that is a different fact: it is not demoted.
   */
  status: "confirmed" | "unverified";
  /** The script's exit code, when it ran. */
  exitCode?: number;
  /** Why the finding was not confirmed, when it was not. */
  reason?: string;
  /** A capped excerpt of what the script printed. Never reaches a
   *  prompt: it lives in the findings artifact. */
  output?: string;
  /** The script the expert supplied. Present only between the parse
   *  and the execution; the receipt carries no script. */
  script?: string;
};

/**
 * BOOP-320: the receipt as the artifacts carry it.
 *
 * The runtime's `Verification` also carries the script, between the
 * parse and the execution. The artifacts never see it: the receipt
 * is what the finding keeps. The artifact's type is derived from the
 * runtime's so the two cannot drift.
 */
export type VerificationReceipt = Omit<Verification, "script">;

/**
 * BOOP-321: the structured remediation block.
 *
 * A machine-readable instruction, not prose. The auto-fixer reads it
 * instead of re-deriving the fix from the finding's body.
 */
export type FixInstruction = {
  /** One line: what to change. */
  summary: string;
  /** The class of fix. A closed vocabulary, so a consumer can branch
   *  on it; an unrecognised value is normalized to "other". */
  kind: FixKind;
  /** The steps, in order. */
  steps: string[];
  /** Optional hints: file paths, symbol names, test names. */
  hints: string[];
};

/** The classes of fix a fix instruction can name. */
export type FixKind =
  | "replace"
  | "guard"
  | "extract"
  | "rename"
  | "remove"
  | "add"
  | "other";

export type ValidateFindingsFn = (
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
) => Promise<FindingVerdict[]>;

export type ApplyVerdictsResult = {
  kept: Finding[];
  rejected: Finding[];
  revised: number;
};

export type ExpertResult = {
  findings: Finding[];
  telemetry?: Telemetry | LensTelemetry | null;
};

export type MetaReviewFn = (
  findings: Finding[],
  classification: Classification,
  ctx: Ctx,
  deps: Deps,
) => Promise<{ reDispatch: string[] }>;

export type CleanupResult = { resolved: number; minimized: number; errors: number };

// --- OpenRouter SDK call shape ------------------------------------------

// BOOP-65: the per-stage stream sink descriptor. `path` is the
// `<stage>.jsonl` file callOpenRouter appends to; `runId` + `stage`
// are metadata carried onto the sink's meta.json and the artifact
// manifest's streams block. Built once per dispatch stage by
// `withStreamSink` (lib/streams.ts) from `deps.streamsDir` +
// `deps.runId`.
export type StreamSink = {
  path: string;
  runId: string;
  stage: string;
};

export type CallDeps = {
  runEvents?: import("./lib/run_events.ts").EventContext;
  model: string;
  // Provider credentials and routing knobs. The provider is selected
  // by BOOP_LLM_PROVIDER (default openrouter); OPENROUTER_API_KEY is
  // required for that provider only.
  env: Record<string, string | undefined>;
  // BOOP-19: the per-Job artifact runtime. When present, the
  // SDK wrapper records every call's prompt + response + usage
  // (and the sender passes stage metadata alongside). Built
  // once in index.ts and threaded via the `...deps` spread the
  // call sites already use; absent on talk-to-disk_disabled
  // runs (no dashboard credentials) and on tests.
  artifacts?: import("./lib/artifacts.ts").ArtifactsRuntime;
  // #1004: serve this call from a recording. callModel consults it
  // before resolving the provider host, so a replay never reaches the
  // network; a miss throws ReplayMissError.
  replay?: import("./lib/replay.ts").ReplayRuntime;
  // BOOP-386: injectable sleep for the runner-owned transient-402
  // retry loop inside callOpenRouter. Production uses the default
  // (real setTimeout); tests inject an immediate resolve (or a
  // recorder) to keep the loop fast and observable.
  sleep?: (ms: number) => Promise<void>;
  tools?: unknown[];
  system?: string;
  stepCap?: number;
  timeoutMs?: number;
  // Per-call sampling temperature (0-2). When unset, the SDK's
  // default applies. Sourced from agents.yaml per-agent overrides
  // or from explicit deps overrides.
  temperature?: number;
  // Per-call output-token cap, applied as the request's semantic
  // maxTokens. `null` disables the cap; a number caps it. Default
  // lives in DEFAULT_MAX_OUTPUT_TOKENS (100k).
  maxOutputTokens?: number | null;
  // Reasoning effort for models that expose it. Cheap one-shot calls
  // (classifier, findings validator, STE polisher) set "low" so a
  // reasoning model does not burn the call's whole timeout emitting
  // thinking tokens for a job that needs almost none. Omit for the
  // walkthrough / experts / narrator.
  reasoning?: {
    effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "none";
    max_tokens?: number;
    exclude?: boolean;
    enabled?: boolean;
  };
  // BOOP-62: model fallback array. The adapter tries the primary, then
  // each entry in order on a non-abort, non-credit failure. A single
  // provider request has no server-side fallback through OpenCode.
  models?: string[];
  // BOOP-62: OpenRouter provider-routing preferences. callModel
  // forwards these as the request's `provider` object on an OpenRouter
  // run; other providers log them as inapplicable.
  providerRouting?: ProviderPreferences;
  // BOOP-57/BOOP-386: per-call retry window (ms) for transient 402s.
  // The default is DEFAULT_OPENROUTER_RETRY_WINDOW_MS; 0 disables the
  // retry loop. The field keeps its name so call sites do not churn.
  openrouterRetryWindowMs?: number;
  // Retired with the OpenRouter request shape. OpenCode caches through
  // the provider; there is no per-request cache key.
  promptCacheKey?: string;
  // Retired with the OpenRouter request shape. The value is still
  // shared with the Decisions API, but no session_id goes on the wire.
  sessionId?: string;
  // BOOP-65: per-stage stream sink. When present, callModel records the
  // session's events as one JSON line each, then writes
  // `<stage>.summary.md` + `meta.json` on close. A failed or timed-out
  // call leaves the partial stream on disk.
  streamSink?: StreamSink;
  // BOOP-19: the stage name the artifact capture annotates every
  // prompt/response bundle with (walkthrough, classify, the expert
  // name, narrate, the STE polisher iterations). Unset callers get
  // the neutral "llm" fallback so every LLM call is still captured.
  stage?: string;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
};

// BOOP-56: aggregate usage across every model call in the agent loop,
// summed from the session's assistant messages (lib/opencode/call.ts).
export type AggregateUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cost?: number;
  modelCalls?: number;
  [key: string]: unknown;
};

// BOOP-62: provider-routing preferences. The agent SDK
// forwards `provider` on `ResponsesRequest` to OpenRouter
// unchanged; we only re-declare the fields operators will pin
// from env. See
// `node_modules/@openrouter/sdk/esm/models/providerpreferences.d.ts`
// for the full surface.
export type ProviderPreferences = {
  order?: string[];
  only?: string[];
  ignore?: string[];
  quantizations?: Array<"int4" | "int8" | "fp4" | "fp6" | "fp8" | "fp16" | "bf16" | string>;
  sort?: "price" | "throughput" | "latency" | string;
  allowFallbacks?: boolean;
  requireParameters?: boolean;
  dataCollection?: "allow" | "deny";
  preferredMinThroughput?: number;
  preferredMaxLatency?: number;
  maxPrice?: { prompt?: number; completion?: number };
  [key: string]: unknown;
};

export type ModelResult = {
  getText: () => Promise<string>;
  getResponse: () => Promise<ChatResult>;
  getToolCalls?: () => Promise<unknown[]>;
  getUsage?: () => Promise<AggregateUsage>;
  // BOOP-58: reasoning stream. Verified present in the
  // installed `@openrouter/agent` 0.9.0 type at
  // `esm/lib/model-result.d.ts:1160`. The local type catches
  // up so call sites don't need `as unknown as` casts.
  getReasoningStream?: () => AsyncIterableIterator<string>;
  // BOOP-65: full SDK event stream (response.created,
  // response.output_item.added, response.output_text.delta,
  // tool.call_output, turn.start/end, response.completed, …).
  // Verified present in the installed `@openrouter/agent`
  // 0.11.0 type at `esm/lib/model-result.d.ts:1120`. The SDK
  // documents that multiple consumers may iterate it
  // concurrently, so the sink drain runs alongside
  // getText/getResponse without extending wall time. Kept
  // `unknown`-shaped here: the events are persisted raw
  // (no schema invention) and the digest reads them
  // defensively.
  getFullResponsesStream?: () => AsyncIterableIterator<unknown>;
};

export type ChatResult = {
  id?: string;
  model?: string;
  text?: string;
  output?: unknown[];
  choices?: unknown[];
  usage?: UsageLike;
};

export type UsageLike = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  inputTokensDetails?: { cachedTokens?: number; cacheWriteTokens?: number };
  promptTokensDetails?: { cachedTokens?: number; cache_write_tokens?: number };
  outputTokensDetails?: { reasoningTokens?: number };
  completionTokensDetails?: { reasoningTokens?: number };
  costDetails?: Record<string, number>;
  cost_details?: Record<string, number>;
  isByok?: boolean;
  is_byok?: boolean;
  serverToolUseDetails?: Record<string, unknown>;
  server_tool_use_details?: Record<string, unknown>;
  cached_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  cost_prompt_usd?: number;
  cost_completion_usd?: number;
  cost_upstream_usd?: number;
  request_id?: string;
  [key: string]: unknown;
};

export type CallResult = {
  text: string;
  usage: UsageLike;
  model: string;
  requestId?: string;
  durationMs: number;
  stepCount: number;
  // Pre-call prompt-token estimate (o200k_base BPE). The
  // post-call `usage.inputTokens` is the model's
  // authoritative count; this estimate lets the runner log
  // a token count inline with the "sending completion"
  // line so an operator triaging a huge prompt sees the
  // size before the network round-trip completes. Set on
  // every call (a one-line BPE count; the encoder is
  // memoized across calls). For non-OpenAI models this is
  // approximate — typically within 5-15% of the model's
  // own tokenizer.
  promptTokens?: number;
  // Reasoning content emitted by the model on this call. The
  // OpenRouter Responses API surfaces reasoning as a separate
  // output item type ("reasoning"); deepseek-v4-flash-0731 and
  // other thinking-enabled models populate this when reasoning
  // effort is non-zero. Each entry is one reasoning chunk as it
  // arrived on the stream (one chunk per reasoning item — the
  // SDK emits them as separate deltas). Empty array when the
  // model did not produce reasoning. Populated only when the
  // SDK exposes reasoning content (today: all responses API
  // models that opt in to reasoning_effort). For local runs,
  // the BOOP_DEBUG=1 flag logs each chunk to the run log; the
  // local-review CLI writes the array to the artifact under
  // `reasoning.md` so an operator can audit why the model
  // chose the path it did.
  reasoning?: string[];
  // True when this answer came from the extra forced no-tools
  // summary turn lib/opencode/call.ts issues after the step-cap or
  // budget final turn ended empty. The text is a partial answer —
  // the findings reached before the cap, not a completed pass —
  // so consumers that report coverage must not read it as a clean
  // completion. Absent on every normal return.
  forcedFinalTurn?: boolean;
};

// --- OpenRouter orchestrator result -------------------------------------

export type RunNarratorFn = (
  providerApiKey: string,
  ctx: Ctx,
  deps: Deps,
) => Promise<Review>;

// --- Octokit / GitHub shapes --------------------------------------------

export type OctokitLike = {
  rest: {
    issues: {
      getComment: (args: unknown) => Promise<{ data: { body: string; id: number } }>;
      // BOOP-437 F1: the `data?` here is the boundary the null-safe id
      // extractions guard (postReview's summary id, ensureStatusComment's
      // slot). Real Octokit carries `data` on a 2xx, but the seam is
      // vendor-shaped: the declared surface must make the guarded shape
      // possible, not a fiction the next caller can dereference.
      createComment: (args: unknown) => Promise<{ data?: { id?: number } }>;
      updateComment: (args: unknown) => Promise<{ data?: { id?: number } }>;
      listComments: (args: unknown) => Promise<{ data: Array<{ id: number; body: string; user?: { login?: string }; node_id?: string }> }>;
      // BOOP-534 (#1044): linked GitHub issue lookup during context gathering.
      // Optional so existing fake Octokits that only stub comment endpoints keep working.
      get?: (args: unknown) => Promise<{
        data?: {
          number?: number;
          title?: string;
          body?: string | null;
          state?: string;
          html_url?: string;
          labels?: Array<string | { name?: string }>;
        };
      }>;
    };
    pulls: {
      // BOOP-437: postInlineComment reads the created comment's REST id
      // off this payload to join the finding's posted_comment_id against
      // the receiver's thread listing. Real Octokit returns the full
      // comment object; `id?` models the idless payload that answers
      // null rather than a cast at the call site, and `data?` models the
      // absent payload the same extraction must tolerate (BOOP-437 F1:
      // the optional chains guard a shape the boundary type declares).
      createReviewComment: (args: unknown) => Promise<{ data?: { id?: number } }>;
      listReviewComments: (args: unknown) => Promise<{ data: Array<{ id: number; body: string }> }>;
      // BOOP-161: the fix ship resolves the PR's head branch once
      // before pushing (the clone may be a detached checkout at
      // PR_HEAD_SHA). Optional-capable at runtime: the ship treats a
      // missing method as an unresolved branch and fails soft.
      // BOOP-161: the fix ship resolves the PR's head branch once
      // before pushing (the clone may be a detached checkout at
      // PR_HEAD_SHA). Optional-capable at runtime: the ship treats a
      // missing method as an unresolved branch and fails soft.
      // BOOP-303: `sha` is the terminal status signal for a push that
      // landed mid-run.
      get: (args: unknown) => Promise<{ data: { head?: { ref?: string; sha?: string } } }>;
      // BOOP-358: the PR's changed-file list, used to cross-check the
      // clone's scope. Optional-capable at runtime: the scope treats
      // a missing method as "no cross-check" and stands on the clone.
      listFiles: (args: unknown) => Promise<{ data: Array<{ filename?: string }> }>;
    };
    reactions: {
      createForIssueComment: (args: unknown) => Promise<{ data: unknown }>;
    };
  };
};

export type OctokitCtorLike = new (args: { auth: string }) => OctokitLike;

export type FetchLike = (
  url: string,
  opts?: Record<string, unknown>,
) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
}>;

// LogFn is the structured-log signature Deps.log and
// Deps.errlog share. Defined once as a named type so
// lib modules can spell the parameter type without
// re-deriving it (`stage`, `msg`, `extra`).
export type LogFn = (
  stage: string,
  msg: string,
  extra?: Record<string, unknown>,
) => void;

export type FileHandleLike = {
  stat: () => Promise<{ size: number; mtimeMs?: number }>;
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
};

export type FsLike = {
  readFile: (path: string, encoding?: string) => Promise<string | Buffer>;
  writeFile: (path: string, body: string, opts?: { mode?: number }) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  rm: (path: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
  // BOOP-8: setup cache keying reads mtimeMs + size off each
  // `cache_key_files` entry. The shape mirrors the node:fs
  // Stats object the production wiring returns from
  // `fs.promises.stat`. Tests inject a fake.
  stat?: (path: string) => Promise<{ mtimeMs: number; size: number }>;
  // BOOP-307: resolve a real path before reading a configured
  // artifact. Production wires node:fs/promises.realpath; tests that
  // omit it keep the lexical containment check only.
  realpath?: (path: string) => Promise<string>;
  // BOOP-305: list a directory. The rule layer reads the rules
  // directory from the ConfigMap mount, and the directory IS the
  // catalog — there is no index file to keep in step with it.
  // Optional so a test double that does not care about the rule
  // layer keeps working; a caller without it gets an empty catalog,
  // which leaves the layer inert.
  readdir?: (path: string) => Promise<string[]>;
  // #1353: open a file handle for ranged reads so `read_file` serves
  // one page without reading the whole file into memory. Production
  // wires `node:fs/promises.open`; test doubles that omit it fall
  // back to `readFile`.
  open?: (path: string, flags?: string | number) => Promise<FileHandleLike>;
};

export type ExecFileLike = (
  cmd: string,
  args: string[],
  opts?: Record<string, unknown>,
) => Promise<{ stdout: string; stderr?: string; exitCode?: number }>;

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts?: Record<string, unknown>,
) => unknown;

// --- Cleanup registry ---------------------------------------------------

export type CleanupRegistry = {
  register: (fn: () => Promise<void> | void) => void;
  runAll: () => Promise<void>;
};

// --- Generic error stamp (sdk.ts sets these on the thrown Error) -------

export type SdkErrorShape = {
  statusCode?: number;
  errorContentType?: string;
  errorBody?: string;
  durationMs?: number;
  raw?: string;
  stackDetail?: string;
};
