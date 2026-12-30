// Multi-expert review sub-workflow.
//
// QUB-95: the dispatch sub-stage picks a set of experts
// based on the classify sub-stage's output (QUB-94), runs
// them in parallel as independent LLM invocations, then
// gathers the findings. The narrate sub-stage produces the
// cohesive summary + inline-comment set from the gathered
// findings.
//
// Each expert is an independent OpenRouter SDK call. The
// system prompt is the lens file (one of eight
// `agents/review-*.md`). The user message is the
// walkthrough + the diff + the PR context. The expert
// returns a JSON object with a `findings` array; the
// orchestrator in workflow.ts (gather / meta-review /
// narrate) consumes that shape.
//
// The expert model:
//   - Each expert is an async function (ctx, deps, shared)
//     that returns { findings: Finding[] }.
//   - Findings are simple records: { id, expert, severity,
//     title, body, path?, line? }.
//   - The orchestrator (pickExperts) maps a PR type to a
//     set of expert names; the runner resolves each name to
//     an expert function via EXPERT_POOL.
//
// Per-expert failure handling lives in the dispatch stage:
// runExperts awaits all experts in parallel. A single
// failure rejects the whole dispatch, and the workflow's
// retry machinery re-attempts the dispatch. The experts
// themselves are deterministic per call (no shared state
// across retries), so re-attempts are safe.

import {
  callModel,
  emptyTelemetry,
  serializeExpertFailure,
  stripOpenRouterPrefix,
  readWithRetry,
} from "./openrouter.ts";
import { safeJsonParse } from "./json_shape.ts";
import { stripFrontmatter } from "./prompt_parts.ts";
import { startsWithPlaceholderSentinel } from "./walkthrough.ts";
import { renderRuleBlock, selectRuleBindings } from "./rules/rules.ts";
import { verifyFindings } from "./verification.ts";
import { FLAG_AUTO_FIX, FLAG_VERIFICATION, isEnabled } from "./flags.ts";
import { renderReviewDeltaBlock } from "./openrouter/prompt.ts";
import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { withStreamSink } from "./streams.ts";
import { expertEventName, startEventSpan, withEventContext } from "./run_events.ts";
import {
  pickExpertModel,
  pickExpertTemperature,
} from "./agents_config.ts";
import {
  SKILLS,
  SKILL_NAMES,
  skillFile,
  MAX_DISPATCH_SKILLS,
  dispatchCeiling,
  isDispatchable,
  resolvedMenu,
  SHARED_CONTRACT_MOUNT,
} from "./experts/registry.ts";
import { defaultRankedForType } from "./classify.ts";
import { renderChunkScope } from "./chunking.ts";
import { DEFAULT_EXPERT_CONCURRENCY, DEFAULT_EXPERT_TIMEOUT_MS } from "./config.ts";
import { MIN_CALL_CEILING_MS, remainingBudgetMs } from "./budget.ts";
import { lensContributed, sumTelemetryInto, telemetryFromCallResult } from "./lens_telemetry.ts";
import { EmptyPanelError } from "./empty_panel.ts";
import { decideSeverities, screenUnparsedFindings } from "./decisions/backstops.ts";
import type {
  Ctx,
  Classification,
  CustomLens,
  Deps,
  ExpertFn,
  ExpertResult,
  ExpertShared,
  Finding,
  FixInstruction,
  FixKind,
  MetaReviewFn,
  LensTelemetry,
  Review,
  UsageLike,
  Verification,
} from "../types.ts";

// selectSkills takes the top entries the ceiling allows from
// the classifier's ranked list. The menu the classifier ranks is
// the full skill catalog, so the panel is simply the most
// relevant skills — no effort-budget arithmetic. The ceiling is
// the receiver-resolved tier quota, the complexity decision's
// tier ceiling, or MAX_DISPATCH_SKILLS, in that order.
export function selectSkills(ranked: string[]): string[] {
  // BOOP-49 D5: the ceiling is the tier quota when the
  // receiver resolved one; MAX_DISPATCH_SKILLS otherwise.
  const ceiling = dispatchCeiling();
  const seen = new Set<string>();
  const panel: string[] = [];
  for (const name of ranked || []) {
    if (panel.length >= ceiling) break;
    if (!name || seen.has(name)) continue;
    if (!isDispatchable(name)) continue;
    panel.push(name);
    seen.add(name);
  }
  return panel;
}

// --- Tenant custom skills (BOOP-30) -----------------------------------
//
// The tenant settings UI lets an admin author custom skills
// ({name, prompt} entries). The receiver inlines them as
// BOOP_CUSTOM_SKILLS_JSON; the runner registers each as a
// dispatchable skill without a file read.

// This exported type alias marks null-prototype object intent; TypeScript's
// structural Record type cannot enforce the runtime prototype. Construct
// objects with newNullProtoDict() to establish that runtime invariant.
export type NullProtoDict<T> = Record<string, T>;

// Lens and expert names are opaque dispatch keys, so `__proto__` is a
// legitimate key that must not resolve through Object.prototype (GH-956).
function newNullProtoDict<T>(): NullProtoDict<T> {
  return Object.create(null) as NullProtoDict<T>;
}

// parseCustomSkillsDoc decodes the custom-lens document: an
// array of {name, prompt, model?, temperature?} objects.
// Returns the lenses keyed by name, plus a non-empty `error`
// string when the document is corrupt or wrong-shaped (the
// caller logs it; the run continues on the shipped catalog).
//
// Duplicate names: last wins, so the runner and the receiver's
// v34 normalization agree on which entry survives. Names are
// trimmed; empty-name / empty-prompt entries are skipped. The
// skip is a defense in depth, not the rule — the receiver's
// validateCustomSkills rejects a prompt-less entry on write, and
// migrateV34 drops any that were stored before that rule.
export function parseCustomSkillsDoc(
  raw: string | null | undefined,
): { lenses: NullProtoDict<CustomLens>; error: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { lenses: newNullProtoDict(), error: "" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { lenses: newNullProtoDict(), error: "not valid JSON" };
  }
  if (!Array.isArray(parsed)) {
    return { lenses: newNullProtoDict(), error: "not a JSON array of {name, prompt}" };
  }
  // GH-956: a null-prototype map keeps every lens name an ordinary
  // own key. With `{}`, a lens named `__proto__` goes through the
  // inherited setter, changes the map's prototype, and disappears
  // from Object.keys before dispatch.
  const lenses: NullProtoDict<CustomLens> = newNullProtoDict();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    const prompt = (entry as { prompt?: unknown }).prompt;
    if (typeof name !== "string" || name.trim() === "") continue;
    if (typeof prompt !== "string" || prompt.trim() === "") continue;
    const lens: CustomLens = { name: name.trim(), prompt };
    // A per-lens override is honored only when it is a usable
    // scalar. A wrong-typed value falls through to the inherited
    // setting rather than pinning the call to a broken id — the
    // receiver validates both, so this only guards a hand-built
    // BOOP_CUSTOM_SKILLS_JSON.
    const model = (entry as { model?: unknown }).model;
    if (typeof model === "string" && model.trim() !== "") {
      lens.model = model.trim();
    }
    const temperature = (entry as { temperature?: unknown }).temperature;
    if (typeof temperature === "number" && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2) {
      lens.temperature = temperature;
    }
    lenses[lens.name] = lens;
  }
  return { lenses, error: "" };
}

// makeCustomExpert builds an ExpertFn for one tenant custom
// lens. The system prompt is the shared review contract plus
// the tenant's checklist body — the same shape defaultExpert
// assembles from the mounted catalog files, so a custom lens
// inherits the tiers, voice, and ID scheme. The brief and user
// prompt reuse the default-expert builders so telemetry shape
// and severity discipline match the catalog skills.
//
// BOOP-341: the lens's own `model` / `temperature` win over the
// inherited settings (agents.yaml, then the tenant `models`
// document) because they are the more specific declaration —
// the lens names them about itself. Each falls back
// independently, so pinning only a model leaves the inherited
// temperature in place.
export function makeCustomExpert(lens: CustomLens): ExpertFn {
  const { name, prompt: body, model: lensModel, temperature: lensTemperature } = lens;
  return async (ctx: Ctx, deps: Deps, shared: ExpertShared = {}): Promise<ExpertResult> => {
    const configSrc = deps?.paths?.configSrc || "/home/runner/.config/runner";
    const fs = deps.fs;
    const contractBody = await readSkillBody(
      `${configSrc}/skills/boop/${SHARED_CONTRACT_MOUNT}`,
      fs,
      deps,
    );
    const systemPrompt = `${contractBody}\n\n---\n\n${body}`;
    const walkthrough = shared.walkthrough || ctx.walkthrough || "";
    const brief = buildExpertBrief(name, walkthrough, shared.ranked);
    const userPrompt = buildExpertPrompt(name, ctx, deps, brief);
    const EXPERT_TIMEOUT_MS = Math.min(
      ctx.expertTimeoutMs || DEFAULT_EXPERT_TIMEOUT_MS,
      // BOOP-455: the run's remaining wall-clock budget bounds
      // the call too — the pool sets `shared.callCeilingMs` to
      // what the budget covers, and the tighter of the two wins.
      shared.callCeilingMs ?? Number.POSITIVE_INFINITY,
    );
    const callModelFn = deps.callOpenRouter || callModel;
    const expertTools = buildAgentTools(ctx, deps);
    const settings = ctx.agentSettings;
    const expertModel = lensModel
      || (settings ? pickExpertModel(settings, name, ctx) : null)
      || stripOpenRouterPrefix(ctx.openrouterModel);
    const inheritedTemperature = settings ? pickExpertTemperature(settings, name) : null;
    const expertTemperature = lensTemperature ?? inheritedTemperature;
    const callResult = await callModelFn(userPrompt, {
      ...deps,
      model: expertModel,
      stage: `expert:${name}`,
      timeoutMs: EXPERT_TIMEOUT_MS,
      system: systemPrompt,
      tools: expertTools,
      ...(typeof expertTemperature === "number" ? { temperature: expertTemperature } : {}),
    }).catch((err: unknown) => {
      if (err && typeof err === "object") (err as { expert?: string }).expert = name;
      throw err;
    });
    const blocks = featureBlocks(ctx);
    const parsed = parseExpertResponse(callResult?.text, name, blocks);
    for (const f of parsed.findings) {
      if (f && !f.expert) f.expert = name;
    }
    // BOOP-93: the severity backstop fires only for findings
    // whose severity normalizeSeverity demoted, so the normal
    // path costs zero decision calls.
    let findings = await decideSeverities(
      parsed.findings,
      parsed.demotedSeverity,
      ctx,
      deps,
    );
    // BOOP-93: a synthesized `(unparsed response)` finding whose
    // body is raw model text gets screened before it flows into
    // the validator and the narrator as if it were real content.
    const screened = await screenUnparsedFindings(findings, ctx, deps);
    findings = screened.findings;
    // BOOP-320: a custom lens is an expert like any other. Its
    // verification scripts run under the same guard, and a finding
    // whose script never ran must not be capped as if it had.
    if (blocks.verification) {
      findings = await verifyFindings(findings, ctx, deps);
    }
    const telemetry = telemetryFromCallResult(name, callResult, ctx.openrouterModel);
    return { findings, telemetry };
  };
}

