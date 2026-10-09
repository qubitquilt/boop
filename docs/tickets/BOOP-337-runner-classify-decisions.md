# BOOP-337: runner — classify via the Decisions API  — **LANDED**

## Goal

Replace the classifier's chat-completion-plus-JSON-reply with a
typed decision call, and delete the fuzzy matchers that exist
only to clean up its output.

## Background

`defaultClassify` (`classify.ts:205`) asks for "ONE LINE OF JSON
with two keys" — a PR type and a ranked skill list — then parses
it through four layers:

- `parseClassifyReply` (`:150`) — a `/{[\s\S]*}/` regex, then
  `JSON.parse`, then a bare-word fallback.
- `normalizeClassification` (`:528`) — a fuzzy keyword table
  over seven PR types.
- `normalizeRanked` (`:117`) and `snapExpertName` (`:130`) — a
  second fuzzy matcher over 28 skill names.

Each fuzzy layer is a silent-routing-failure surface: a skill
name that snaps to the wrong entry dispatches the wrong expert
and the run posts a review that never looked at the right lens.

Confidence is a guess about how literally the model matched the
prompt (`verbatim ? "high" : "medium"`, `:261`).

The 30s timeout and the `reasoning:{effort:"low"}` note at
`:239-241` exist for one reason: a chat model spent the whole
budget on thinking tokens for a 500-token prompt. On 2026-09-08
classify aborted at 30s, fell back to `unknown`, and the review
collapsed to the light expert panel.

A decision call cannot do that. It has no thinking tokens to
spend and no string to fail to parse.

## Scope

1. **State** — build from the existing `DiffFingerprint`
   (`classify.ts:280`) as a structured object,
   `{title, files, shortstat}`, not a flattened string, so the
   questions can address `` `files` `` directly.

2. **One request, two questions:**

   - `pr_type` — `choice` over the seven `PR_TYPES` (`:52`).
     Each criterion description is lifted verbatim from the
     prose the prompt already carries (`:477-488`), so the
     vocabulary does not drift between this ticket and the one
     that may later reintroduce a prompt.
   - `skills` — `choice` over the 28 `SKILL_NAMES`
     (`experts/registry.ts:126`), criteria built from
     `SKILLS[name].description`. Those are the same strings
     `buildClassifyPrompt` renders into its menu today
     (`:464-467`), so the skill catalog stays the single
     source of truth.

   Take the top three by returned `probabilities`. The full
   distribution arrives with the answer; there is no ranked list
   to parse and no fuzzy snap.

3. **Confidence** — map `answers.pr_type.confidence` onto the
   existing `high|medium|low` field using the `policy.ts`
   threshold. `type === "unknown"` keeps `degraded: true`,
   which is what `workflow.ts:2014` reads to add the coverage
   gap and cap the confidence badge. The downstream contract is
   unchanged.

4. **Fail-forward** — any error, a missing answer, or
   `confidence < minConfidence` takes today's exact path:
   `{type: "unknown", confidence: "low", degraded: true}` with
   one log line (`:215-252`).

5. **Untouched upstream** — the `git diff` fingerprint read and
   the merge-base deepening fixup (`ensureMergeBase`, `:315`)
   run before any decision call and keep their current
   behaviour, including the `git diff --shortstat` non-fatal
   path (`:445`).

6. **Delete** `parseClassifyReply`, `normalizeRanked`,
   `snapExpertName`, `normalizeClassification`, the verbatim
   heuristic, and `buildClassifyPrompt` — the prompt moves into
   the criteria descriptions. Any remaining caller of those
   exports is a compile error, not a silent behaviour change.
   `PR_TYPES`, `PR_TYPE_DEFAULT_POOLS`, and
   `defaultRankedForType` stay exported; the registry test that
   asserts every pool entry exists in `SKILL_NAMES` keeps
   passing unchanged.

7. **Tests** — extend `classify.test.ts`. Keep every existing
   fallback assertion and add the decision-path twin beside it.

## Non-goals

- Changing `PR_TYPES`, `PR_TYPE_DEFAULT_POOLS`, the
  type-to-experts mapping, or the merge-base fixup.
- Tenant `BOOP_DEFAULT_SKILL_SET_JSON`, which replaces the
  classifier's pick wholesale (`workflow.ts:1213-1259`).
- Moving the classifier onto `BOOP_AGENT_CLASSIFIER_MODEL` —
  still `ctx.openrouterModel`'s job for routing purposes, and
  the decision path does not go through `agents_config.ts` at
  all.

## Acceptance

- A fake `deps.decide` answering `pr_type: {choice: "bug-fix",
  confidence: 0.82}` and a `skills` probability map yields
  `type: "bug-fix"` and the top three skills in descending
  probability order.
- A `skills` answer with no `probabilities` field falls back to
  `defaultRankedForType(type)` (`:76`), never to a partial or
  guessed list.
- `deps.decide` throwing: `{type: "unknown", confidence:
  "low", degraded: true}` and exactly one log line.
- `confidence: 0.2` under the policy threshold: the same
  unknown fallback, logged as a low-confidence answer rather
  than an error.
- `pr_type: "unknown"` at high confidence: `degraded: true`.
- The 200-file cap (`CLASSIFY_MAX_FILE_NAMES`, `:181`) still
  truncates the state.
- No fuzzy name snap remains: a hypothetical
  `"regressionhunter"` answer cannot reach `pickExperts`,
  because the answer is a key into `SKILL_NAMES` by
  construction.
- `pnpm --filter boop-runner test` and `pnpm typecheck` green.

## Related

- BOOP-336 (the client this calls).
- BOOP-292 (tier quota — `dispatchCeiling` still wins over the
  classifier's pick).

## Depends on

- BOOP-336.

## Shipped as

`classify.ts`: `buildClassifyQuestions`, `readPrType`,
`rankSkillsByProbability`, `confidenceFromProbability`,
`defaultRankedForType` kept, and `PR_TYPES` /
`PR_TYPE_DEFAULT_POOLS` unchanged. `parseClassifyReply`,
`normalizeRanked`, `snapExpertName`, `normalizeClassification`,
`buildClassifyPrompt`, `CLASSIFY_TIMEOUT_MS` and
`CLASSIFY_MAX_DIFF_LINES` are gone — the compile errors at their
former callers were the point.

One band changed meaning: `high` used to mean "the model echoed a
PR_TYPES word verbatim", which has no equivalent against a choice
answer. It now means "cleared the policy threshold and ≥0.85". A
0.82 answer reads as `medium`, which is honest.
