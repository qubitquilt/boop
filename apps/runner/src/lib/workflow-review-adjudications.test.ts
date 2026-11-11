import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
  checklistStartUpdatesForStage,
  ctxWithAdjudications,
  priorAdjudicationsSubStage,
  adversaryTrapsSubStage,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
} from "./workflow.ts";
import { applyVerdicts } from "./validate.ts";
import { SKILL_NAMES, configureResolvedSkills } from "./experts/registry.ts";
import { parseReviewOutput, isPermanent402 } from "./openrouter.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";
import { statusPostCall, recordingDeps, fakeOctokit, fakeCtx, fakeReview, testGapFinding, canon5Findings, canon5Telemetry, prNarrativeDeps, PRIOR_SUMMARY_OK, runFraming, FIX_STAGE, runNarrateFixture, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, assertRowsJoinFindings, runNarrateStage } from "./workflow_test_helpers.ts";

// BOOP-293: the OpenRouter key arrives as a mounted file and
// nothing else. The receiver picks which file — the tenant's
// BYOK Secret or the platform one — and BOOP_OPENROUTER_API_KEY_PATH
// is the pointer. A BOOP_OPENROUTER_API_KEY env shortcut used to
// win over the file; it is gone, because a plaintext key in the
// Job spec is stored unencrypted in etcd.
//
// Setting it here is the point: the handshake must ignore it and
// read the mount, so a receiver that regressed to the env shape
// would fail loudly here rather than quietly use the platform key.

// BOOP-68 moved the classification into the prior-adjudications
// stage (before dispatch); these tests drive it through the full
// sub-workflow, so the stage tag in the log assertions is
// "prior-adjudications".

test("prior-adjudications sub-stage seeds from the local run index on a local first review", async () => {
  // A local review runs with reviewNumber=1 (the pre-fix skip
  // condition) but HAS a per-PR meta dir. The sub-stage must
  // seed from the previous run's findings ledger instead of
  // skipping — this is the exact shape of the 2026-09-16 retro
  // (four local reviews of PR #233, all "first review").
  const os = await import("node:os");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const prDir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-wf-prior-"));
  const metaDir = path.join(prDir, "meta");
  const priorSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  await fs.mkdir(metaDir, { recursive: true });
  await fs.writeFile(
    path.join(metaDir, "runs.jsonl"),
    JSON.stringify({
      reviewId: "prior-run-uuid",
      headSha: priorSha,
      startedAt: "2026-09-16T14:11:11.061Z",
      parseFailed: false,
    }) + "\n",
  );
  const outDir = path.join(prDir, priorSha, "output");
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(
    path.join(outDir, "findings.json"),
    JSON.stringify({
      posted: [
        {
          id: "coupling-1s-deadline",
          expert: "cross-module-coupling",
          severity: "follow-up",
          title: "1s deadline is an implicit contract",
          body: "the deadline only holds while ceilings stay low",
          path: "apps/runner/src/lib/openrouter.test.ts",
          line: 91,
        },
      ],
      // BOOP-68: the composition must exercise the non-issue half too
      // — the reader's nonIssues feed is what makes an entry surface
      // as "already verified" in the block the experts receive. If the
      // reader stopped populating nonIssues, the assertion below on
      // the captured ctx fails instead of the suite staying green.
      non_issues: [
        {
          id: "cmc-nonissue-fieldname-pairing",
          expert: "cross-module-coupling",
          severity: "info",
          title: "field-name sync pin holds",
          body: "the pairing is pinned on both sides; verified",
          path: "src/pins.ts",
          line: 12,
          kind: "non-issue",
        },
      ],
      rejected: [],
    }),
  );
  const ctx = {
    ...fakeCtx,
    reviewNumber: 1,
    reviewId: "current-run-uuid",
    prMetaDir: metaDir,
  };
  const deps = recordingDeps({ fs });
  let dispatchCtx: Record<string, unknown> | null = null;
  // No-op the LLM stages around prior-adjudications (same shape as
  // the existing full-pipeline test) so only the seeding
  // behavior is under test. runSteLint is overridden at the
  // overrides seam because deps.fs here is the real fs (needed
  // for the meta-dir read) — the real polisher's system-prompt
  // read would retry with backoff against a missing configSrc
  // and blow the test's 5s budget.
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    // Capture the ctx the experts receive: BOOP-68 classifies the
    // prior findings BEFORE dispatch, so the seeded summary must
    // already be on state by the time dispatch runs (the expert
    // block itself is built from it).
    runExperts: async (
      _names: readonly string[],
      ctx: Record<string, unknown>,
    ) => {
      dispatchCtx = ctx;
      return [];
    },
    gather: (findings) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    narrate: async () => fakeReview(),
    runSteLint: async (review) => ({
      review,
      iterations: 0,
      finalDrift: 0,
      telemetry: [],
    }),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, overrides as never, state as never);
  const summary = state.priorFindingsSummary as
    | { total: number; fixed: number; block: string }
    | undefined;
  assert.ok(summary, "priorFindingsSummary must be populated");
  assert.equal(summary.total, 1);
  // The classifier's mechanical check runs against the fixture
  // repoDir ("/work/repo" from recordingDeps); git fails there,
  // which reads as "file deleted at HEAD" → fixed. The count
  // contract, not the git verdict, is what this test pins.
  assert.equal(summary.fixed, 1);
  assert.match(summary.block, /1 fixed/);
  const seededLog = deps.calls.log.find(
    (l: { stage: string; msg: string }) =>
      l.stage === "prior-adjudications" && l.msg === "seeded from local run index",
  );
  assert.ok(seededLog, "the seeding must be visible in the run log");
  // And the skip line must NOT appear — the pre-fix behavior. The
  // seeding runs in the prior-adjudications stage (BOOP-68 moved the
  // classification ahead of dispatch), so the skip line would carry
  // that stage tag.
  assert.equal(
    deps.calls.log.some(
      (l: { stage: string; msg: string }) =>
        l.stage === "prior-adjudications" && l.msg === "skipped (first review)",
    ),
    false,
  );
  // BOOP-68: the classification runs BEFORE dispatch — the seeded
  // summary must already be on state when the experts are invoked, and
  // the expert prompt builder reads the adjudications block from the
  // ctx dispatch hands it.
  assert.ok(dispatchCtx, "the experts must have been invoked");
  const summaryAtDispatch = state.priorFindingsSummary as
    | { total: number }
    | undefined;
  assert.ok(summaryAtDispatch, "the seeded summary must precede dispatch");
  assert.equal(summaryAtDispatch.total, 1);
  const captured = dispatchCtx as { priorAdjudicationsBlock?: string };
  const seededBlock = String(captured.priorAdjudicationsBlock || "");
  assert.match(
    seededBlock,
    /coupling-1s-deadline/,
    "dispatch must hand the experts a ctx carrying the prior adjudications block",
  );
  // The non-issue half renders with its already-verified marker, and
  // it stays OUT of the defect triage the narrator reads: the
  // summary's total counts defect rows only.
  assert.match(seededBlock, /cmc-nonissue-fieldname-pairing · already verified/);
  const triage = state.priorFindingsSummary as { total: number };
  assert.equal(triage.total, 1, "non-issue rows must not enter the narrator's triage counts");
});