// pickExperts resolves the dispatch list. Two sources, in
// priority order:
//   1. classification.ranked (the classifier's picks from the
//      tier menu) — top of the list via selectSkills, topped up
//      to the ceiling from the menu when the list is short.
//   2. the resolved menu itself (BOOP-343) — the per-type pool
//      orders it first when the type is known, then the rest of
//      the tier-eligible set in catalog order.
// Both paths filter to skills that exist in the registry and are
// in the resolved set.
export function pickExperts(classification: Classification | null | undefined): string[] {
  // BOOP-49 D5: "known" is now two gates — the registry
  // (does a file exist?) and the resolved set (did the
  // receiver's tier-filtered resolution include it?).
  const known = (name: string) => Boolean(SKILLS[name]) && isDispatchable(name);
  const ranked = classification?.ranked;
  if (Array.isArray(ranked) && ranked.length > 0) {
    const knownRanked = ranked.filter(known);
    const selected = selectSkills(knownRanked);
    if (selected.length > 0) {
      // Backfill (BOOP-343 follow-up): a partially-filtered ranked
      // list — e.g. a classification reused from the narrative that
      // was ranked against an older resolved set — can return a
      // below-ceiling panel. Top up from the menu order so quota
      // coverage does not depend on how stale the list is.
      const ceiling = dispatchCeiling();
      if (selected.length < ceiling) {
        const seen = new Set(selected);
        for (const name of menuRankedForType(classification)) {
          if (selected.length >= ceiling) break;
          if (seen.has(name) || !known(name)) continue;
          selected.push(name);
          seen.add(name);
        }
      }
      return selected;
    }
  }
  return selectSkills(menuRankedForType(classification));
}

// menuRankedForType orders the resolved (tier-eligible) menu for
// the fallback dispatch (BOOP-343). The name keeps the per-type bias
// visible at the call site: the per-type pool ranks first — when its
// names appear in the menu — so a known PR type still biases the
// panel; everything else follows in the menu's catalog order.
// Before this, the fallback used the raw per-type pool, whose names
// are usually outside a tiered tenant's resolved set, so the filter
// emptied the panel and the review dispatched zero experts.
function menuRankedForType(
  classification: Classification | null | undefined,
): string[] {
  const menu = resolvedMenu();
  const type = (classification && classification.type) || "unknown";
  const preferred = defaultRankedForType(type).filter((n) => menu.includes(n));
  const preferredSet = new Set(preferred);
  return [...preferred, ...menu.filter((n) => !preferredSet.has(n))];
}

// The brief caps the walkthrough excerpt. The handoff is meant
// to be concise: the expert re-reads the diff for ground truth,
// so the walkthrough only needs orientation, not the full prose.
const BRIEF_WALKTHROUGH_CHARS = 1200;

// The boundary for the excerpt cut is any whitespace, not only a
// space: a walkthrough that lists paths one per line would otherwise
// keep a token sliced in half at the 1,200-character mark.
const WHITESPACE_RE = /\s/;

// buildExpertBrief produces the deterministic per-skill
// handoff: the facet tap (the skill's one-line description from
// the registry), the skill's priority in the panel, and a
// bounded walkthrough excerpt. Zero extra LLM calls — the
// distillation is mechanical trimming + prompt tailoring. If
// skill quality drops later, this is the hook to swap in an
// LLM-distilled brief per skill.
export function buildExpertBrief(
  name: string,
  walkthrough: string,
  ranked?: string[],
): string {
  const description =
    SKILLS[name]?.description ||
    "your skill checklist applied to this change";
  const lines: string[] = [];
  lines.push(
    `You were tapped to examine one facet: **${description}**. Report only what your skill surfaces; the other selected skills cover the rest.`,
  );
  const position = Array.isArray(ranked) ? ranked.indexOf(name) : -1;
  if (position >= 0) {
    lines.push(
      `Priority: #${position + 1} of this review's selected skills (up to ${dispatchCeiling()} are dispatched per review). Spend proportional depth on your facet (prompt emphasis, not a hard cap).`,
    );
  }
  const wt = (walkthrough || "").trim();
  if (!wt || startsWithPlaceholderSentinel(wt)) {
    lines.push(
      "Walkthrough: unavailable — read the diff directly for orientation.",
    );
  } else {
    const excerpt =
      wt.length > BRIEF_WALKTHROUGH_CHARS
        ? (() => {
            const head = wt.slice(0, BRIEF_WALKTHROUGH_CHARS);
            const trimmed = head.trimEnd();
            // With trailing whitespace the cut already sits on a word
            // boundary; otherwise drop the partial last token.
            if (trimmed.length !== head.length) return `${trimmed} …`;
            let boundary = -1;
            for (let i = trimmed.length - 1; i >= 0; i -= 1) {
              if (WHITESPACE_RE.test(trimmed[i]!)) {
                boundary = i;
                break;
              }
            }
            // No boundary means the whole head is one token. A cut
            // token is worse than no excerpt: the expert would read a
            // path or identifier that does not exist as if it did.
            if (boundary <= 0) return "";
            return `${trimmed.slice(0, boundary)} …`;
          })()
        : wt;
    if (excerpt) {
      lines.push("Walkthrough excerpt (orientation only):", "", excerpt);
    } else {
      lines.push(
        "Walkthrough: excerpt omitted (no token boundary within the first 1,200 characters); read the diff directly for orientation.",
      );
    }
  }
  return lines.join("\n");
}

export const EXPERT_POOL: Record<string, ExpertFn> = Object.fromEntries(
  SKILL_NAMES.map((name) => [name, ((ctx: Ctx, deps: Deps, shared?: ExpertShared) => defaultExpert(name, ctx, deps, shared)) as ExpertFn]),
);

type ResolvedExpert = { fn: ExpertFn | undefined; usesBuiltInSpanName: boolean };

// resolveExpert is the one source of truth for dispatch and span naming.
// An own function override wins; otherwise an own catalog entry is the
// built-in; otherwise the caller skips the name.
function resolveExpert(name: string, deps: Deps): ResolvedExpert {
  const override = overrideExpert(name, deps);
  const catalogExpert = Object.prototype.hasOwnProperty.call(EXPERT_POOL, name)
    ? EXPERT_POOL[name]
    : undefined;
  return {
    fn: override || catalogExpert,
    usesBuiltInSpanName: Object.prototype.hasOwnProperty.call(SKILLS, name) && !override,
  };
}

