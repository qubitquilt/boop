// The contract survey (BOOP-1371).
//
// A packet is scoped to a contract, so something has to name the
// contracts a change touches. This module is that something: one
// tool-enabled model call that reads the diff and returns contract
// cards.
//
// A card names:
//   - the contract, in the repository's own words,
//   - the contract kind, from the catalog's closed vocabulary,
//   - the files the contract lives in,
//   - the callers of the contract,
//   - the workflow the contract belongs to,
//   - one line on what changed in it,
//   - the changed line ranges it owns.
//
// The ranges are the runner's, not the model's. `changedLineRanges`
// reads them from git over the scope the run established; a model
// that named its own line numbers would put a hallucination in every
// packet's scope, and the survey is the one place a wrong line
// number travels furthest.
//
// The guard is the walkthrough's (`walkthrough_verify.ts`): every
// file and symbol a card names must resolve in the clone. A card
// that names a missing path loses only that path and survives on
// its remaining files; a card with no surviving file, or naming a
// symbol missing from a file that exists outside the changed set,
// is rejected. The stage is fail-open: a rejected card is dropped,
// a card set that ends up empty is an empty result, and the caller
// falls back. The survey never fails a run.
//
// The stage is NOT on the review's path yet (#1377 does the cutover).
// Nothing here writes to the review: the cards ride on the run's
// state and nowhere else.

import { buildTelemetry, stripOpenRouterPrefix } from "./openrouter.ts";
import { pickModel, pickTemperature } from "./agents_config.ts";
import { RANGE_UNAVAILABLE, establishedScopeRange } from "./diff_scope.ts";
import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { safeJsonParse, stripJsonFence } from "./json_shape.ts";
import { looksLikeDiffRefusal } from "./walkthrough.ts";
import { verifyContractCards, buildChangedPathIndex } from "./walkthrough_verify.ts";
import {
  CONTRACT_KINDS,
  type ContractKind,
} from "./experts/bundle_index.gen.ts";
import type { ChangedLineRange, DeletedLineRange } from "./git.ts";
import type {
  ChangedPathIndex,
} from "./walkthrough_verify.ts";
import type {
  ContractCard,
  ContractRange,
  Ctx,
  Deps,
  Telemetry,
} from "../types.ts";

// The survey is one call that may read several files and run diffs,
// so it gets the walkthrough's tool-enabled ceiling. The no-tools
// branch is a single shot, so it keeps the short one.
const SURVEY_TIMEOUT_MS_WITH_TOOLS = 10 * 60 * 1000;
const SURVEY_TIMEOUT_MS_NO_TOOLS = 60_000;

// The changed-file list is orientation for the model, not the review
// scope. A PR that changes thousands of files is not a PR the survey
// can describe anyway.
const SURVEY_MAX_FILE_NAMES = 200;

/**
 * SurveyInput is what the survey reads besides the diff: the changed
 * files of the review scope, and the changed line ranges per file.
 */
export type SurveyInput = {
  /** The changed files of the review scope. */
  changedFiles: readonly string[];
  /** The changed line ranges per path, read from git. */
  ranges: Map<string, ChangedLineRange[]>;
  /** Pure deletions and deleted files per path, read from git (BOOP-1396). */
  deletions?: Map<string, DeletedLineRange[]>;
};

/** One card the survey could not use, and why. */
export type RejectedSurveyCard = {
  contract: string;
  reason: string;
};

/** A tagged rejection, the same shape the guard returns. */
type CardReadRejection = { contract: string; reason: string };

export type SurveyResult = {
  /** The cards that survived the guard. */
  cards: ContractCard[];
  /** The telemetry of the one call the survey made. */
  telemetry: Telemetry | null;
  /** The cards that did not survive, with the reason. */
  rejected: RejectedSurveyCard[];
};

/**
 * RawSurveyCard is the card as the model wrote it, before the
 * runner resolves its files against the change set.
 */
export type RawSurveyCard = {
  contract: string;
  kind: ContractKind;
  files: string[];
  callers: string[];
  workflow: string;
  change: string;
};