test("dispatch applies the tenant default skill set + custom skills", async () => {
  // BOOP-30 (2026-09-16 review, B1): the tenant's configured
  // default skill set IS the panel (it replaces the classifier
  // pick); custom tenant skills join after it. Unknown names are
  // dropped with an errlog, and with no configured set the
  // classifier panel applies unchanged.
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["classifier-pick"],
    runExperts: async (names: readonly string[]) => ({
      findings: [],
      lensTelemetry: names.map((lens) => ({ lens })),
      failed: [],
    }),
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    narrate: async () => fakeReview(),
    runSteLint: async (review: unknown) => ({
      review,
      iterations: 0,
      finalDrift: 0,
      telemetry: [],
    }),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides as never, state as never);
  // No tenant docs → the classifier pick, unchanged.
  assert.deepEqual(state.dispatchedExperts, ["classifier-pick"]);

  // With a tenant default set + custom lenses: the set IS the
  // panel (no classifier pick), custom lenses appended.
  const state2: Record<string, unknown> = { openrouterApiKey: "fake" };
  const deps2 = recordingDeps();
  const ctx2 = {
    ...fakeCtx,
    defaultSkillSetJson: '["silent-fallbacks", "not-a-real-skill"]',
    customLenses: { "perf-sniffer": { name: "perf-sniffer", prompt: "check allocation paths" } },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx2, deps2, overrides as never, state2 as never);
  assert.deepEqual(state2.dispatchedExperts, ["silent-fallbacks", "perf-sniffer"]);
  const appliedLog = deps2.calls.log.find(
    (l: { stage: string; msg: string }) => l.msg === "tenant default skill set applied",
  );
  assert.ok(appliedLog, "the tenant set application must be visible in the run log");
  // The unknown requested name is dropped loudly.
  assert.equal(deps2.calls.errlog.some((l: { msg: string }) => l.msg === "unknown skill in tenant default set"), true);
});