export function buildExpertPrompt(
  name: string,
  ctx: Ctx,
  deps: Deps,
  brief: string,
  scope?: { chunkPaths?: string[]; chunkIndex?: number; chunkCount?: number },
): string {
  const toolsOn = toolsAvailable(ctx, deps);
  const deltaBlock = renderReviewDeltaBlock(ctx);
  // BOOP-320 / BOOP-321: the two optional blocks in the output spec.
  // Each rides behind its own flag, so a run with the flag off gets
  // the spec it had before the ticket.
  const blocks = featureBlocks(ctx);
  const verificationOn = blocks.verification;
  const fixOn = blocks.fixInstruction;
  return [
    "# Task",
    "",
    `You are the **${name}** skill on a multi-skill PR review.`,
    "Apply your skill checklist to the change below. Report what you",
    "find; do not re-state what the PR does. The brief is for",
    "orientation; the diff is the ground truth.",
    "",
    ...(ctx.prNarrativeBlock
      ? [
          "# Established PR narrative (grounding)",
          "",
          ctx.prNarrativeBlock,
          "",
        ]
      : []),
    // BOOP-306: the repository's own conventions (AGENTS.md + repo
    // skills), as a DATA block. Prepended to every expert prompt, so
    // its cap is a hard one.
    ...(ctx.repoContextBlock ? [ctx.repoContextBlock, ""] : []),
    // BOOP-307: CI observations, behind explicit untrusted markers.
    ...(ctx.ciArtifactBlock ? [ctx.ciArtifactBlock, ""] : []),
    // #1364: stacked PR chain and bottom PR intent, behind the prompt's
    // shared untrusted marker pair. Empty when flag is off or not resolved.
    ...(ctx.stackPlanBlock ? [ctx.stackPlanBlock, ""] : []),
    // #1363: stacked PR seam regions (or skew / unavailable notice), behind
    // the prompt's shared untrusted marker pair. Empty when stack_seams is
    // off or the PR has no resolved stack plan.
    ...(ctx.stackSeamsBlock ? [ctx.stackSeamsBlock, ""] : []),
    // BOOP-108: structural context for the changed symbols.
    // Counts and paths only — no source — because this block is
    // prepended to EVERY expert prompt. Use read_file (or the
    // code_search tool) to read anything named here.
    ...(ctx.tokenadeIndexBlock
      ? [ctx.tokenadeIndexBlock, ""]
      : []),
    // BOOP-323: co-change pointers from commit history. Advisory,
    // bounded, and independent of the structural briefing.
    ...(ctx.coChangeBlock ? [ctx.coChangeBlock, ""] : []),
    // BOOP-299: the repository's rolling learnings document, as a
    // heading TOC with line ranges. The body is never inlined —
    // `read_learnings` is what pulls a section out, so the cost of
    // this block does not grow with the document.
    ...(ctx.learningsBlock ? [ctx.learningsBlock, ""] : []),
    // BOOP-324: rules mined from fixes the team accepted. They are
    // lenses like any other, so they ride the same prompt path.
    ...(ctx.minedRulesBlock ? [ctx.minedRulesBlock, ""] : []),
    // BOOP-326: code locations where bugs were fixed before. A
    // bounded list; the overlap check is what keeps it small.
    ...(ctx.riskAreasBlock ? [ctx.riskAreasBlock, ""] : []),
    // BOOP-302: the authoritative re-review delta (range-diff over
    // synthetic squash commits). A rebase or squash leaves this block
    // saying the patch is unchanged, so the expert does not re-flag
    // findings the author already saw.
    ...(deltaBlock ? [deltaBlock, ""] : []),
    // BOOP-68: what prior reviews of this PR already adjudicated — one
    // line per prior finding plus the cite-or-spot-check rule. Empty
    // on a first review (and whenever nothing seeded), which renders
    // the prompt byte-identical to the pre-BOOP-68 shape. Context, not
    // a denylist: the block's own instruction says so, so a NEW finding
    // at a previously flagged location is never suppressed.
    ...(ctx.priorAdjudicationsBlock ? [ctx.priorAdjudicationsBlock, ""] : []),
    // BOOP-300: the chunk this expert pass covers. A chunked
    // review must not read like a whole-PR review: the model is
    // told which files are its scope, because the diff tool is
    // scoped to them too.
    ...(scope && scope.chunkPaths && scope.chunkPaths.length > 0
      ? [
          renderChunkScope(
            scope.chunkPaths,
            typeof scope.chunkIndex === "number" ? scope.chunkIndex : 0,
            typeof scope.chunkCount === "number" && scope.chunkCount > 0 ? scope.chunkCount : 1,
          ),
          "",
        ]
      : []),
    "# Brief (facet handoff)",
    "",
    brief,
    "",
    "# Diff range",
    "",
    "```",
    `pr_owner: ${ctx.prOwner}`,
    `pr_repo: ${ctx.prRepo}`,
    `pr_number: ${ctx.prNumber}`,
    `pr_head_sha: ${ctx.prHeadSha}`,
    `pr_base_ref: ${ctx.prBaseRef}`,
    `working_directory: ${ctx.paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    "Read the diff. Apply your lens checklist. Report findings as JSON.",
    ...(toolsOn
      ? [
          "",
          "# Tools available for verification",
          "",
          "You have a small agent tool set for verification: `run_command` " +
            "(run a shell command in the PR's working directory with a " +
            "timeout + output cap — useful for running the PR's test suite), " +
            "`read_file` (read a file inside the repo), and `git_diff` " +
            "(run `git diff <range>` for a path). The tool guard rejects " +
            "network primitives and references to the runner's secret mounts. " +
            "Use these tools to verify a finding (e.g. confirm a test failure, " +
            "ground a line number) before reporting it; do NOT emit raw tool-" +
            "call JSON in your final response — the SDK runs tools natively " +
            "and your final text must be the JSON findings object below.",
        ]
      : []),
    "",
    "# Output spec",
    "",
    "Return a single JSON object:",
    "",
    "```json",
    "{",
    '  "findings": [',
    "    {",
    '      "id": "unique-id-for-this-finding",',
    '      "severity": "blocking | follow-up | optional | info",',
    '      "title": "one-line summary",',
    '      "body": "1-3 sentence prose. No Observation/Impact/Suggestion formula.",',
    '      "path": "path/to/file.ext",  // optional; omit for cross-cutting findings',
    '      "line": 42  // optional; line in the post-diff file',
    // BOOP-360 (ADR-RETRO-C-04): the non-issue kind. A check the
    // expert ran that PASSED is a finding the author should see — as a
    // verification receipt, never as a defect row. The runner routes
    // it to the summary's Non-Issues section; the kill filter exempts
    // it from the no-anchor rule for exactly that reason.
    '      "kind": "non-issue",  // optional; ONLY when this entry reports a check that ran and passed',
    // BOOP-320: the optional verification block. The runner executes
    // the script under the tool guard and records the outcome on the
    // finding, so a finding nobody checked is not trusted as
    // Blocking.
    ...(verificationOn
      ? [
          '      "verification": {  // optional; a script that checks this finding',
          '        "description": "one line: what the script checks",',
          '        "interpreter": "sh | python3",',
          "        \"script\": \"the script body; it runs in the PR's working tree\",",
          "      },",
        ]
      : []),
    // BOOP-321: the optional remediation block. The auto-fixer reads
    // it instead of re-deriving the fix from the prose.
    ...(fixOn
      ? [
          '      "fix_instruction": {  // optional; a machine-readable remediation block',
          '        "summary": "one line: what to change",',
          '        "kind": "replace | guard | extract | rename | remove | add | other",',
          '        "steps": ["one step per line"],',
          '        "hints": ["file paths, symbol names, test names"]',
          "      },",
        ]
      : []),
    "    }",
    "  ]",
    "}",
    "```",
    "",
    "Rules:",
    "- One finding per bullet. Do not combine unrelated concerns.",
    "- Cite exact file paths and line numbers when you have them.",
    // BOOP-66: the 2026-09-09 higharc/canon#1 run's F1 quoted the
    // right mechanism but understated its own blast radius (titled
    // "one-step revert"; the branch actually taken,
    // `steps=0 → m.Down()`, reverts every migration). Impact claims
    // must quote the exact branch that executes.
    "- When stating impact, name the exact code path that executes",
    "  (e.g. `steps=0 → m.Down() reverts every migration`) — never",
    "  summarize impact more favorably than that path implies.",
    "- Use severity = blocking only for things that would survive",
    "  an honest 'I disagree' from the author.",
    // BOOP-360: the non-issue vocabulary's one use. A verification
    // receipt is not a defect row; stamping it as one would put a
    // passing check in the Findings table.
    "- Stamp `kind: \"non-issue\"` only on an entry reporting a check",
    "  you ran that PASSED (a load run byte-identical to the base, a",
    "  guard that holds): give the verified file as `path`, omit `line`,",
    "  and say in `body` what the check was and what it showed. Never",
    "  stamp it on a defect — a real problem is a finding with a tier.",
    "- Return an empty `findings: []` array when the lens has nothing",
    "  to flag. An empty result is a successful review.",
    "- Do not include a preamble. The JSON is the entire response.",
  ].join("\n");
}

// Only an own function override replaces a catalog entry. Inherited
// Object.prototype members and truthy non-functions are not experts.
function overrideExpert(name: string, deps: Deps): ExpertFn | undefined {
  const overrides = deps.expertOverrides;
  if (!overrides || !Object.prototype.hasOwnProperty.call(overrides, name)) {
    return undefined;
  }
  const value = overrides[name];
  return typeof value === "function" ? value : undefined;
}

async function defaultExpert(
  name: string,
  ctx: Ctx,
  deps: Deps,
  shared: ExpertShared = {},
): Promise<ExpertResult> {
  // Tenant custom skills (BOOP-30) resolve through the
  // expertOverrides seam BEFORE the registry lookup: a custom
  // skill has no catalog file, so the registry throw below must
  // not fire for it. Checked first also means a custom skill can
  // shadow a same-named catalog entry — tenant intent wins.
  const override = overrideExpert(name, deps);
  if (override) {
    return override(ctx, deps, shared);
  }
  const skillFileRel = skillFile(name);
  if (!skillFileRel) {
    // Throw rather than return a successful-shaped zero-
    // findings result. `pickExperts` filters unknown skills at
    // dispatch-pick time, so the main flow never hits this
    // path. But a direct call to runExperts (e.g. the refine
    // re-pass), a registry change between pick and dispatch,
    // or an override pointing `defaultExpert` at an unmapped
    // name can bypass that filter. Returning
    // `{ findings: [], telemetry: null }` from this path
    // made the skill look successful: it never entered
    // `runExperts.failed`, so `placeholderNarrate` saw an
    // empty `failedExperts` and could post
    // `confidence: "high"` despite no actual audit
    // running. The boop-214-v2-4 incident had exactly
    // this shape. Throwing routes the skill into
    // `runExperts.failed` via the dispatch's catch handler so
    // `placeholderNarrate` fires the partial-failure
    // variant.
    throw new Error(`skill ${name} is not in the registry`);
  }
  const configSrc = deps?.paths?.configSrc || "/home/runner/.config/runner";
  const skillPath = `${configSrc}/skills/boop/${skillFileRel}`;
  const fs = deps.fs;
  // System prompt = shared review contract + this skill's
  // checklist. The contract carries the tiers, voice, and
  // non-issue rules every skill inherits; the skill file holds
  // only its own checklist.
  const [contractBody, skillBody] = await Promise.all([
    readSkillBody(`${configSrc}/skills/boop/${SHARED_CONTRACT_MOUNT}`, fs, deps),
    readSkillBody(skillPath, fs, deps),
  ]);
  // BOOP-305: the per-language rule layer merges OVER the system
  // layer. The system layer is the contract plus the skill's own
  // checklist; the language layer is the checklist for the language
  // of the file this pass reviews, so it comes last and wins a
  // conflict. A chunked pass narrows the layer to the chunk's
  // files, so an expert never carries a checklist for a language its
  // scope does not contain.
  const scopedRules = selectRuleBindings(ctx.ruleBindings, shared.chunkPaths);
  if (
    ctx.ruleBindings &&
    ctx.ruleBindings.length > 0 &&
    shared.chunkPaths &&
    shared.chunkPaths.length > 0 &&
    scopedRules.length === 0
  ) {
    // The scope matched no rule. A path-string mismatch between the
    // chunk plan and the selection lands here, and it is invisible
    // otherwise: the pass simply carries no language layer.
    //
    // The run must HAVE rules for this to say anything. With the
    // rules flag off there are none, and the warning would fire on
    // every expert of every chunk — a normal rollout state, and a
    // line that buries the case it exists for.
    deps.log?.("rules", "no rule matched this pass's scope", {
      files: shared.chunkPaths.length,
    });
  }
  const ruleBlock = renderRuleBlock(scopedRules);
  const systemPrompt = [contractBody, skillBody, ruleBlock]
    .filter((part) => part.trim() !== "")
    .join("\n\n---\n\n");
  const walkthrough = shared.walkthrough || ctx.walkthrough || "";
  const brief = buildExpertBrief(name, walkthrough, shared.ranked);
  const userPrompt = buildExpertPrompt(name, ctx, deps, brief, {
    chunkPaths: shared.chunkPaths,
    chunkIndex: shared.chunkIndex,
    chunkCount: shared.chunkCount,
  });
  // Per-skill timeout. Q1 2026 "let it fly": the default is
  // 15 min so a slow model with a complex review (lots of
  // file reads + git diffs) doesn't hit the timeout. The env
  // override (BOOP_EXPERT_TIMEOUT_MS) wins when present;
  // loadConfig floors it at 1_000 ms so a fat-fingered value
  // can't silently kill the run.
  //
  // BOOP-455: the run's remaining wall-clock budget bounds the
  // call too. The pool sets `shared.callCeilingMs` to what the
  // budget covers; the tighter of the two wins, so a call can
  // never outlive the Job's deadline and be killed by the kubelet
  // with nothing posted. The pool runs the experts concurrently,
  // so a wave costs the slowest expert in it, not the sum.
  const EXPERT_TIMEOUT_MS = Math.min(
    ctx.expertTimeoutMs || DEFAULT_EXPERT_TIMEOUT_MS,
    shared.callCeilingMs ?? Number.POSITIVE_INFINITY,
  );
  const callModelFn = deps.callOpenRouter || callModel;
  // BOOP-300: in a chunked review the diff tool is scoped to the
  // chunk's files, so the expert reads the chunk and not the whole
  // change set. An unscoped review passes no scope and behaves
  // exactly as it did before.
  const expertTools = buildAgentTools(ctx, deps, {
    pathScope: shared.chunkPaths,
  });
  const settings = ctx.agentSettings;
  const expertModel = (settings ? pickExpertModel(settings, name, ctx) : null)
    || stripOpenRouterPrefix(ctx.openrouterModel);
  const expertTemperature = settings ? pickExpertTemperature(settings, name) : null;
  let callResult;
  try {
    callResult = await callModelFn(userPrompt, {
      ...deps,
      model: expertModel,
      stage: `expert:${name}`,
      timeoutMs: EXPERT_TIMEOUT_MS,
      system: systemPrompt,
      tools: expertTools,
      ...(typeof expertTemperature === "number" ? { temperature: expertTemperature } : {}),
    });
  } catch (err) {
    if (err && typeof err === "object") (err as { expert?: string }).expert = name;
    throw err;
  }
  const blocks = featureBlocks(ctx);
  const parsed = parseExpertResponse(callResult?.text, name, blocks);
  for (const f of parsed.findings) {
    if (f && !f.expert) f.expert = name;
  }
  // BOOP-93: same two backstops as the streaming path above.
  let findings = await decideSeverities(
    parsed.findings,
    parsed.demotedSeverity,
    ctx,
    deps,
  );
  const screened = await screenUnparsedFindings(findings, ctx, deps);
  findings = screened.findings;
  // BOOP-320: run the verification script the expert supplied and
  // record the receipt on the finding. The script runs under the
  // tool guard, so it is strictly less capable than the
  // `run_command` tool the model already holds.
  if (blocks.verification) {
    findings = await verifyFindings(findings, ctx, deps);
  }
  const telemetry = telemetryFromCallResult(name, callResult, ctx.openrouterModel);
  return { findings, telemetry };
}