// buildSurveyPrompt asks the model for the contract cards.
//
// Modelled on the walkthrough's prompt: the same grounding blocks, the
// same tools-on / tools-off branches, the same range slot. The
// difference is the output — a JSON object of cards, not prose.
export function buildSurveyPrompt(
  ctx: Ctx,
  deps: Deps,
  changedFiles: readonly string[],
): string {
  const { paths } = ctx;
  // Only the scope this run established. A prompt must not hand the
  // model a range the run refused to trust.
  const range = establishedScopeRange(ctx) ?? RANGE_UNAVAILABLE;
  const toolsOn = toolsAvailable(ctx, deps);
  const narrativeBlock = ctx.prNarrativeBlock
    ? [
        "# Established PR narrative (grounding — refine, do not contradict)",
        "",
        ctx.prNarrativeBlock,
        "",
      ]
    : [];
  const files = changedFiles.slice(0, SURVEY_MAX_FILE_NAMES);
  const kinds = CONTRACT_KINDS.join(", ");
  // The example card names its kind from the same list the instruction
  // above quotes. A kind that leaves the catalog can never linger in
  // the example, so a model that copies it cannot produce a card the
  // vocabulary rejects.
  const exampleKind = CONTRACT_KINDS[0];
  return [
    ...narrativeBlock,
    ...(ctx.repoContextBlock ? [ctx.repoContextBlock, ""] : []),
    "# Task",
    "",
    "Read the diff at the range below and name the contracts the change",
    "touches.",
    "",
    "A contract is a promise the code keeps to something outside itself:",
    "the surface a consumer calls, the behavior the code decides, the",
    "data it stores or exchanges, the documentation it writes, or the",
    "way it runs. Name the contracts, not the files: one file can carry",
    "several contracts, and one contract can span several files.",
    "",
    ...(toolsOn
      ? [
          "# Tools",
          "",
          "You have a small agent tool set available: `run_command`",
          "(run a shell command in the PR's working directory with a",
          "timeout + output cap), `read_file` (read a file inside the",
          "repo), and `git_diff <range>` (run `git diff <range>` for",
          "the whole range or a path). The tool guard rejects network",
          "primitives (curl, wget, nc, ...) and references to the",
          "runner secret mounts, so do not ask for those. Use",
          "`git_diff <range>` (no path) first to see the whole diff,",
          "then `read_file` for the file you need to place a contract's",
          "callers. Do not emit raw tool-call JSON in your final",
          "response; your final text must be the JSON object below.",
        ]
      : [
          "# Note",
          "",
          "This completion has no tools available — you cannot run",
          "commands or read files. Work from the changed-file list",
          "below, name only the contracts that list makes obvious, and",
          "reply with an empty `contracts` array when it makes none.",
          "Do not emit `<tool_use>`, `<tool_call>`, `<toolcall>`,",
          "`[TOOL_CALL]`, or `{\"name\":...,\"arguments\":...}` JSON;",
          "the runner rejects those shapes as a hard parse failure.",
        ]),
    "",
    "# What one card carries",
    "",
    "- `contract`: the name of the contract, in the repository's own",
    "  words (the exported function, the route, the table, the",
    "  document). One line.",
    "- `kind`: exactly one of " + kinds + ".",
    "- `files`: the repository-relative paths of the changed files this",
    "  contract lives in. Paths exactly as the diff shows them. Include",
    "  every changed file that belongs to or supports this contract",
    "  (implementation, helpers, types, tests, or docs) so changed files",
    "  are owned by the right contract rather than left unowned.",
    "- `callers`: the code that depends on the contract. Each entry is",
    "  `path::symbol` — the file the call site lives in, then the",
    "  symbol that makes it. An empty list when nothing calls it.",
    "- `workflow`: the user-visible workflow the contract belongs to",
    "  (the flow it is part of, in a few words).",
    "- `change`: one line on what changed in this contract.",
    "",
    "# What to skip",
    "",
    "- Review-style observations. The survey describes what the change",
    "  touches; the review is a later stage.",
    "- Line numbers. The runner reads the changed ranges from git.",
    "- Contracts the change does not touch. A card about code that did",
    "  not change sends a packet after the wrong thing.",
    "",
    "# Output",
    "",
    "Reply with one JSON object and nothing else:",
    "",
    "```json",
    "{",
    '  "contracts": [',
    "    {",
    '      "contract": "the name of the contract",',
    '      "kind": "' + exampleKind + '",',
    '      "files": ["path/to/file.ts"],',
    '      "callers": ["path/to/caller.ts::theSymbol"],',
    '      "workflow": "the workflow it belongs to",',
    '      "change": "one line on what changed"',
    "    }",
    "  ]",
    "}",
    "```",
    "",
    "Name only what the diff shows. A card that names a file or a",
    "symbol which is not there is discarded before the review sees it,",
    "so an honest empty list beats a guess.",
    "",
    "# Changed files",
    "",
    ...(files.length > 0
      ? files.map((f) => `- ${f}`)
      : ["- (the range changed no files)"]),
    "",
    "# Diff range",
    "",
    "```",
    // This slot otherwise holds a real coordinate, and the tools
    // block tells the model to pass it to `git_diff`. The sentinel
    // says not to run one.
    `range: ${range}`,
    `working_directory: ${paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    "Read the diff. Produce the cards.",
  ].join("\n");
}

// Exported for unit tests.
/**
 * surveyBodies returns the JSON bodies a reply carries, in order.
 *
 * The answer is one JSON object. A model that wrapped it in a fence
 * is the common case. A model that ALSO echoed the example from the
 * prompt produced two blocks, and the echo must not shadow the
 * answer: so every block is offered to the parser and the cards are
 * merged. The echo's own card names a file that is not there, so the
 * guard rejects it — an echo can never become a card.
 */
export function surveyBodies(text: string): string[] {
  const out: string[] = [];
  // The fence's info string (`json`, `JSON\n`, spaces) is stripped from
  // the captured body below instead of being matched before it: a prefix
  // that competes with the lazy body for the same characters backtracks
  // quadratically on a long fence with no close.
  const fence = /```([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    const body = (match[1] ?? "").replace(/^[a-z]*\s*/i, "").trim();
    if (body) out.push(body);
  }
  if (out.length === 0) {
    // No fence: the answer is the text, with the prose around it
    // stripped by the shared helper.
    const stripped = stripJsonFence(text).trim();
    if (stripped) out.push(stripped);
  }
  return out;
}

/**
 * parseSurveyCards reads the model's reply.
 *
 * The reply is JSON: one object with a `contracts` array. A bare
 * array of cards is accepted too — it is the same cards without the
 * wrapper, and losing the whole survey over the wrapper would be a
 * waste of a call that read the diff.
 *
 * A card that does not carry the fields the contract asks for is
 * rejected, with the reason. The card set that survives is not a
 * subset the runner chose: it is the set of cards the model wrote
 * that answer the contract.
 */
export function parseSurveyCards(text: string): {
  cards: RawSurveyCard[];
  rejected: RejectedSurveyCard[];
} {
  const cards: RawSurveyCard[] = [];
  const rejected: RejectedSurveyCard[] = [];
  const seen = new Set<string>();
  for (const body of surveyBodies(text)) {
    const parsed = safeJsonParse<unknown>(body, null);
    if (parsed === null || parsed === undefined) continue;
    const contracts = isRecord(parsed) ? parsed["contracts"] : null;
    const entries = Array.isArray(parsed)
      ? parsed
      : Array.isArray(contracts)
        ? (contracts as unknown[])
        : [];
    for (const entry of entries) {
      const card = readCard(entry);
      if ("reason" in card) {
        rejected.push({ contract: card.contract, reason: card.reason });
        continue;
      }
      // The same card twice (a model that repeated its answer) is one
      // card.
      const key = `${card.contract}\u0000${card.kind}\u0000${card.files.join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cards.push(card);
    }
  }
  return { cards, rejected };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCard(
  entry: unknown,
): RawSurveyCard | CardReadRejection {
  if (!isRecord(entry)) {
    return { contract: "", reason: "is not an object" };
  }
  const contract = readText(entry["contract"]);
  if (!contract) return { contract: "", reason: "names no contract" };
  const kind = readText(entry["kind"]);
  if (!kind) return { contract, reason: "names no kind" };
  if (!isContractKind(kind)) {
    return {
      contract,
      reason: `names the kind ${kind}, which is outside the vocabulary (${CONTRACT_KINDS.join(", ")})`,
    };
  }
  const files = readTextList(entry["files"]);
  if (!files) return { contract, reason: "names files that are not a list" };
  if (files.length === 0) {
    return { contract, reason: "names no file" };
  }
  const callers = readTextList(entry["callers"]);
  if (!callers) return { contract, reason: "names callers that are not a list" };
  const workflow = readText(entry["workflow"]);
  if (!workflow) return { contract, reason: "names no workflow" };
  const change = readText(entry["change"]);
  if (!change) return { contract, reason: "says nothing about what changed" };
  return {
    contract,
    kind,
    files,
    callers,
    workflow,
    change,
  };
}

/**
 * isContractKind answers whether a kind is in the catalog's closed
 * vocabulary. The vocabulary is the generated index's const tuple, so
 * the answer narrows the string to the union the card type carries.
 */
function isContractKind(value: string): value is ContractKind {
  return (CONTRACT_KINDS as readonly string[]).includes(value);
}

function readText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

/**
 * readTextList reads a list of names.
 *
 * An absent list is an empty list; a list that is not a list is a
 * shape the model did not follow, and the card is rejected. One bad
 * entry (a number, an object) rejects the list rather than silently
 * dropping the entry: a card that lost half its callers reads like a
 * card with no callers.
 */
function readTextList(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * resolveChangedPath maps a file the card names onto the change set.
 *
 * The model abbreviates paths: it writes `workflow.ts` for
 * `apps/runner/src/lib/workflow.ts`. A bare name exactly one changed
 * file carries is that file. Anything else that does not match a
 * changed path exactly is not a file of this change.
 *
 * @param index - Pre-built path-lookup indexes (build once with
 *   {@link buildChangedPathIndex} to avoid scanning the changed-file
 *   list per call).
 */
export function resolveChangedPath(
  file: string,
  index: ChangedPathIndex,
): string | null {
  const rel = file.trim().replace(/^\.\//, "");
  if (!rel) return null;
  if (index.exact.has(rel)) return rel;
  if (!rel.includes("/")) {
    const matches = index.basenames.get(rel);
    if (matches && matches.length === 1) return matches[0]!;
  }
  return null;
}

/**
 * rangesForCard reads the changed ranges the card owns.
 *
 * The ranges come from git, over the files the card names. A file the
 * card names that the change did not touch contributes nothing.
 */
export function rangesForCard(
  card: RawSurveyCard,
  input: SurveyInput,
  index: ChangedPathIndex,
): { files: string[]; ranges: ContractRange[] } {
  const files: string[] = [];
  const ranges: ContractRange[] = [];
  for (const file of card.files) {
    const rel = resolveChangedPath(file, index);
    if (!rel) continue;
    if (!files.includes(rel)) files.push(rel);
    for (const span of input.ranges.get(rel) ?? []) {
      ranges.push({ path: rel, start: span.start, end: span.end });
    }
  }
  return { files, ranges };
}

/**
 * runContractSurvey makes the one call the survey makes and returns
 * the cards.
 *
 * Fail-open by contract: a failed call, an empty reply, a refusal,
 * or a reply that is not JSON all return an empty card set. The
 * caller falls back; the run does not fail.
 */
export async function runContractSurvey(
  ctx: Ctx,
  deps: Deps,
  input: SurveyInput,
): Promise<SurveyResult> {
  const prompt = buildSurveyPrompt(ctx, deps, input.changedFiles);
  const toolsOn = toolsAvailable(ctx, deps);
  const surveyTools = toolsOn ? buildAgentTools(ctx, deps) : [];
  // The survey shares the walkthrough's timeout knob (BOOP_WALKTHROUGH_
  // TIMEOUT_MS) the way the PR narrative does: the three calls are the
  // run's context-building calls, and one knob for them is one knob to
  // turn. The default is the walkthrough's: generous with tools, short
  // without them.
  const timeoutMs =
    ctx.walkthroughTimeoutMs ||
    (toolsOn ? SURVEY_TIMEOUT_MS_WITH_TOOLS : SURVEY_TIMEOUT_MS_NO_TOOLS);
  const callModelFn = deps.callOpenRouter || (await import("./openrouter.ts")).callModel;
  // The survey rides the walkthrough's model slot: it is the same
  // class of call (one grounded context call), and the cutover
  // (#1377) gives it its own role when it needs one.
  const surveyModel =
    deps.walkthroughModel ||
    (ctx.agentSettings ? pickModel(ctx.agentSettings, "walkthrough", ctx) : null) ||
    stripOpenRouterPrefix(ctx.openrouterModel);
  const surveyTemperature = ctx.agentSettings
    ? pickTemperature(ctx.agentSettings, "walkthrough")
    : null;
  let callResult: import("../types.ts").CallResult | undefined;
  try {
    callResult = await callModelFn(prompt, {
      ...deps,
      model: surveyModel,
      stage: "survey",
      timeoutMs,
      ...(surveyTools.length > 0 ? { tools: surveyTools } : {}),
      ...(typeof surveyTemperature === "number"
        ? { temperature: surveyTemperature }
        : {}),
    });
  } catch (err) {
    // The survey never fails a run. The walkthrough's permanent-402
    // rule does not apply here: a survey that cannot be made is an
    // empty result, and the credit exhaustion is still visible on the
    // walkthrough's own call.
    deps.log?.("survey", "the survey call failed; no cards", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { cards: [], telemetry: buildTelemetry(null, err), rejected: [] };
  }
  const text = (callResult?.text || "").trim();
  if (!text) {
    deps.log?.("survey", "the survey replied with nothing; no cards");
    return { cards: [], telemetry: buildTelemetry(callResult), rejected: [] };
  }
  if (looksLikeDiffRefusal(text)) {
    // The 2026-08-28 qubitquilt/boop#214 shape: a model that cannot
    // reach the diff apologises instead of answering. An apology is
    // not a card set.
    deps.log?.("survey", "the survey replied with a refusal; no cards", {
      preview: text.slice(0, 160),
      toolsEnabled: toolsOn,
    });
    return { cards: [], telemetry: buildTelemetry(callResult), rejected: [] };
  }
  const parsed = parseSurveyCards(text);
  const rejected = [...parsed.rejected];
  // The guard runs before the ranges: a card that names a file which
  // is not there loses that path here (or is rejected when no named
  // file survives), and the ranges below then narrow what remains
  // to the files the change actually touched.
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
  const guarded = await verifyContractCards(
    parsed.cards,
    repoDir,
    deps.fs,
    { log: deps.log, scopeChangedFiles: input.changedFiles },
  );
  for (const rejection of guarded.rejected) {
    rejected.push({ contract: rejection.contract, reason: rejection.reason });
  }
  // Build the path-lookup indexes once for every card (Finding 7).
  // The changed-file list can run to thousands of entries, and scanning
  // it per-card would be O(cards x files). The indexes turn every
  // resolveChangedPath call into a set or map lookup.
  const pathIndex = buildChangedPathIndex(input.changedFiles);
  const cards: ContractCard[] = [];
  for (const card of guarded.cards) {
    const resolved = rangesForCard(card, input, pathIndex);
    const hasDeletions = resolved.files.some(
      (f) => (input.deletions?.get(f)?.length ?? 0) > 0,
    );
    if (resolved.ranges.length === 0 && !hasDeletions) {
      rejected.push({
        contract: card.contract,
        reason: "owns no changed range",
      });
      continue;
    }
    cards.push({ ...card, files: resolved.files, ranges: resolved.ranges });
  }
  deps.log?.("survey", "the survey named the contracts", {
    cards: cards.length,
    rejected: rejected.length,
  });
  return {
    cards,
    telemetry: buildTelemetry(callResult),
    rejected,
  };
}