// BOOP-341: authored lenses count against the tier quota. Before
// this, every authored lens was appended after pickExperts — the
// step that applies the ceiling — so a Solo tenant (quota 3) who
// authored 10 lenses paid for 13 sequential expert calls per
// review. The panel is now capped as one number, catalog and
// authored together.
test("dispatch caps authored lenses at the tier quota", async () => {
  // A solo-shaped resolution: quota 3, one eligible catalog skill.
  // The catalog skill is in the resolved menu so the classifier
  // pick is real; the three lenses are tenant-authored and are not
  // in SKILLS, which is exactly the bypass this pins.
  configureResolvedSkills(JSON.stringify({
    quota: 3,
    skills: [{ name: SKILL_NAMES[0] }],
  }));
  try {
    const deps = recordingDeps();
    const overrides = {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [SKILL_NAMES[0]],
      runExperts: async (names: readonly string[]) => ({
        findings: [],
        lensTelemetry: names.map((lens) => ({ lens })),
        failed: [],
      }),
      gather: (findings: unknown[]) => findings,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
      runSteLint: async (review: unknown) => ({
        review,
        iterations: 0,
        finalDrift: 0,
        telemetry: [],
      }),
    };
    const state: Record<string, unknown> = { openrouterApiKey: "fake" };
    const ctx = {
      ...fakeCtx,
      customLenses: {
        "lens-a": { name: "lens-a", prompt: "a" },
        "lens-b": { name: "lens-b", prompt: "b" },
        "lens-c": { name: "lens-c", prompt: "c" },
      },
    };
    await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, overrides as never, state as never);
    // One catalog skill + three lenses = four names into a
    // quota-3 panel. Capped, not dispatched.
    assert.equal((state.dispatchedExperts as string[]).length, 3);
    assert.deepEqual(state.dispatchedExperts, [SKILL_NAMES[0], "lens-a", "lens-b"]);
    // The drop is visible: a tenant whose lenses silently stopped
    // running could otherwise only guess why.
    const capped = deps.calls.log.find(
      (l: { msg: string; extra?: Record<string, unknown> }) => l.msg === "panel capped at the tier quota",
    );
    assert.ok(capped, "the cap must be visible in the run log");
    assert.equal(capped.extra?.ceiling, 3);
    assert.deepEqual(capped.extra?.dropped, ["lens-c"]);
  } finally {
    // The registry is module-level mutable state; leave it as found.
    configureResolvedSkills(null);
  }
});

// BOOP-341: the cap is applied after the BOOP-94 complexity
// decision sets the ceiling. A tenant quota always wins inside
// dispatchCeiling, so binding one keeps this a pure quota
// assertion — the ordering is what is under test.
test("dispatch leaves a panel under the ceiling untouched", async () => {
  configureResolvedSkills(JSON.stringify({
    quota: 3,
    skills: [{ name: SKILL_NAMES[0] }],
  }));
  try {
    const deps = recordingDeps();
    const overrides = {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [SKILL_NAMES[0]],
      runExperts: async (names: readonly string[]) => ({
        findings: [],
        lensTelemetry: names.map((lens) => ({ lens })),
        failed: [],
      }),
      gather: (findings: unknown[]) => findings,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
      runSteLint: async (review: unknown) => ({
        review,
        iterations: 0,
        finalDrift: 0,
        telemetry: [],
      }),
    };
    const state: Record<string, unknown> = { openrouterApiKey: "fake" };
    const ctx = {
      ...fakeCtx,
      customLenses: { "lens-a": { name: "lens-a", prompt: "a" } },
    };
    await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, overrides as never, state as never);
    assert.deepEqual(state.dispatchedExperts, [SKILL_NAMES[0], "lens-a"]);
    // No cap log: a panel that fits is not a capped panel.
    assert.equal(
      deps.calls.log.some((l: { msg: string }) => l.msg === "panel capped at the tier quota"),
      false,
    );
  } finally {
    configureResolvedSkills(null);
  }
});