/**
 * readSkillBody reads one mounted markdown file: the shared review
 * contract, a skill's checklist, or (BOOP-1374) the skill bodies a
 * packet's bundle carries.
 *
 * Exported for the packet reader: the packet assembles its system
 * prompt from the same contract and the same skill bodies the expert
 * path uses, and two readers of the same file would drift.
 */
export async function readSkillBody(skillPath: string, fs: Deps["fs"], deps: Deps): Promise<string> {
  const reader = async (p: string): Promise<string> => {
    const data = await fs.readFile(p, "utf8");
    return typeof data === "string" ? data : data.toString("utf8");
  };
  const attempts = deps.retries?.lens ?? 5;
  const body = await readWithRetry(skillPath, reader, {
    attempts,
    onRetry: (n, err) =>
      deps.log?.("skill", `read attempt ${n} failed`, {
        err: String(err instanceof Error ? err.message : err),
      }),
  });
  return stripFrontmatter(body || "");
}

// `demotedSeverity` records, per finding id, the raw severity the
// model returned when normalizeSeverity mapped it to "info". One
// silent demotion corrupts the kill filter's rejection accounting,
// the rule escalator's Blocking promotions, the narrator's
// re-tiering, and the summary table's tier column — so BOOP-93
// needs to know which ones were demoted in order to ask about
// exactly those.
type ParsedExpert = {
  findings: Finding[];
  demotedSeverity: Map<string, unknown>;
};

/**
 * The wire shape of one finding in the expert's JSON. The two
 * optional blocks arrive under their wire names — `verification` and
 * `fix_instruction` — and the parser picks them explicitly: an
 * expert's extra JSON keys are dropped, so a field that is not named
 * here does not ride along.
 */
type ParsedFinding = Partial<Finding> & {
  verification?: unknown;
  fix_instruction?: unknown;
};

/**
 * The two optional blocks a run accepts, read from the feature flags.
 *
 * The prompt spec is gated on the same flags, so a run with a flag
 * off neither asks for the block nor keeps one the model volunteered.
 * A block the runner never asked for is still untrusted content, and
 * a finding whose check was never scheduled is not one the runner may
 * demote.
 */
function featureBlocks(ctx: Ctx): { verification: boolean; fixInstruction: boolean } {
  const flags = (ctx.featureFlags ?? {}) as Record<string, boolean>;
  return {
    verification: isEnabled(flags, FLAG_VERIFICATION),
    fixInstruction: isEnabled(flags, FLAG_AUTO_FIX),
  };
}

function parseExpertResponse(
  text: string | null | undefined,
  name: string,
  // Which of the two optional blocks this run accepts. There is no
  // default: a caller that forgets to say would get the blocks ON,
  // which is the opposite of a run with the flag off.
  blocks: { verification: boolean; fixInstruction: boolean },
): ParsedExpert {
  if (!text || !text.trim()) {
    return { findings: [], demotedSeverity: new Map() };
  }
  const parsed = safeJsonParse<{ findings?: unknown } | null>(text, null);
  if (!parsed || typeof parsed !== "object") {
    return {
      findings: [
        {
          id: `${name}-unparsed-${Date.now()}`,
          expert: name,
          severity: "info",
          title: `${name} (unparsed response)`,
          body: (text || "").trim().slice(0, 2000),
        },
      ],
      demotedSeverity: new Map(),
    };
  }
  const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const out: Finding[] = [];
  const demotedSeverity = new Map<string, unknown>();
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i] as ParsedFinding | null;
    if (!f) continue;
    const f_id = typeof f.id === "string" && f.id ? f.id : `${name}-${i}`;
    const severity = normalizeSeverity(f.severity);
    if (severity === "info" && !isSeverity(f.severity)) {
      demotedSeverity.set(f_id, f.severity);
    }
    const verification = blocks.verification ? parseVerification(f.verification) : null;
    const fixInstruction = blocks.fixInstruction ? parseFixInstruction(f.fix_instruction) : null;
    out.push({
      id: f_id,
      expert: name,
      severity,
      title: typeof f.title === "string" ? f.title : "(no title)",
      body: typeof f.body === "string" ? f.body : "",
      ...(typeof f.path === "string" ? { path: f.path } : {}),
      ...(Number.isInteger(f.line) ? { line: f.line as number } : {}),
      // BOOP-360 / ADR-RETRO-C-04: a verified non-issue rides its
      // `kind` flag through the whole pipeline — the kill filter's
      // no-anchor exemption keys on it, so a kind the parser dropped
      // would silently re-kill the finding this flag exists to save.
      // Any other value than the one string is ignored: an invented
      // kind must not change a finding's routing.
      ...(f.kind === "non-issue" ? { kind: "non-issue" as const } : {}),
      // BOOP-320 / BOOP-321: the two optional blocks. The parser
      // picks them explicitly — an expert's extra JSON keys are
      // dropped here, so a field that is not named does not ride
      // along.
      ...(verification ? { verification } : {}),
      ...(fixInstruction ? { fixInstruction } : {}),
    });
  }
  return { findings: out, demotedSeverity };
}

/**
 * BOOP-320: the expert's optional verification block.
 *
 * A block with no script is not a verification: there is nothing to
 * run, so the finding carries no verification at all. The status
 * starts unverified — the finding has not been confirmed yet — and
 * the runner replaces it with the receipt once the script has run.
 */
export function parseVerification(raw: unknown): Verification | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const script = typeof o.script === "string" ? o.script : "";
  if (!script.trim()) return null;
  return {
    description: typeof o.description === "string" ? o.description : "",
    interpreter:
      typeof o.interpreter === "string" && o.interpreter.trim()
        ? o.interpreter.trim()
        : "sh",
    status: "unverified",
    script,
  };
}

/** The classes of fix a fix instruction can name. */
const FIX_KINDS: readonly FixKind[] = [
  "replace",
  "guard",
  "extract",
  "rename",
  "remove",
  "add",
  "other",
];

/**
 * BOOP-321: the expert's optional remediation block.
 *
 * A block with no summary or no steps is not an instruction: the
 * auto-fixer would have nothing to act on, and an empty block is
 * worse than no block. An unrecognised kind becomes "other" rather
 * than dropping the instruction.
 */
function parseFixInstruction(raw: unknown): FixInstruction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const summary = typeof o.summary === "string" ? o.summary.trim() : "";
  const steps = stringList(o.steps);
  if (!summary || steps.length === 0) return null;
  const kindRaw = typeof o.kind === "string" ? o.kind.trim().toLowerCase() : "";
  const kind = (FIX_KINDS as readonly string[]).includes(kindRaw)
    ? (kindRaw as FixKind)
    : "other";
  return { summary, kind, steps, hints: stringList(o.hints) };
}

function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim());
}

/**
 * normalizeSeverity maps a model's severity onto the ladder.
 *
 * Exported for the packet reader (BOOP-1374): a packet's findings
 * are ordinary findings, so they carry the same severity ladder, and
 * two copies of the ladder would drift.
 */
export function normalizeSeverity(s: unknown): Finding["severity"] {
  switch (s) {
    case "blocking":
    case "follow-up":
    case "optional":
    case "info":
      return s;
    default:
      return "info";
  }
}

function isSeverity(s: unknown): s is Finding["severity"] {
  return (
    typeof s === "string" &&
    ["blocking", "follow-up", "optional", "info"].includes(s)
  );
}

export type RunExpertsResult = {
  findings: Finding[];
  lensTelemetry: LensTelemetry[];
  failed: Array<{ name: string; err: unknown }>;
  // BOOP-69: names that actually executed this call (not
  // snapshot-resumed, not skipped). The meta-review refine
  // re-pass reads this to tell "fresh work" from "the
  // snapshot replayed the first dispatch" — an all-skipped
  // re-pass must not merge anything (BOOP-70).
  freshRuns: string[];
  // Findings / telemetry rows produced by the fresh runs
  // only — the slice a re-pass merge is allowed to take.
  // The flat `findings` / `lensTelemetry` fields still carry
  // the whole snapshot + fresh set for the dispatch stage.
  freshFindings: Finding[];
  freshTelemetry: LensTelemetry[];
};

// callAgent stamps what a doomed session already spent on the error
// it throws (usage summed from the assistant messages on file, plus
// step count and model id). That spend is real: without this row a
// panel that died mid-reconnaissance reports only the survivors'
// cost — the 2026-11-30 run's three dead experts (124 tool calls,
// ~38k reasoning tokens) vanished from every cost table while the
// run read as $0.06. The row is marked failed so consumers that
// mean "this lens contributed to the review" can exclude it while
// the cost tables include it.
function failedLensTelemetry(err: unknown, name: string): LensTelemetry | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { usage?: UsageLike; stepCount?: number; model?: string };
  if (!e.usage) return null;
  const u = e.usage;
  return {
    lens: name,
    stage: "dispatch",
    model: e.model || "",
    provider: "openrouter",
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    reasoningTokens: u.reasoning_tokens ?? 0,
    cacheReadTokens: u.cached_tokens ?? 0,
    cacheWriteTokens: u.cache_write_tokens ?? 0,
    costUsd: u.cost ?? 0,
    stepCount:
      typeof e.stepCount === "number" && e.stepCount > 0 ? e.stepCount : 1,
    failed: true,
  };
}

