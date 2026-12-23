import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  statusStageFor,
  checklistUpdatesForStage,
  checkpointSubStage,
} from "./workflow.ts";
import { affectedTestsMessage } from "./setup.ts";
import { buildAgentTools } from "./tools.ts";
import { selectRuleBindings } from "./rules/rules.ts";
import type { Ctx } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, tokenadeIndexDeps, GIT_SYMBOLS, runStructuralContext, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage } from "./workflow_test_helpers.ts";


// --- macro STAGES table -------------------------------------------------

test("STAGES lists the seven macro stages in order", () => {
  // Pinned by the QUB-89 spike. The seven macro stages are:
  // handshake, fetch, sniff, summary, inlines, fix, cleanup. The
  // `sniff` macro-stage wraps a sub-workflow; `fix` (BOOP-157) is
  // the auto-fix pass, gated on its feature flag. Cleanup runs
  // LAST but must never retire the review this run posted — the
  // exclusions in cleanupStage own that (the #668 regression).
  // Any change to the macro order or identity is a breaking change
  // for the gate (QUB-90), retry (QUB-91), and resume (QUB-92) PRs.
  assert.deepEqual(
    STAGES.map((s) => s.id),
    ["handshake", "fetch", "sniff", "summary", "inlines", "fix", "cleanup"],
  );
});

test("each macro stage has the contract fields QUB-90 depends on", () => {
  for (const stage of STAGES) {
    assert.equal(typeof stage.id, "string", `${stage.id}: id`);
    assert.ok(
      "statusStage" in stage,
      `${stage.id}: statusStage must be present (null is allowed for silent stages)`,
    );
    assert.equal(typeof stage.description, "string", `${stage.id}: description`);
    assert.equal(typeof stage.input, "string", `${stage.id}: input`);
    assert.equal(typeof stage.output, "string", `${stage.id}: output`);
    assert.equal(typeof stage.idempotent, "boolean", `${stage.id}: idempotent`);
    assert.equal(typeof stage.run, "function", `${stage.id}: run`);
  }
});

test("status stage labels match the user-visible surface (QUB-93)", () => {
  // The status thread on the PR is pinned. Adding a new label
  // would be a user-visible change that needs a follow-up
  // ticket. The current surface is:
  //   - handshake -> "auth"     (🤝 paw-shaken in)
  //   - fetch     -> "clone"    (🥎 fetched)
  //   - sniff     -> "review"   (👃 sniffing)
  //   - summary   -> null       (silent — done is posted after)
  //   - inlines   -> null       (silent — done is posted after)
  //   - fix       -> null       (silent — BOOP-157: no new status
  //                              emoji in v1; the STATUS contract
  //                              between receiver and runner stays
  //                              untouched)
  //   - cleanup   -> null       (silent — runs on re-review)
  assert.equal(statusStageFor("handshake"), "auth");
  assert.equal(statusStageFor("fetch"), "clone");
  assert.equal(statusStageFor("sniff"), "review");
  assert.equal(statusStageFor("summary"), null);
  assert.equal(statusStageFor("inlines"), null);
  assert.equal(statusStageFor("fix"), null);
  assert.equal(statusStageFor("cleanup"), null);
  // Unknown id -> null (safe default for future stages).
  assert.equal(statusStageFor("nope"), null);
});

// --- sub-workflow --------------------------------------------------------