test("dispatchSubStage drops unknown tenant skills with an errlog", async () => {
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["classifier-pick"],
    runExperts: async (names: readonly string[]) => ({
      findings: [],
      lensTelemetry: names.map((lens) => ({ lens })),
      failed: [],
    }),
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    narrate: async () => fakeReview(),
    runSteLint: async (review: unknown) => ({
      review,
      iterations: 0,
      finalDrift: 0,
      telemetry: [],
    }),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  const ctx = {
    ...fakeCtx,
    // "constructor" is inherited from Object.prototype on a plain
    // SKILLS map; it must be dropped as unknown, not dispatched.
    defaultSkillSetJson: '["nope-1", "nope-2", "constructor"]',
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, overrides as never, state as never);
  // Every requested name unknown → the classifier panel applies
  // (a review still runs) and each drop is named loudly.
  assert.deepEqual(state.dispatchedExperts, ["classifier-pick"]);
  assert.equal(
    deps.calls.errlog.filter((l: { msg: string }) => l.msg === "unknown skill in tenant default set").length,
    3,
  );
});

test("prior-adjudications sub-stage still skips cleanly without a meta dir (production shape)", async () => {
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async () => [],
    gather: (findings) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    narrate: async () => fakeReview(),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides as never, state as never);
  assert.equal(
    deps.calls.log.some(
      (l: { stage: string; msg: string }) =>
        l.stage === "prior-adjudications" && l.msg === "skipped (first review)",
    ),
    true,
    "no prMetaDir → the original skip path must be intact",
  );
  const summary = state.priorFindingsSummary as
    | { total: number; block: string }
    | undefined;
  assert.ok(summary, "the skip path still zeroes the summary");
  assert.equal(summary.total, 0);
  assert.equal(summary.block, "");
});

test("the receiver-fed re-review branch hands the experts the adjudication block (BOOP-68)", async () => {
  // The reviewNumber 2 shape: fetchPriorFindings answers from the
  // receiver, classifyPriorFindings runs, and the block must reach
  // the experts' ctx through the same storePriorAdjudications seam
  // the local-seeding path uses. A regression here ships green while
  // production re-reviews silently lose the block.
  const deps = recordingDeps({
    fetchImpl: async (url: string) => {
      if (String(url).includes("prior-findings")) {
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              findings: [
                {
                  id: "receiver-fed-1",
                  path: "src/lib/thing.ts",
                  line: 7,
                  headline: "1s deadline is an implicit contract",
                  rationale: "the deadline only holds while ceilings stay low",
                  severity: "follow-up",
                  lens: "cross-module-coupling",
                },
              ],
              non_issues: [
                {
                  id: "receiver-verified-1",
                  headline: "The contract is pinned",
                  rationale: "Both sides were checked",
                  severity: "info",
                  lens: "api-surface",
                  kind: "non-issue",
                },
              ],
            }),
        };
      }
      // addressed-signal and every other read: the quiet fallback.
      return { status: 404, text: async () => "" };
    },
  });
  let expertCtx: Record<string, unknown> | null = null;
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async (
      _names: readonly string[],
      ctx: Record<string, unknown>,
    ) => {
      expertCtx = ctx;
      return [];
    },
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    narrate: async () => fakeReview(),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    {
      ...fakeCtx,
      reviewNumber: 2,
      dashboardUrl: "https://boop-receiver:8080",
      dashboardToken: "secret",
    },
    deps,
    overrides as never,
    state as never,
  );
  assert.ok(expertCtx, "the experts must have been invoked");
  const block = String(
    (expertCtx as { priorAdjudicationsBlock?: string }).priorAdjudicationsBlock || "",
  );
  assert.match(block, /## Prior adjudications \(from earlier Boop reviews of this PR\)/);
  assert.match(block, /receiver-fed-1/);
  assert.match(block, /receiver-verified-1 · already verified · The contract is pinned — Both sides were checked/);
  assert.equal((state.priorFindingsSummary as { total: number }).total, 1);
  assert.equal((state.priorFindings as unknown[]).length, 1, "non-issues never enter defect classification or POST");
  // The execFile stub answers every git read with an empty file, so
  // the recorded line reads as beyond the file's length — the same
  // stub→"fixed" coupling the local-seeding composition test pins.
  assert.match(block, /· fixed ·/);
});

test("receiver-fed non-issues alone build an expert block without defect triage (BOOP-439)", async () => {
  const deps = recordingDeps({
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({
        findings: [],
        non_issues: [{ id: "N1", kind: "non-issue", headline: "Verified", rationale: "Checked", lens: "api", severity: "info" }],
      }),
    }),
  });
  const state: Record<string, unknown> = {};
  await priorAdjudicationsSubStage(
    { ...fakeCtx, reviewNumber: 2, dashboardUrl: "https://receiver", dashboardToken: "test" },
    deps, {} as never, state as never,
  );
  assert.match(String(state.priorAdjudicationsBlock), /N1 · already verified · Verified — Checked/);
  assert.equal((state.priorFindingsSummary as { total: number }).total, 0);
  assert.deepEqual(state.priorFindings, []);
});