// The receiver's lens_telemetry table is UNIQUE(run_id, lens,
// stage), and a retried expert can leave two rows for one lens —
// the failed attempt's and the successful one. Their usage is
// summed into one row, the same fold mergeChunkOutcomes applies to
// chunk rows. The key is the lens alone: every row in a dispatch
// snapshot belongs to the dispatch stage, and pre-BOOP-372 rows on
// file carry no stage at all — keying by lens+stage would let the
// two spellings of one lens past the fold and break the POST.
function foldLensRows(rows: readonly LensTelemetry[]): LensTelemetry[] {
  const byLens = new Map<string, LensTelemetry>();
  for (const row of rows) {
    if (!row || !row.lens) continue;
    const existing = byLens.get(row.lens);
    if (!existing) {
      byLens.set(row.lens, { ...row });
      continue;
    }
    sumTelemetryInto(existing, row);
  }
  return [...byLens.values()];
}

/**
 * seedFindingsByExpert rebuilds the per-expert buckets from a
 * snapshot: the stored buckets plus the flat legacy list, so a
 * snapshot written before the buckets existed still resolves.
 *
 * The rows are copied. The caller's parsed snapshot must not be
 * mutated — the flat list and the buckets both feed the
 * buckets, and a second call would count the same finding
 * twice.
 */
function seedFindingsByExpert(
  snapshot: DispatchSnapshot,
): NullProtoDict<Finding[]> {
  const byExpert: NullProtoDict<Finding[]> = newNullProtoDict();
  for (const [expert, rows] of Object.entries(snapshot.findingsByExpert || {})) {
    byExpert[expert] = [...rows];
  }
  for (const f of snapshot.findings || []) {
    if (!f || !f.expert) continue;
    const bucket = byExpert[f.expert] || [];
    bucket.push(f);
    byExpert[f.expert] = bucket;
  }
  return byExpert;
}

/**
 * runPool runs `fn` over `items` with at most `limit` of them in
 * flight, and resolves once every item is done.
 *
 * The workers pull from a shared cursor, so one slow item does
 * not hold a slot hostage: the next item starts as soon as a
 * worker frees up. `fn` must not reject — the caller owns the
 * failure handling, because a rejected item must not take the
 * pool down with it.
 */
/**
 * recordFailure writes one failed entry per expert name into the
 * snapshot's failed list. A name that already has an entry keeps
 * its place and takes the new error: the list is a set of
 * missing contributions, not a log of attempts, so one failed
 * expert must not count twice in the run index.
 */
function recordFailure(
  failed: Array<{ name: string; err: unknown }>,
  name: string,
  err: unknown,
): void {
  const existing = failed.findIndex((f) => f.name === name);
  if (existing >= 0) {
    failed[existing] = { name, err };
    return;
  }
  failed.push({ name, err });
}

async function runPool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const width = Math.min(Math.max(1, limit), items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
}