test("REVIEW_SUB_STAGES is the review sub-workflow (walkthrough, classify, prior-adjudications, dispatch, gather, obligations, static-analysis, kill-filter, pre-existing-gate, prior-findings, meta-review, narrate, ste-lint-mechanical, ste-lint-polisher)", () => {
  // Pinned by QUB-96 + multi-expert + STE polish. The
  // sub-workflow is structurally present. Today the list has
  // nineteen sub-stages named here (thirty-two total):
  //   - checkpoint (BOOP-301): fail-closed re-review scope gate.
  //   - select (BOOP-297): deterministic file selection before any
  //     LLM call; records per-file decisions and renders the scope
  //     block. Fail-soft — an empty selection leaves the diff whole.
  //   - pr-narrative (BOOP-PR-META): load or author the PR
  //     grounding narrative from the PR's meta dir; reuse
  //     verbatim when the head SHA is unchanged. No-op in
  //     production (ctx.prMetaDir unset).
  //   - walkthrough: independent LLM call that produces
  //     a human-readable summary of the PR; every expert
  //     consumes it as shared context.
  //   - code-graph (BOOP-108): render structural context
  //     (callers / callees / blast radius) for the changed
  //     symbols from the CodeGraph index. Flag-gated; a repo
  //     with no index logs its skip and continues without
  //     structural context.
  //   - prior-adjudications (BOOP-68): classify the prior run's
  //     findings BEFORE the review runs so the panel cites
  //     settled ground instead of re-deriving it; the narrator's
  //     triage reads the same state.
  //   - survey (BOOP-1371): name the contracts the change touches
  //   - assignment (BOOP-1372): one concern bundle per contract
  //   - plan (BOOP-1373): every changed range in exactly one packet
  //   - packet-dispatch (BOOP-1374): the packets answer their own
  //     questions; without a plan the chunk partition and the skill
  //     dispatch run instead (the fail-open path)
  //   - orchestrator (BOOP-1375): adjudicate the packets' answers
  //   - gather (QUB-95): de-dupe the findings
  //   - kill-filter (QUB-146): mechanical pre-narrate gate
  //     that drops orphan / underweight / duplicate findings
  //   - pre-existing-gate (BOOP-471): mechanical demote of
  //     findings whose flagged code is present unchanged at the
  //     base commit — labeled in the summary's pre-existing
  //     section, never a silent drop; fail-soft. The demoted
  //     finding stays a kept finding, so the bench findings file
  //     still carries it (the maintainer's 2026-11-03 decision;
  //     PR #832) — there is no bench switch.
  //   - prior-findings: the BOOP-318 addressed-signal half —
  //     deprioritize findings from lenses the tenant repeatedly
  //     left unaddressed (classification moved to
  //     prior-adjudications, which runs before dispatch).
  //   - meta-review (QUB-96): bounded re-pass of stuck-out
  //     expert findings
  //   - adversary (BOOP-317): independent skeptical pass after
  //     meta-review; drops/downgrades with a recorded reason.
  //   - adversary-traps (BOOP-380): the pass's additive half — generates
  //     at most TRAPS_MAX_FINDINGS hidden-trap findings, deduped against
  //     the kept findings and re-gated through the kill filter.
  //   - narrate (QUB-95): produce the cohesive summary +
  //     inline comments
  //   - ste-lint-mechanical: deterministic lint, records
  //     drift count for the polisher + dashboard.
  //   - ste-lint-polisher: adaptive LLM loop that rewrites
  //     drift until the threshold is met (or the loop
  //     plateaus / exhausts the iteration budget).
  //   - reflection (BOOP-299): the end-of-run turn that edits
  //     the repository's learnings document in place.
  //   - mined-rules (BOOP-324): the tenant's approved mined rules,
  //     as a lens block for the experts and the narrator.
  //   - risk-areas (BOOP-326): known bug locations overlapping the
  //     changed lines, as a lens block.
  //   - relevance-provenance (BOOP-325): the team's prior verdict
  //     per finding, read BEFORE meta-review because the validator
  //     is the consumer.
  //   - mined-rules-miner / record-provenance / record-risk-areas:
  //     the end-of-run writers for the three Wave 4 features.
  assert.deepEqual(
    REVIEW_SUB_STAGES.map((s) => s.id),
    [
      "checkpoint",
      "context-gathering",
      "scope",
      "select",
      "repo-context",
      "ci-artifact",
      "rules",
      "pr-narrative",
      "walkthrough",
      "code-graph",
      "learnings",
      "mined-rules",
      "risk-areas",
      "prior-adjudications",
      "survey",
      "assignment",
      "plan",
      "packet-dispatch",
      "orchestrator",
      "gather",
      "obligations",
      "static-analysis",
      "kill-filter",
      "pre-existing-gate",
      "prior-findings",
      "relevance-provenance",
      "meta-review",
      "adversary",
      "adversary-traps",
      "narrate",
      "ste-lint-mechanical",
      "ste-lint-polisher",
      "reflection",
      "mined-rules-miner",
      "record-provenance",
      "record-risk-areas",
    ],
  );
});