test("ctxWithAdjudications copies the ctx only when a block is present (BOOP-68)", () => {
  // The wrapper every dispatch surface funnels through: a block on
  // state yields a ctx copy carrying it; no block yields the shared
  // ctx untouched (no copy, no field).
  const ctx = { prOwner: "qubitquilt" } as never;
  const withBlock = ctxWithAdjudications(ctx, {
    priorAdjudicationsBlock: "- B1 · fixed · settled",
  } as never);
  assert.notEqual(withBlock, ctx);
  assert.equal(
    (withBlock as { priorAdjudicationsBlock?: string }).priorAdjudicationsBlock,
    "- B1 · fixed · settled",
  );
  const without = ctxWithAdjudications(ctx, {} as never);
  assert.equal(without, ctx, "no block must return the shared ctx untouched");
});

// The narrate-stage half of the BOOP-318 re-apply, driven through the
// sub-workflow so the wiring itself is under test: if narrateSubStage
// stopped calling reapplyAddressedSignal, this test would fail instead
// of staying green. The meta-review re-pass is what "merges" a finding
// after the prior-findings stage has already published its signal —
// exactly the shape the re-apply exists for.
test("the narrate stage re-applies the addressed signal to a finding merged after prior-findings", async () => {
  const deps = recordingDeps({
    // The adversary pass is switchable; keeping it off makes the
    // stage list deterministic without stubbing the skeptical pass.
    env: { OPENROUTER_API_KEY: "test-key", BOOP_ADVERSARY_ENABLED: "0" },
  });
  let expertPass = 0;
  let rePassCtx: Record<string, unknown> | null = null;
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    // Pass 1 dispatches nothing; pass 2 is the meta-review re-pass
    // and merges a follow-up finding from the suppressed lens.
    runExperts: async (names: readonly string[], ctx: Record<string, unknown>) => {
      expertPass += 1;
      if (expertPass === 1) {
        return { findings: [], lensTelemetry: names.map((lens) => ({ lens })), failed: [] };
      }
      // BOOP-68: the re-pass exists to re-ask the experts, so it must
      // hand them the same settled ground the first pass saw.
      rePassCtx = ctx;
      return {
        findings: [
          {
            id: "late",
            expert: "naming-clarity",
            severity: "follow-up",
            title: "late merge",
            body: "merged after the prior-findings stage ran",
            // path:line keeps the kill filter from dropping the
            // finding before the narrate stage ever sees it — an
            // unanchored finding is dropped, not deferred.
            path: "src/late.ts",
            line: 12,
          },
        ],
        lensTelemetry: [],
        failed: [],
      };
    },
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: ["stub-expert"] }),
    narrate: async () => fakeReview(),
  };
  const state: Record<string, unknown> = {
    openrouterApiKey: "fake",
    // Pre-seeded: the prior-findings stage only overwrites
    // state.addressedSignal when its fetch returns a non-empty
    // signal, so a hand-seeded signal survives the stage that would
    // normally publish it.
    addressedSignal: [
      { lens: "naming-clarity", addressed: 1, ignored: 4, suppressed: true },
    ],
    // Hand-seeded the same way (BOOP-68): the re-pass ctx assertion
    // below needs the block on state without seeding a ledger.
    priorAdjudicationsBlock:
      "## Prior adjudications (from earlier Boop reviews of this PR)\n" +
      "\n" +
      "- F2 · still open · seeded ground (src/x.ts:1)",
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides as never, state as never);
  const late = (state.findings as Array<{ id: string; severity: string }>).find(
    (f) => f.id === "late",
  );
  assert.ok(late, "the re-pass merge must have landed the finding");
  assert.equal(
    late.severity,
    "optional",
    "the narrate stage's re-apply must cap the late merge",
  );
  assert.ok(
    deps.calls.log.some(
      (l: { stage: string; msg: string }) =>
        l.stage === "narrate" && l.msg === "re-applied addressed signal after adversary",
    ),
    "the cap must come from the narrate stage's re-apply, not an earlier stage",
  );
  // BOOP-68: the meta-review re-dispatch must carry the prior
  // adjudications block — a re-passed expert re-derives settled
  // ground exactly like a first-pass one would.
  assert.ok(rePassCtx, "the re-pass must have run");
  assert.match(
    String((rePassCtx as { priorAdjudicationsBlock?: string }).priorAdjudicationsBlock || ""),
    /seeded ground/,
    "the meta-review re-dispatch must hand the re-passed experts the block",
  );
});