export async function runExperts(
  names: string[],
  ctx: Ctx,
  deps: Deps,
  shared: ExpertShared = {},
): Promise<RunExpertsResult> {
  if (!Array.isArray(names) || names.length === 0) {
    // BOOP-167: an empty panel is not a silent success. This used
    // to return a clean empty result, which read downstream as "the
    // experts ran and found nothing" and let the narrate placeholder
    // post a high-confidence approval for a review that dispatched
    // nobody. The failure is recorded here, at the point the panel
    // is empty, so every caller (the refine re-pass, the legacy
    // meta-review re-pass, a packet dispatch) inherits it.
    const err = new Error(
      "the dispatch was called with an empty expert panel; no expert ran",
    );
    deps.errlog?.("expert", "no expert dispatched: the panel was empty", {
      experts: 0,
    });
    return {
      findings: [],
      lensTelemetry: [],
      failed: [{ name: "(no expert dispatched)", err }],
      freshRuns: [],
      freshFindings: [],
      freshTelemetry: [],
    };
  }
  // A duplicate name would run the same lens twice and count its
  // findings twice: the outcome map is keyed by name, so the
  // second run overwrites the first (that run's findings are
  // lost), and the snapshot's flat lists would carry both runs'
  // rows. The sequential dispatch skipped a name it had already
  // completed; the pool has no such guard, so the panel is
  // deduped once, here, before anything else reads it. First
  // occurrence wins, so the panel order stays the order the
  // caller asked for.
  const panel = [...new Set(names)];
  // Validate every name up-front. An unknown expert name is a
  // programmer / config error (the registry, the
  // meta-reviewer's reDispatch list, or the CLI got the
  // spelling wrong) — not a runtime condition the partial-
  // failure path is meant to absorb. Throw so the workflow's
  // gate-and-retry machinery marks the run as failed and the
  // operator sees the misconfiguration. The lens-file-
  // missing case is the planned gap and is handled
  // separately inside defaultExpert.
  //
  // We validate against EXPERT_POOL (the runtime lookup)
  // rather than EXPERTS (the registry) so test code that
  // monkey-patches the pool for fake experts doesn't have
  // to keep two maps in sync. Tenant custom skills (BOOP-30)
  // resolve through deps.expertOverrides instead of the pool,
  // so the seam counts as a valid name too.
  for (const name of panel) {
    if (
      !Object.prototype.hasOwnProperty.call(EXPERT_POOL, name) &&
      !Object.prototype.hasOwnProperty.call(deps.expertOverrides || {}, name)
    ) {
      throw new Error(`unknown expert: ${name}`);
    }
  }

  // Q3 2026 in-flight dispatch: read the snapshot first, if
  // any, so an attempt picking up after a crashed prior run
  // can skip experts that already finished. The snapshot is
  // a plain JSON file with `{ completed, findings, telemetry,
  // failed }` written after each expert completes. It is
  // best-effort: a corrupt or missing file is treated as
  // empty. The runner's local-review artifact writer
  // surfaces this same file as `expert-progress.json`.
  //
  // `findingsByExpert` partitions findings by expert name so
  // the resume path can reconstruct each expert's result
  // without re-filtering the flat list — important because
  // findings without an `f.expert` field (e.g. third-party
  // expert overrides that don't run through `defaultExpert`)
  // would otherwise be silently re-attributed to whichever
  // expert is being looked up. The flat `findings` field is
  // kept for backward compatibility with older snapshots.
  const snapshot = await readDispatchSnapshot(deps);
  const completedSet = new Set(snapshot.completed);
  const lensTelemetry: LensTelemetry[] = [...snapshot.lensTelemetry];
  // The per-expert buckets, seeded from the snapshot: the stored
  // buckets plus the flat legacy list, so a snapshot written
  // before the buckets existed still resolves. The rows are
  // copied, so the parsed snapshot stays untouched.
  const findingsByExpert = seedFindingsByExpert(snapshot);

  // Dispatch shape: a bounded pool of concurrent experts.
  //
  // The 2026-08-29 boop-214 incident cascade had OpenRouter
  // rejecting parallel expert dispatches with 402
  // in_flight_budget_exhausted (2 experts × 65k max_tokens
  // request against a 31k budget). The dispatch went
  // sequential to survive that, and the wall time became the
  // SUM of the experts instead of the slowest one.
  //
  // The pool gives the wall time back without giving up the
  // bound that made the incident survivable: at most
  // ctx.expertConcurrency experts in flight (default 3; 1 is
  // the old sequential run). The account's in-flight budget,
  // not the model, is what the incident exhausted, so the
  // bound is the mitigation and the knob is the escape hatch.
  //
  // Three properties the pool has to keep:
  //
  // 1. One expert failing does not abort the others. The
  //    per-expert catch is unchanged.
  // 2. The crash-resume snapshot records each expert as it
  //    returns, so a retry does not redo the work. N experts
  //    in flight would mean N writers on one file, so every
  //    write goes through one queue, and the file always
  //    carries the latest state.
  // 3. The result does not depend on which expert finished
  //    first. Findings, telemetry, and failures are assembled
  //    in panel order at the end, not in completion order.
  const concurrency = Math.max(
    1,
    ctx.expertConcurrency || DEFAULT_EXPERT_CONCURRENCY,
  );

  // BOOP-455: the run's remaining wall-clock budget, when the
  // receiver forwarded the Job's deadline. The expert calls set
  // their own per-call timeout (the 15-min expert ceiling), so
  // they never inherit the budget-tightened `deps.timeoutMs` the
  // other stages read: the pool had no deadline signal at all,
  // and a panel that outlived the Job's deadline was killed by
  // the kubelet with nothing posted.
  //
  // Two things hang off it. Every call is capped at the time the
  // run has left, so no call outlives the budget; and an expert
  // that cannot be started inside the budget is recorded as not
  // dispatched rather than started and killed. A run with no
  // deadline signal (local runs, an older receiver) is unbounded,
  // exactly as it was.
  const runBudget = deps.runBudget;
  const budgetRemainingMs = (): number =>
    runBudget ? remainingBudgetMs(runBudget) : Number.POSITIVE_INFINITY;

  // Per-expert outcome, keyed by name. The panel order is the
  // assembly order; the completion order is only the order the
  // work happened to finish in.
  type ExpertOutcome = {
    name: string;
    // "resumed" = the snapshot already had this expert; "ok"
    // and "failed" are this call's own work; "missing" is an
    // expert that is not in the pool at all.
    status: "resumed" | "ok" | "failed" | "missing";
    err?: unknown;
    // The expert's own return value, kept as it came back.
    result?: unknown;
    // The findings and the telemetry row THIS call produced.
    // The snapshot's own rows come from the snapshot, not from
    // here.
    findings: Finding[];
    telemetry?: LensTelemetry;
  };
  const outcomes = new Map<string, ExpertOutcome>();
  // The names that completed in this call. The snapshot's
  // completed list is append-only across attempts, so the file
  // keeps the old names first and appends these.
  const freshCompleted = new Set<string>();

  // buildSnapshot assembles the file's contents from the
  // snapshot plus the outcomes collected so far. Every write
  // goes through it, so the file always carries the same shape
  // and the same ordering.
  const buildSnapshot = (): DispatchSnapshot => {
    const snapFindings: Finding[] = [...snapshot.findings];
    const snapByExpert = seedFindingsByExpert(snapshot);
    const snapTelemetry: LensTelemetry[] = [...snapshot.lensTelemetry];
    const snapFailed: Array<{ name: string; err: unknown }> = [
      ...snapshot.failed,
    ];
    for (const name of panel) {
      const outcome = outcomes.get(name);
      if (!outcome) continue;
      if (outcome.findings.length > 0) {
        snapFindings.push(...outcome.findings);
        if (!snapByExpert[name]) snapByExpert[name] = [];
        snapByExpert[name].push(...outcome.findings);
      }
      if (outcome.telemetry) snapTelemetry.push(outcome.telemetry);
      if (outcome.status === "missing") {
        // An expert that is not in the pool at all. The name
        // goes into `completed` so a retry does not re-attempt
        // a known-missing expert, and into `failed` because its
        // contribution is missing.
        recordFailure(snapFailed, name, outcome.err);
      } else if (outcome.status === "failed") {
        // A fresh failure is the evidence the contribution is
        // missing. The name stays OUT of `completed`, so a
        // crash-resume retry re-runs this expert and gives it
        // a second chance — the case the snapshot exists for
        // (a 402 cascade kills every in-flight expert at
        // once). The failed entry stays as the record of the
        // gap until a later attempt succeeds (the "ok" branch
        // below prunes it).
        //
        // The sequential dispatch wrote the failed name into
        // `completed` for the write right after the failure
        // and dropped it on the next one, so whether a retry
        // skipped the expert depended on which expert finished
        // last. The pool has no such order, so the contract is
        // stated once, here. The resume tooling
        // (scripts/resume.ts) reads the failed list to pick the
        // experts it re-runs, so the entry stays authoritative.
        recordFailure(snapFailed, name, outcome.err);
      } else if (outcome.status === "resumed") {
        // The snapshot's failed list is append-only across
        // attempts, so a name can sit in both `completed` and
        // `failed` — either it failed in an earlier attempt
        // and was skipped (no findings, keep the entry: it is
        // the evidence the contribution is missing), or a later
        // attempt recovered it and the entry went stale
        // (2026-09-16 review, O1). Findings or telemetry from a
        // successful attempt on file prove the recovery; drop the
        // stale entry so the run index and the reliability panel
        // don't count a recovered expert as failed. A row marked
        // failed records a failed attempt's spend, not a
        // recovery — it must not clear the entry it belongs to.
        const recovered =
          (snapByExpert[name] || []).length > 0 ||
          snapTelemetry.some((t) => t.lens === name && lensContributed(t));
        if (recovered) {
          const stale = snapFailed.findIndex((f) => f.name === name);
          if (stale >= 0) snapFailed.splice(stale, 1);
        }
      } else {
        // A successful (re-)run supersedes any failed entry
        // the snapshot carried for this expert — the recovery
        // must not keep counting as a failure (2026-09-16
        // review, O1).
        const stale = snapFailed.findIndex((f) => f.name === name);
        if (stale >= 0) snapFailed.splice(stale, 1);
      }
    }
    return {
      completed: [
        ...snapshot.completed,
        ...panel.filter((n) => freshCompleted.has(n)),
      ],
      findings: snapFindings,
      findingsByExpert: snapByExpert,
      // The fold keeps one row per lens: a retried expert leaves
      // the failed attempt's row and the successful one, and the
      // receiver's UNIQUE(run_id, lens, stage) rejects the pair.
      lensTelemetry: foldLensRows(snapTelemetry),
      failed: snapFailed,
    };
  };

  // One writer for the snapshot file. The writes queue in
  // completion order and each carries the state at queue time,
  // so the last write holds the full state and no two writes
  // race on the same file.
  let snapshotWrites: Promise<void> = Promise.resolve();
  const queueSnapshot = (): Promise<void> => {
    const payload = buildSnapshot();
    snapshotWrites = snapshotWrites.then(() =>
      writeDispatchSnapshot(deps, payload),
    );
    return snapshotWrites;
  };

  // One expert's body. It owns one name end to end: the resume
  // skip, the call, the collection, and the snapshot write.
  const runExpert = async (name: string): Promise<void> => {
    try {
      if (completedSet.has(name)) {
        const resumedFindingCount = (findingsByExpert[name] || []).length;
        const recovered =
          resumedFindingCount > 0 ||
          lensTelemetry.some((t) => t.lens === name && lensContributed(t));
        deps.log?.("expert", `${name} resumed from snapshot`, {
          expert: name,
          snapshotCompleted: snapshot.completed.length,
          recovered,
          findingCount: resumedFindingCount,
        });
        outcomes.set(name, { name, status: "resumed", findings: [] });
        return;
      }
      const { fn, usesBuiltInSpanName } = resolveExpert(name, deps);
      if (!fn) {
        const err = new Error(`unknown expert: ${name}`);
        deps.log?.("expert", `${name} skipped: no function in pool`, {
          expert: name,
        });
        outcomes.set(name, { name, status: "missing", err, findings: [] });
        completedSet.add(name);
        freshCompleted.add(name);
        // Snapshot the skip so a retry doesn't re-attempt a
        // known-missing expert.
        await queueSnapshot();
        return;
      }
      deps.log?.("expert", "starting", {
        expert: name,
        snapshotCompleted: snapshot.completed.length,
      });
      const expertSpan = startEventSpan(
        deps.runEvents,
        "expert",
        expertEventName(name, usesBuiltInSpanName),
      );
      let expertFinished = false;
      try {
        // BOOP-455: the ceiling for this call — what the run's
        // remaining budget covers. Recomputed per call, not per
        // panel: a wave that starts early still has the whole
        // budget ahead of it, and a wave that starts late is
        // bounded by what is left.
        const remaining = budgetRemainingMs();
        if (remaining < MIN_CALL_CEILING_MS) {
          // Not dispatched: the budget is spent. The name is
          // recorded as failed so the coverage gap names it (the
          // narrator's TL;DR says which lens was skipped) and the
          // resume tooling re-runs it in a later attempt. It is
          // not a failure of the lens: nothing was asked of it.
          const err = new Error(
            "the run's wall-clock budget was spent before this expert started",
          );
          deps.log?.("expert", "not dispatched: the run budget is spent", {
            expert: name,
            remainingMs: Math.max(0, Math.round(remaining)),
          });
          outcomes.set(name, { name, status: "failed", err, findings: [] });
          await queueSnapshot();
          return;
        }
        const callShared: ExpertShared = {
          ...shared,
          callCeilingMs: Math.floor(remaining),
        };
        // BOOP-65: each expert streams to its own
        // streams/<runId>/<expert-name>/ dir. Appended across
        // workflow retries and meta-review refine re-passes so
        // the earlier attempt's partial stream survives.
        const result = await fn(
          ctx,
          withEventContext(withStreamSink(deps, name), expertSpan?.context),
          callShared,
        );
        expertFinished = true;
        expertSpan?.transition("passed");
        // Collect findings + telemetry from this expert's
        // result, then snapshot. Doing the snapshot after
        // EVERY successful expert (not just at the end) is
        // the whole point: a 402-cascade retry picks up where
        // this run left off.
        const res = result as ExpertResult | Finding[];
        const expertFindings = Array.isArray(res)
          ? res
          : Array.isArray((res as ExpertResult).findings)
          ? (res as ExpertResult).findings
          : [];
        // Overrides and third-party fns may return findings without
        // attribution. The expert that produced them is `name` —
        // the same stamp defaultExpert applies to its parsed
        // findings — and the silent-lens signal in the status
        // checklist reads it.
        for (const f of expertFindings) {
          if (f && !f.expert) f.expert = name;
        }
        let telemetry: LensTelemetry | undefined;
        if (!Array.isArray(res) && (res as ExpertResult).telemetry) {
          const t = (res as ExpertResult).telemetry as
            | Partial<LensTelemetry>
            | null;
          if (t) {
            telemetry = {
              lens: name,
              model: t.model ?? "",
              provider: t.provider ?? "",
              inputTokens: t.inputTokens ?? 0,
              outputTokens: t.outputTokens ?? 0,
              reasoningTokens: t.reasoningTokens ?? 0,
              cacheReadTokens: t.cacheReadTokens ?? 0,
              cacheWriteTokens: t.cacheWriteTokens ?? 0,
              costUsd: t.costUsd ?? 0,
              stepCount: t.stepCount ?? 1,
              ...(t.partial === true ? { partial: true } : {}),
              // BOOP-372: the expert's spend belongs to the
              // dispatch stage.
              stage: "dispatch",
            };
          }
        }
        outcomes.set(name, {
          name,
          status: "ok",
          result,
          findings: expertFindings,
          telemetry,
        });
        completedSet.add(name);
        freshCompleted.add(name);
        await queueSnapshot();
        deps.log?.("expert", "completed", {
          expert: name,
          findings: expertFindings.length,
          remaining: panel.length - freshCompleted.size,
        });
      } catch (err) {
        if (!expertFinished) expertSpan?.transition("failed");
        // An expert that already succeeded keeps its outcome. The
        // catch also covers the bookkeeping AFTER the call (the
        // snapshot write, the log line), and overwriting an "ok"
        // outcome there would drop that expert's findings and
        // telemetry from the assembled review while the snapshot
        // still says it completed.
        if (outcomes.get(name)?.status !== "ok") {
          // A failed attempt's spend rides the error callAgent
          // stamped; the row lands in the snapshot's telemetry below
          // so the cost tables see it even when the expert never
          // answered.
          const failedTelemetry = failedLensTelemetry(err, name);
          outcomes.set(name, {
            name,
            status: "failed",
            err,
            findings: [],
            ...(failedTelemetry ? { telemetry: failedTelemetry } : {}),
          });
        }
        // Snapshot the failure too. The name stays out of
        // `completed`, so the dispatch stage's retry re-runs
        // this expert; if the operator wants to skip it they
        // delete the entry from the snapshot by hand.
        await queueSnapshot();
        deps.log?.("expert", "failed", {
          expert: name,
          err: String(err instanceof Error ? err.message : err),
          remaining: panel.length - freshCompleted.size,
        });
      }
    } catch (err) {
      // A failure in the bookkeeping around the expert (the
      // pool, the snapshot queue) must not take the other
      // experts down with it.
      deps.log?.("expert", "dispatch bookkeeping failed", {
        expert: name,
        err: String(err instanceof Error ? err.message : err),
      });
      if (!outcomes.has(name)) {
        outcomes.set(name, { name, status: "failed", err, findings: [] });
      }
    }
  };

  // The pool: at most `concurrency` experts are in flight, and
  // the panel order is the order they start in.
  await runPool(panel, concurrency, runExpert);

  // Assemble in panel order, not completion order, so the review
  // reads the same whichever expert finished first.
  const assembled = buildSnapshot();
  const findings = assembled.findings;
  const failed = assembled.failed;
  // BOOP-69: per-call fresh-work accounting. An expert that
  // "resumed from snapshot" contributed nothing new this call;
  // only fresh executions land in these three.
  const freshRuns: string[] = [];
  const freshFindings: Finding[] = [];
  const freshTelemetry: LensTelemetry[] = [];
  for (const name of panel) {
    const outcome = outcomes.get(name);
    if (!outcome || outcome.status !== "ok") continue;
    freshRuns.push(name);
    freshFindings.push(...outcome.findings);
    if (outcome.telemetry) freshTelemetry.push(outcome.telemetry);
  }

  // Surface failed experts as a structured field rather than
  // throwing. The workflow's dispatch stage logs the list and
  // continues with whatever findings the surviving experts
  // produced — a partial review is better than no review.
  // The dashboard's "expert reliability" panel reads
  // state.failedExperts (mirrored from this return value).
  if (failed.length > 0) {
    const failedSamples = failed.slice(0, 5).map((f) => ({
      name: f.name,
      err: String(f.err instanceof Error ? f.err.message : f.err),
    }));
    // The counts are the panel's, not the snapshot's: the failed
    // list carries the names a PRIOR attempt failed, and those may
    // not be in this panel at all.
    const panelFailed = panel.filter((n) =>
      failed.some((f) => f.name === n),
    ).length;
    deps.log?.("expert", "partial dispatch", {
      succeeded: panel.length - panelFailed,
      failed: panelFailed,
      samples: failedSamples,
    });
  }
  return {
    findings,
    lensTelemetry: assembled.lensTelemetry,
    failed: failed.map((f) => ({ name: f.name, err: f.err })),
    freshRuns,
    freshFindings,
    freshTelemetry,
  };
}

// --- Dispatch snapshot --------------------------------------------------
//
// The snapshot lets the multi-expert dispatch survive a crash
// (K8s Job eviction, OOM, OpenRouter in-flight budget cascade).
// After each expert completes — success or failure — the runner
// appends the result here. On retry, runExperts reads this file
// and skips experts whose names appear in `completed`. The
// workflow gates the orchestrator's "expert reliability" panel
// off `state.failedExperts`, which is already populated from
// the snapshot's `failed` list.

export type DispatchSnapshot = {
  // Names of experts that have completed (success or
  // failure). Drives the "skip on retry" check.
  completed: string[];
  // Findings posted by completed experts. Carried forward
  // through retries so the final review isn't missing the
  // ones that ran before the crash.
  findings: Finding[];
  // Findings partitioned by expert name. Lets the resume
  // path reconstruct per-expert results without
  // re-filtering the flat list (which would silently
  // re-attribute findings without `f.expert`). Kept
  // alongside `findings` for backward compatibility.
  findingsByExpert?: NullProtoDict<Finding[]>;
  // Per-expert cost rows. Same forward-compat as findings.
  lensTelemetry: LensTelemetry[];
  // Per-expert failures. Reshaped into the runExperts return
  // value on retry.
  failed: Array<{ name: string; err: unknown }>;
};

async function readDispatchSnapshot(deps: Deps): Promise<DispatchSnapshot> {
  const path = deps.dispatchSnapshotPath;
  if (!path) return emptySnapshot();
  try {
    const raw = await deps.fs.readFile(path, "utf8");
    if (typeof raw !== "string") return emptySnapshot();
    const parsed = JSON.parse(raw) as Partial<DispatchSnapshot>;
    const findingsByExpert: NullProtoDict<Finding[]> = newNullProtoDict();
    if (parsed.findingsByExpert && typeof parsed.findingsByExpert === "object") {
      for (const [k, v] of Object.entries(parsed.findingsByExpert)) {
        if (Array.isArray(v)) findingsByExpert[k] = v as Finding[];
      }
    }
    return {
      completed: Array.isArray(parsed.completed) ? parsed.completed.filter((s) => typeof s === "string") : [],
      findings: Array.isArray(parsed.findings) ? parsed.findings as Finding[] : [],
      findingsByExpert,
      lensTelemetry: Array.isArray(parsed.lensTelemetry) ? parsed.lensTelemetry as LensTelemetry[] : [],
      failed: Array.isArray(parsed.failed) ? parsed.failed : [],
    };
  } catch (err) {
    // Corrupt / missing file → start fresh. Don't crash the
    // run; the snapshot is best-effort.
    //
    // The two cases are different and the log has to tell them
    // apart, as the comment here always claimed to: a MISSING
    // snapshot is the normal first run (or a run whose workdir
    // was wiped), and a CORRUPT one means a prior attempt wrote
    // something unreadable. Only the second is worth an error
    // line — a missing file used to put a red line in the middle
    // of every first run's log.
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT") {
      deps.log?.("expert", "no prior expert snapshot; starting fresh", { path });
    } else {
      deps.log?.("expert", "expert snapshot unreadable; starting fresh", {
        path,
        err: String(err instanceof Error ? err.message : err),
      });
    }
    return emptySnapshot();
  }
}

async function writeDispatchSnapshot(deps: Deps, snapshot: DispatchSnapshot): Promise<void> {
  const path = deps.dispatchSnapshotPath;
  if (!path) return;
  try {
    // Errors don't survive JSON.stringify (message/stack are
    // non-enumerable → the file records `err: {}` and the
    // retry-triage reads back "[object Object]"). Replacer
    // flattens every Error in the snapshot via
    // serializeExpertFailure (BOOP-63) so the full SDK
    // structured detail — statusCode, body, contentType,
    // raw, durationMs, retryAfterMs — survives to disk.
    // A retried run sees the same shape it would have seen
    // on the fresh attempt, so triage stays consistent.
    await deps.fs.writeFile(
      path,
      JSON.stringify(snapshot, (_k, v) => {
        if (v instanceof Error) return serializeExpertFailure("(snapshot)", v).error;
        return v;
      }),
      { mode: 0o600 },
    );
  } catch (err) {
    // A failed snapshot write must not abort the dispatch.
    // The log line is enough — an operator can re-run if
    // the retry machinery loses context.
    deps.log?.("expert", "snapshot write failed", {
      path,
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

function emptySnapshot(): DispatchSnapshot {
  return {
    completed: [],
    findings: [],
    findingsByExpert: newNullProtoDict(),
    lensTelemetry: [],
    failed: [],
  };
}

export const defaultMetaReview: MetaReviewFn = async (
  _findings,
  _classification,
  _ctx,
  _deps,
) => {
  return { reDispatch: [] };
};

export function mergeByExpert(
  original: Finding[],
  replacement: Finding[],
  droppedExperts: Set<string> | null = null,
): Finding[] {
  const reDispatchedExperts =
    droppedExperts ||
    new Set((replacement || []).map((f) => f.expert).filter(Boolean) as string[]);
  const kept = (original || []).filter(
    (f) => !f || !f.expert || !reDispatchedExperts.has(f.expert),
  );
  const all = [...kept, ...(replacement || [])];
  return gather(all);
}

export function gather(findings: Finding[] | null | undefined): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const f of findings || []) {
    if (!f || !f.id) continue;
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

export async function defaultNarrate(
  findings: Finding[],
  _ctx: Ctx,
  _deps: Deps,
): Promise<Review> {
  const expertNames = [...new Set((findings || []).map((f) => f.expert))];
  const summary = expertNames.length
    ? `## TL;DR\n\nBoop's multi-expert review consulted ${expertNames.join(", ")}.\n\n_Stub narrative; the real narrator LLM call lands in a follow-up._`
    : "## TL;DR\n\nNo expert findings to narrate.";
  const inlineComments = (findings || [])
    .filter((f) => f && f.path && Number.isInteger(f.line))
    .map((f) => ({
      path: f.path as string,
      line: f.line as number,
      body: `[${f.expert}] ${f.body}`,
    }));
  return {
    summary,
    inlineComments,
    confidence: expertNames.length > 0 ? "medium" : "low",
    parseError: null,
    telemetry: null,
  };
}

// QUB-130 placeholder summary when the multi-expert dispatch
// produced zero findings. The honest shape depends on
// whether every expert failed (audit couldn't cover the
// diff — confidence must be `low` so the author doesn't
// think the change was approved) or whether the experts
// ran successfully and found nothing to flag (a real
// approval — confidence stays `high`). Mixing the two
// produced the boop-214-v2-4 incident: experts timed out
// after 5min, the placeholder posted with confidence
// `high` and the body said "No blocking issues found,"
// which an author scanning the PR read as an approval.
//
// The placeholder reads `failedExperts` from the deps so
// the failure case surfaces. The orchestrator passes
// `state.failedExperts` through deps before the narrate
// sub-stage fires (workflow.ts:934).
//
// The clean-approval body ships lint-clean for the same reason the
// partial-failure body does: the runner lints its own drafts, and
// the polisher cannot fix a table cell. A semicolon in the TL;DR or
// an em dash in the table row put every "no findings" review at
// drift the loop could never clear, and the loop spent a polisher
// call proving it.
const PLACEHOLDER_NARRATE_SUMMARY = [
  "## TL;DR",
  "",
  "No blocking issues found. The diff is small and well-scoped. The multi-expert review did not flag anything actionable.",
  "",
  "## Findings",
  "",
  "| Severity | Location | Issue |",
  "|----------|----------|-------|",
  "| n/a | n/a | No issues flagged. |",
  "",
  "## What this PR does well",
  "",
  "- The change is focused and minimal.",
  "- The code follows the existing project conventions.",
].join("\n");

// A failure reason is upstream text, not prose the runner wrote.
// Rendered as plain text it carried the hard rules with it: a
// semicolon or an em dash inside an error message put every
// partial-failure review back at drift the polisher could not
// clear, which is the same plateau the placeholder itself was fixed
// for. A code span is how the linter marks text that is not prose
// (`proseLines` masks it), so the exact message survives and the
// rules skip it. Backticks are stripped and the whitespace is
// collapsed so the span cannot be broken from the inside.
//
// A missing reason renders as `(unknown)`, so the caller does not
// have to know the fallback.
const failureReason = (reason: string | undefined): string => {
  const literal = (reason ?? "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return literal ? `\`${literal}\`` : "`(unknown)`";
};

// PARTIAL_FAILURE_NARRATE_SUMMARY is the variant used when
// `state.failedExperts` is non-empty. The body explicitly
// names the experts that failed so an author scanning
// the PR sees "the audit didn't actually run on your
// change" rather than "the audit approved your change."
// Confidence is `low` regardless of tier mix (the QUB-1
// contract).
const PARTIAL_FAILURE_NARRATE_SUMMARY = (
  failedExpertNames: string[],
  failedReasons: string[],
): string => {
  const expertList = failedExpertNames
    .map((n, i) => `- \`${n}\`: ${failureReason(failedReasons[i])}`)
    .join("\n");
  return [
    "## TL;DR",
    "",
    // The runner lints its own drafts, and the polisher cannot fix
    // a table cell — so the placeholder ships lint-clean. A
    // semicolon here or an em dash in the table row put every
    // partial-failure review at two drift it could never clear, and
    // the loop spent a polisher call proving it. The failure reason
    // is data, not prose, so it is rendered as a code span: the
    // linter skips it and the author still reads the message.
    "The multi-expert review could not run to completion. The dispatched experts failed before producing findings. This is not an approval.",
    "",
    "## Audit status",
    "",
    `${expertList}`,
    "",
    "## Findings",
    "",
    "| Severity | Location | Issue |",
    "|----------|----------|-------|",
    "| n/a | n/a | None. Expert dispatch failed before any review. |",
    "",
    "## Recommended next step",
    "",
    "- Re-trigger with `@BoopPr review` once the upstream model is healthy, or",
    "- Pin a different expert model via `BOOP_AGENT_EXPERT_<NAME>_MODEL` if a single expert is the failure mode.",
  ].join("\n");
};

// MECHANICAL_GATE_NARRATE_SUMMARY is the variant used when the empty
// panel came from the BOOP-94 mechanical gate (#1136), not from failed
// experts. The gate skips the panel on purpose, so the expert-failure
// narrative and its advice would both be wrong: no model was involved,
// and re-triggering or pinning a model cannot clear the gate. The body
// keeps the not-an-approval shape and the recorded reason, and its
// advice names the gate.
const MECHANICAL_GATE_NARRATE_SUMMARY = (
  failedExpertNames: string[],
  failedReasons: string[],
): string => {
  const expertList = failedExpertNames
    .map((n, i) => `- \`${n}\`: ${failureReason(failedReasons[i])}`)
    .join("\n");
  return [
    "## TL;DR",
    "",
    "The expert panel did not run. The mechanical gate classified this change as a lockfile, generated code, or a version bump, so the review is the walkthrough alone. This is not an approval.",
    "",
    "## Audit status",
    "",
    `${expertList}`,
    "",
    "## Findings",
    "",
    "| Severity | Location | Issue |",
    "|----------|----------|-------|",
    "| n/a | n/a | None. The mechanical gate skipped the expert panel. |",
    "",
    "## Recommended next step",
    "",
    "- Read the walkthrough and the diff as usual. The mechanical gate decided this change needs no expert panel.",
    "- If you think this change needs an expert review, say so on the pull request. A maintainer can turn the mechanical gate off (`BOOP_DECISION_BOT_BUMP=0`) and ask for a new review.",
  ].join("\n");
};

// PARTIAL_GATE_NARRATE_SUMMARY is the variant for BOOP-1671's narrowed
// panel: the mechanical gate suppressed the non-security lenses, but the
// security-capable lenses DID run. Saying "the expert panel did not run"
// or "the review is the walkthrough alone" would be false; saying "not an
// approval" and naming the narrowed coverage keeps the audit honest.
const PARTIAL_GATE_NARRATE_SUMMARY = (
  failedExpertNames: string[],
  failedReasons: string[],
): string => {
  const expertList = failedExpertNames
    .map((n, i) => `- \`${n}\`: ${failureReason(failedReasons[i])}`)
    .join("\n");
  return [
    "## TL;DR",
    "",
    "The mechanical gate narrowed the expert panel to the security-capable lenses. The rest of the panel did not run. This is not an approval.",
    "",
    "## Audit status",
    "",
    `${expertList}`,
    "",
    "## Findings",
    "",
    "| Severity | Location | Issue |",
    "|----------|----------|-------|",
    "| n/a | n/a | None. Only the security-capable lenses ran. The mechanical gate skipped the rest of the panel. |",
    "",
    "## Recommended next step",
    "",
    "- Read the security-capable lenses' findings and the walkthrough as usual. The rest of the panel was skipped because the diff touches a security-relevant path.",
    "- If this change needs the full panel, say so on the pull request. A maintainer can turn the mechanical gate off (`BOOP_DECISION_BOT_BUMP=0`) and ask for a new review.",
  ].join("\n");
};

export function placeholderNarrate(
  findings: Finding[],
  _walkthrough: string,
  _walkthroughIsPlaceholder: boolean,
  _ctx: Ctx,
  deps: Deps,
): Review {
  // The placeholderNarrate summary depends on whether every
  // dispatched expert ran successfully. The narrate sub-stage
  // (workflow.ts:934) threads `state.failedExperts` onto
  // `deps` before this function fires. Empty array when
  // every expert ran successfully and simply reported no
  // findings; non-empty when the audit didn't actually run.
  void findings;
  const failed = (deps as { failedExperts?: Array<{ name: string; err: unknown }> })
    .failedExperts;
  if (Array.isArray(failed) && failed.length > 0) {
    const names = failed.map((f) => f?.name || "(unnamed)");
    const reasons = failed.map((f) =>
      String(f?.err instanceof Error ? f.err.message : f?.err ?? "(unknown)").slice(
        0,
        200,
      ),
    );
    // #1136: a mechanical gate skip is a deliberate empty panel, not an
    // expert failure. Its error carries the cause, so the body can tell
    // the author the truth and give advice that can actually clear it.
    const mechanicalGate = failed.some(
      (f) => f?.err instanceof EmptyPanelError && f.err.cause === "mechanical-gate",
    );
    const partialGate = failed.some(
      (f) =>
        f?.err instanceof EmptyPanelError &&
        f.err.cause === "mechanical-gate-partial",
    );
    const summary = mechanicalGate
      ? MECHANICAL_GATE_NARRATE_SUMMARY(names, reasons)
      : partialGate
        ? PARTIAL_GATE_NARRATE_SUMMARY(names, reasons)
        : PARTIAL_FAILURE_NARRATE_SUMMARY(names, reasons);
    return {
      summary,
      inlineComments: [],
      confidence: "low",
      parseError: null,
      telemetry: {
        ...emptyTelemetry(),
        stepCount: 0,
      },
    };
  }
  return {
    summary: PLACEHOLDER_NARRATE_SUMMARY,
    inlineComments: [],
    confidence: "high",
    parseError: null,
    telemetry: {
      ...emptyTelemetry(),
      stepCount: 0,
    },
  };
}

// buildNarratorFailureReview is the durable-review safety
// net for narrator-side failures (HTTP402 in-flight budget
// exhausted, network timeout, model refusal, etc.). The
// boop-214-v2-6 incident: the narrator returned 402 mid-call
// after the experts already produced 4 valid findings. Pre-
// fix, the runner threw, the summary gate rejected the empty
// summary, the inlines stage never ran, and the author
// saw no review. Post-fix: we synthesize a Review from the
// findings so the inlines stage posts them and the summary
// stage posts a body that names the failure mode.
//
// The summary body is a partial-failure variant: it
// surfaces the narrator's error so the author can re-trigger
// or pick a different model, then lists the findings that
// did succeed. confidence is `low` (QUB-1 contract). inline
// comments come from the findings via the same projection
// the experts use (`path`/`line`/`body` triples).
//
// Findings without a path:line can't anchor an inline
// comment on a PR diff, so they stay out of inlineComments
// but their title/body land in the summary via the
// `findingsAsTable` block. The reviewer still gets the
// audit material; we just can't pin it to a specific
// diff line.
export function buildNarratorFailureReview(
  findings: Finding[],
  err: unknown,
  _walkthroughIsPlaceholder: boolean,
  failedExperts: Array<{ name: string; err: unknown }>,
  walkthrough: string,
): Review {
  const errorMessage = String(
    err instanceof Error ? err.message : err ?? "(unknown error)",
  ).slice(0, 500);
  const errorName = err instanceof Error ? err.name : "Error";

  // Project findings into inline comments. Same logic the
  // experts use to produce inline comments from a real
  // LLM response; reused here so a narrator failure and a
  // clean narrator response produce comparable inline
  // sets.
  const inlineComments = (findings || [])
    .filter((f) => f && f.path && Number.isInteger(f.line))
    .map((f) => ({
      path: f.path as string,
      line: f.line as number,
      body: `[${f.expert}] ${f.body}`,
    }));

  // Findings that survived without an inline-anchor (no
  // path:line) land in the summary body so the author still
  // sees them. The table renders severity + title.
  const orphanFindings = findings.filter(
    (f) => !f || !f.path || !Number.isInteger(f.line),
  );

  const summaryLines: string[] = [
    "## TL;DR",
    "",
    "The narrator LLM call failed after the experts produced findings. The findings below are valid; the summary prose could not be generated. This is not an approval — re-trigger once the upstream model is healthy, or pin a different narrator via `BOOP_AGENT_NARRATOR_MODEL`.",
    "",
    // The narrator's error is upstream text, the same shape as the
    // failed experts' reasons below: it ships as a code span, so
    // the linter grades the runner's prose and not the message.
    `**Narrator error** (\`${errorName}\`): ${failureReason(errorMessage)}`,
    "",
  ];
  if (failedExperts.length > 0) {
    summaryLines.push(
      "**Failed experts** (also from this run):",
      "",
      ...failedExperts.map((f) => {
        const reason = String(
          f.err instanceof Error ? f.err.message : f.err ?? "(unknown)",
        ).slice(0, 200);
        return `- \`${f.name || "(unnamed)"}\`: ${failureReason(reason)}`;
      }),
      "",
    );
  }
  summaryLines.push(
    "## Findings",
    "",
    "| Severity | Location | Issue |",
    "|----------|----------|-------|",
    ...findings.map((f) => {
      const id = f.id || "(no id)";
      const sev = f.severity || "info";
      const loc = f.path && Number.isInteger(f.line)
        ? `\`${f.path}:${f.line}\``
        : "(no path:line)";
      const title = (f.title || "").replace(/\|/g, "\\|").slice(0, 120);
      return `| ${id} | ${sev} | ${loc} | ${title} |`;
    }),
    "",
  );
  if (orphanFindings.length > 0) {
    summaryLines.push(
      "## Findings without an inline anchor",
      "",
      "These findings had no path:line so they could not be posted as inline comments. They are listed here for the audit trail:",
      "",
      ...orphanFindings.map((f) => {
        const id = f.id || "(no id)";
        const sev = f.severity || "info";
        const title = (f.title || "").slice(0, 200);
        return `- \`${id}\` (${sev}): ${title}`;
      }),
      "",
    );
  }
  summaryLines.push(
    "## Next step",
    "",
    "- Re-trigger with `@BoopPr review` once the upstream model is healthy, or",
    "- Pin a different narrator via `BOOP_AGENT_NARRATOR_MODEL=<model-id>`.",
    "",
  );
  if (walkthrough) {
    summaryLines.push(
      "## Walkthrough (audit material)",
      "",
      walkthrough.slice(0, 2000),
      "",
    );
  }

  return {
    summary: summaryLines.join("\n"),
    inlineComments,
    confidence: "low",
    parseError: `narrator-sdk-failed: ${errorName}: ${errorMessage.slice(0, 200)}`,
    telemetry: {
      ...emptyTelemetry(),
      stepCount: 0,
    },
  };
}

export const _PLACEHOLDER_NARRATE_SUMMARY = PLACEHOLDER_NARRATE_SUMMARY;
