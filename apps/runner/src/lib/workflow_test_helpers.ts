// Test-only fixtures. Like the `*.test.ts` files that import them, this
// module stays outside the production typecheck (`tsconfig.json` excludes
// it through the `src/**/*_test_helpers.ts` glob) and is exercised through
// the suites instead. The fixture shapes are deliberately loose — tests
// spread overrides over them — so the drift guard for the seams every
// suite relies on is the runtime assertion in workflow-test-helpers.test.ts,
// not the compiler.
import assert from "node:assert/strict";
import { SKILL_NAMES } from "./experts/registry.ts";
import { loadConfig } from "./config.ts";
import { parseReviewOutput } from "./openrouter.ts";
import { parseNarratorTag } from "./summary_reconcile.ts";
import { REVIEW_SUB_STAGES, STAGES, runSubWorkflow } from "./workflow.ts";
import type { Ctx, Deps, Finding, Stage } from "../types.ts";

/** Render one status post the way the recorded sequence expects it. */
export function statusPostCall(stage: string, detail?: string): string {
  return detail ? `postStatus(${stage}: ${detail})` : `postStatus(${stage})`;
}

// Minimal stub deps for runStages. Each field is recorded so the
// test can assert on the order of operations and the values
// passed. postStatus is captured as a sequence so we can verify
// the surface (auth → clone → review → done, in the order the
// orchestrator in index.ts drives).
export function recordingDeps(overrides = {}) {
  const calls: {
    postStatus: Array<{ stage: string; detail?: string }>;
    log: Array<{ stage: string; msg: string; extra?: unknown }>;
    errlog: Array<{ stage: string; msg: string; extra?: unknown }>;
  } = { postStatus: [], log: [], errlog: [] };
  // Default expert + walkthrough overrides. The real
  // multi-expert sub-workflow makes OpenRouter SDK calls;
  // the workflow tests don't drive those — they only
  // exercise the orchestration. Providing canned
  // overrides here keeps the tests fast and
  // deterministic. Tests that want to assert on the
  // expert / walkthrough bodies pass `overrides` and
  // these defaults are overridden.
  const defaultExpert = async () => ({ findings: [] });
  return {
    calls,
    fs: {
      readFile: async (p: string) => (String(p).includes("github-token") ? "ghs_token" : "fake"),
    },
    jwt: { sign: () => "fake-jwt" },
    fetchImpl: async () => ({ ok: true, json: async () => ({ token: "ghs_token" }), text: async () => "" }),
    log: (stage: string, msg: string, extra?: unknown) => calls.log.push({ stage, msg, extra }),
    errlog: (stage: string, msg: string, extra?: unknown) => calls.errlog.push({ stage, msg, extra }),
    postStatus: async (stage: string, detail?: string) => {
      calls.postStatus.push({ stage, detail });
    },
    paths: { repoDir: "/work/repo" },
    cloneRepo: async () => {},
    setOctokit: () => {},
    getOctokit: () => null,
    execFile: (async () => ({ stdout: "", stderr: "", exitCode: 0 })) as never,
    decide: async () => ({
      answers: {},
      usage: { input_tokens: 0, output_tokens: 0 },
    }),
    callOpenRouter: async (
      _prompt: string,
      callOpts: { stage?: string },
    ) => {
      if (callOpts?.stage === "adversary-traps") {
        return { text: JSON.stringify({ traps: [] }), model: "test-model" };
      }
      throw new Error(`callOpenRouter: no fixture for stage ${callOpts?.stage}`);
    },
    env: { OPENROUTER_API_KEY: "test-key" },
    generateWalkthrough: async () => ({
      walkthrough: "(test fixture walkthrough)",
      telemetry: null,
    }),
    expertOverrides: Object.fromEntries(
      SKILL_NAMES.map((n) => [n, defaultExpert]),
    ),
    runSteLint: async (review: unknown) => ({
      review,
      iterations: 0,
      finalDrift: 0,
      telemetry: [],
    }),
    ...overrides,
  } as unknown as Deps & Record<string, unknown>;
}

// Real-enough Octokit for the summary and inlines stages. Both
// call octokit.rest.issues.createComment / pulls.createReviewComment;
// we record the call so the test can assert on the side effect
// without going through the real Octokit / GitHub.
export function fakeOctokit() {
  const calls: {
    createComment: unknown[];
    createReviewComment: unknown[];
  } = { createComment: [], createReviewComment: [] };
  return {
    calls,
    rest: {
      issues: {
        createComment: async (args: unknown) => {
          calls.createComment.push(args);
          return { data: { id: 1, body: (args as { body?: string }).body } };
        },
      },
      pulls: {
        createReviewComment: async (args: unknown) => {
          calls.createReviewComment.push(args);
          return { data: { id: 1 } };
        },
      },
    },
  };
}

export const fakeCtx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 1,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  githubTokenPath: "/fake/github-token",
  runnerProfile: "review",
  openrouterKeyPath: "/fake/or",
  localReview: false,
  reviewNumber: 1,
  statusCommentId: 111,
  steLintEnabled: true,
  steMaxDrift: 0,
  steMaxIterations: 3,
} as unknown as Ctx;

export const fakeReview = () => ({
  summary: "## TL;DR\nLooks good.",
  inlineComments: [{ path: "src/foo.ts", line: 1, body: "nit" }],
  confidence: "high",
  telemetry: null,
});

// --- BOOP-297: select sub-stage ------------------------------------------
//
// BOOP-358: the select stage no longer derives a range. The scope
// sub-stage resolved the range and the changed-file set, and the
// selection is made about that set. The tests below therefore hand
// the stage a scope instead of a coordinate.

/** A scope over the given range and file set. */
export function scopeOf(range: string, changedFiles: string[]) {
  return { range, changedFiles, crossChecked: false };
}

// --- rules sub-stage (BOOP-305) ------------------------------------------

export const RULE_CATALOG_FILES: Record<string, string> = {
  "typescript.md":
    '---\nlanguage: typescript\nglobs: "*.ts,*.tsx"\n---\n\n# TypeScript Rules\n\n- A cast.\n',
  "go.md": '---\nlanguage: go\nglobs: "*.go"\n---\n\n# Go Rules\n\n- A defer in a loop.\n',
};

export function rulesDeps(overrides = {}) {
  return recordingDeps({
    paths: { repoDir: "/work/repo", configSrc: "/config" },
    fs: {
      readFile: async (p: string) => {
        const name = p.split("/").pop()!;
        const body = RULE_CATALOG_FILES[name];
        if (body === undefined) {
          const e = new Error("ENOENT") as Error & { code?: string };
          e.code = "ENOENT";
          throw e;
        }
        return body;
      },
      readdir: async () => Object.keys(RULE_CATALOG_FILES),
    },
    ...overrides,
  });
}

// --- BOOP-108: code-graph sub-stage --------------------------------------
//
// The stage is optional by construction, which makes its
// failure modes the interesting part: flag off, no index, and no
// resolvable symbol must all leave the prompt byte-identical to
// today. Flag-off and unresolved symbols stay silent; a missing
// index logs one visible skip. A gate returning ok:false here
// would NOT skip — onGateFailure marks the whole run parseFailed.

/** Reads a tool's name out of the SDK's {type,function} wrapper. */
export function toolName(t: { function?: { name?: string } }) {
  return t.function?.name ?? "?";
}

/** Does the narrator prompt name this tool? Used to compare the
 *  advertised list against the registered one. */
export async function promptAdvertises(toolName: string, deps: Record<string, unknown>) {
  const { buildBoopPrompt } = await import("./openrouter.ts");
  const prompt = await buildBoopPrompt(
    {
      ...fakeCtx,
      availableTests: "",
      toolsEnabled: true,
      findings: [],
    },
    {
      fs: { readFile: async () => "skill body\n" },
      execFile: async () => ({ stdout: "" }),
      paths: { configSrc: "/cfg", repoDir: "/work/repo" },
      log: () => {},
      retries: { skill: 1, lens: 1 },
      ...deps,
    },
  );
  return prompt.includes("`" + toolName + "`");
}

/**
 * Deps whose execFile answers `tokenade` and `git`.
 *
 * `present` is the fetch stage's outcome — whether `tokenade index`
 * reached the store — which is what the sub-stage reads, so the value
 * is set directly rather than probed. `symbols` maps `query:<name>`
 * and `impact:<file>` to the CLI's JSON payload.
 */
export function tokenadeIndexDeps({ present = true, symbols = {}, changed = "src/lib/git.ts\n" } = {}) {
  const deps = recordingDeps();
  deps.tokenadeIndexAvailable = present;
  deps.fs = {
    readFile: async () => "fake",
    stat: async () => ({ size: 4096, mtimeMs: 0 }),
  };
  deps.execFile = async (cmd: string, args: string[]) => {
    if (cmd === "git") {
      return { stdout: changed, exitCode: 0 };
    }
    if (cmd !== "tokenade") {
      return { stdout: "", exitCode: 1 };
    }
    const [sub, ...rest] = args;
    if (sub === "index") {
      return {
        stdout: JSON.stringify({ stored: true, files_indexed: 495, symbols: 8497, mode: "full" }),
        exitCode: 0,
      };
    }
    if (sub === "query") {
      const payload = symbols[`query:${rest[0]}`] ?? { count: 0, hits: [], callers: [], callers_total: 0 };
      return { stdout: JSON.stringify(payload), exitCode: 0 };
    }
    if (sub === "impact") {
      const files = rest.filter((a) => !a.startsWith("--")).join(",");
      const payload = symbols[`impact:${files}`] ?? { dependents: [] };
      return { stdout: JSON.stringify(payload), exitCode: 0 };
    }
    return { stdout: "", exitCode: 1 };
  };
  return deps;
}

export const GIT_SYMBOLS = {
  "query:git": {
    count: 1,
    hits: [{ kind: "fn", name: "git", file: "src/lib/git.ts", line: 117 }],
    callers: [{ name: "cloneRepo", file: "src/lib/workflow.ts", line: 10 }],
    callers_total: 1,
    truncated: false,
  },
};

/** Run only the structural sub-stage. */
export async function runStructuralContext(
  ctxOverrides = {},
  depsOverrides = {},
  symbols = GIT_SYMBOLS,
  changed = "src/lib/git.ts\n",
) {
  const deps = tokenadeIndexDeps({ symbols, changed });
  Object.assign(deps, depsOverrides);
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...0123456789abcdef0123456789abcdef01234567",
    ...ctxOverrides,
  };
  const state = {};
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;
  await stage.run(ctx, deps, {}, state);
  return { ctx, state, deps };
}

export function productionRunnerCtx(): Ctx {
  const ctx: Ctx = loadConfig({
    PR_OWNER: "qubitquilt",
    PR_REPO: "boop",
    PR_NUMBER: "627",
    PR_HEAD_SHA: "0123456789abcdef0123456789abcdef01234567",
    PR_BASE_REF: "main",
    BOOP_GITHUB_TOKEN_PATH: "/fake/github-token",
    BOOP_REPO_DIR: "/work/repo",
    BOOP_FEATURE_FLAGS_JSON: JSON.stringify({ code_graph: true }),
  });
  assert.equal(ctx.paths, undefined, "production loadConfig does not build ctx.paths");
  assert.equal(ctx.diffRange, undefined, "the webhook path supplies no caller-pinned range");
  return ctx;
}

// --- BOOP-299: learnings + reflection sub-stages -------------------------
//
// The stage-level contract is the exit criterion: the document is
// injected as a TOC with the body never inlined, and a run that
// changes nothing skips the write.

export const LEARNINGS_DOC = [
  "# Build & test",
  "",
  "- the Go receiver suite needs Postgres at BOOP_TEST_DATABASE_URL",
  "",
  "## TypeScript",
  "",
  "- `bun test src/lib/*.test.ts`",
].join("\n");

/** Run only the `learnings` sub-stage. */
export async function runLearnings(
  ctxOverrides = {},
  fetchBody: unknown = null,
  fsOverrides = {},
  seedFiles: Record<string, string> = {},
) {
  // A real fs seam, because the stage SEEDS the document before
  // dispatch — that seed is the bug this stage was written to avoid,
  // so the fixture has to be able to observe it. Seeded with a STALE
  // copy by default so a test can prove the stage overwrites it.
  const files = new Map<string, string>(Object.entries(seedFiles));
  const dirs: string[] = [];
  const deps = recordingDeps({
    // buildAgentTools needs all three of paths/fs/execFile before it
    // registers anything, so the handoff test can drive a real
    // registered tool rather than a hand-built one.
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    fs: {
      readFile: async (p: string) => files.get(p) ?? "",
      writeFile: async (p: string, body: string) => {
        files.set(p, body);
      },
      mkdir: async (p: string) => {
        dirs.push(p);
      },
      unlink: async () => {},
      rm: async () => {},
      ...fsOverrides,
    },
    fetchImpl: async () => ({
      ok: true,
      status: fetchBody ? 200 : 404,
      text: async () => (fetchBody ? JSON.stringify(fetchBody) : ""),
    }),
  });
  const ctx = {
    ...fakeCtx,
    learningsFile: "/work/.boop/learnings.md",
    dashboardUrl: "https://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-qubitquilt-boop-1-aaaaaaa",
    featureFlags: { learnings: true },
    ...ctxOverrides,
  };
  const state = {};
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "learnings")!;
  await stage.run(ctx, deps, {}, state);
  return { ctx, state, deps, files, dirs };
}

/** Run only the `reflection` sub-stage, recording any POST. */
export async function runReflectionStage(stateOverrides = {}, resultOverrides = {}) {
  const posts: Array<{ url: string; init: unknown }> = [];
  const deps = recordingDeps({
    fetchImpl: async (url: string, init: unknown) => {
      posts.push({ url, init });
      return { status: 204, text: async () => "" };
    },
  });
  const ctx = {
    ...fakeCtx,
    learningsFile: "/work/.boop/learnings.md",
    dashboardUrl: "https://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-qubitquilt-boop-1-aaaaaaa",
  };
  const state = {
    learnings: { body: LEARNINGS_DOC, revision: 4 },
    review: fakeReview(),
    ...stateOverrides,
  };
  // runReflection is an Overrides seam, not a Deps field — the
  // sub-stage reads it off the third argument to stage.run.
  const overrides = {
    runReflection: async () => ({
      ran: true,
      changed: false,
      lines: 8,
      body: "",
      telemetry: null,
      ...resultOverrides,
    }),
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "reflection")!;
  await stage.run(ctx, deps, overrides, state);
  return { posts, deps, state };
}

// --- BOOP-324: the mined-rules-miner stage ------------------------------

/**
 * Run only the `mined-rules-miner` sub-stage.
 *
 * `modelAnswer` is what the miner model returns; `postStatus` /
 * `postBody` is what the receiver answers with. The stage's own
 * log lines are captured so a test can assert on the COUNTS — the
 * operator-facing half of the write outcome.
 */
export async function runMinedRulesMinerStage(
	modelAnswer: string,
	postStatus = 201,
	postBody = "not json",
) {
	const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
	const errs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
	const posts: Array<{ url: string; init: unknown }> = [];
	const deps = recordingDeps({
		fetchImpl: async (url: string, init: unknown) => {
			posts.push({ url, init });
			return { status: postStatus, text: async () => postBody };
		},
		callOpenRouter: async () => ({
			text: modelAnswer,
			durationMs: 10,
			usage: { inputTokens: 1, outputTokens: 1 },
		}),
	});
	// recordingDeps builds the log pair; wrap it so the stage's
	// counts are observable.
	const wrapped = {
		...deps,
		log: (stage: string, msg: string, extra?: Record<string, unknown>) => {
			logs.push({ stage, msg, extra });
			deps.log(stage, msg, extra);
		},
		errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => {
			errs.push({ stage, msg, extra });
			deps.errlog(stage, msg, extra);
		},
	};
	const ctx = {
		...fakeCtx,
		dashboardUrl: "https://boop-receiver:8080",
		dashboardToken: "secret",
		jobName: "boop-qubitquilt-boop-1-aaaaaaa",
		openrouterModel: "some/model",
		featureFlags: { mined_rules: true },
	};
	const state = {
		findings: [
			{
				id: "B-1",
				expert: "correctness",
				severity: "blocking" as const,
				title: "Null deref",
				body: "the pointer is unchecked",
				path: "src/a.ts",
				line: 12,
				validatorVerdict: "confirmed" as const,
			},
		],
	};
	const stage = REVIEW_SUB_STAGES.find((s) => s.id === "mined-rules-miner")!;
	await stage.run(ctx, wrapped, {}, state);
	return { logs, errs, posts, state };
}

/** A sibling test-gap finding, shared by the BOOP-73 cluster tests. */
export function testGapFinding(id: string, path: string, line: number): Finding {
  return {
    id,
    expert: "scenario-walk",
    severity: "follow-up",
    title: "Route registration table has no coverage test",
    body: "The sibling surface's coverage is unverified end to end.",
    path,
    line,
  };
}

/** A minimal stage whose run records the id, for the retrigger tests. */
export function retriggerStage(ran: string[], id: string): Stage {
  return {
    id,
    statusStage: null,
    description: id,
    input: "",
    output: "",
    idempotent: true,
    retryable: false,
    failureMode: "forward",
    gate: async () => ({ ok: true }),
    run: async () => {
      ran.push(id);
    },
  };
}

// --- meta-review refine merge + loop stop (BOOP-69 / BOOP-70) -----------

// The canon#5 replay: three experts, three telemetry rows, one
// revised finding, and a refine re-pass whose every affected
// expert sits in the dispatch snapshot. Shared fixture builder.
export function canon5Findings() {
  return [
    {
      id: "sw-1",
      expert: "scenario-walk",
      severity: "optional",
      title: "Route matrix untested",
      body: "The route registration table has no coverage test today.",
      path: "internal/apiserver/server.go",
      line: 75,
    },
    {
      id: "cm-1",
      expert: "cross-module-coupling",
      severity: "follow-up",
      title: "Cross-tenant path untested",
      body: "The cross-tenant repo access path is not explicitly tested.",
      path: "internal/apiserver/endpoints.go",
      line: 115,
    },
    {
      id: "ci-1",
      expert: "coupled-invariants",
      severity: "follow-up",
      title: "LoadByTags coverage unverified",
      body: "LoadByTags coverage is unverified through the plansvc entry point.",
      path: "internal/rulesvc/rulesvc.go",
      line: 95,
    },
  ];
}

export function canon5Telemetry() {
  const row = (lens: string) => ({
    lens,
    model: "m",
    provider: "p",
    inputTokens: 1,
    outputTokens: 1,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    stepCount: 1,
  });
  return [
    row("scenario-walk"),
    row("cross-module-coupling"),
    row("coupled-invariants"),
  ];
}

// --- BOOP-124: the pr-narrative stage's production source ----

export function prNarrativeDeps(fetchImpl: unknown, over: Record<string, unknown> = {}) {
  return {
    fetchImpl,
    log: () => {},
    errlog: () => {},
    ...over,
  } as never;
}

export const PRIOR_SUMMARY_OK = {
  status: 200,
  text: async () =>
    JSON.stringify({
      summary: {
        head_sha: fakeCtx.prHeadSha,
        verdict: "high",
        narrative: "## Prior narrative\nGrounded.",
        classification: { type: "bug_fix", confidence: "high" },
      },
    }),
};

/**
 * runFraming runs the stage that settles the prompt's marker framing.
 *
 * BOOP-322: the three untrusted blocks are rendered together, with ONE
 * marker pair for the whole prompt, so a body cannot carry another
 * block's marker. The stage that renders them is the last one before
 * any prompt carries all three.
 */
export async function runFraming(ctx: unknown, deps: unknown, state: unknown) {
  await REVIEW_SUB_STAGES.find((s) => s.id === "walkthrough")!.run(
    ctx as never,
    deps as never,
    {
      generateWalkthrough: async () => ({ walkthrough: "wt", telemetry: null }),
    } as never,
    state as never,
  );
}

// --- fix macro-stage (BOOP-157) -----------------------------------------

export const FIX_STAGE = STAGES.find((s) => s.id === "fix")!;

// --- BOOP-438 review 2: id-less drops and the count chain -----------------

export type AnchorFinding = Finding & { path: string; line: number };

// runNarrateFixture drives the narrate sub-workflow against a canned
// diff and narrator block, returning the state the stage produced. The
// BOOP-438 anchoring tests share it so the drop/fold behavior is
// exercised through the real stage rather than a re-implementation.
export async function runNarrateFixture(
  diff: string,
  block: string,
  findings: AnchorFinding[],
): Promise<Record<string, unknown>> {
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) =>
      cmd === "git" && args[0] === "diff" ? { stdout: diff } : { stdout: "" },
    fs: { readFile: async () => "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
  });
  const overrides = {
    pickExperts: () => ["stub-expert"],
    runExperts: async () => findings,
    gather: (f: unknown[]) => f,
    metaReview: async () => ({ reDispatch: [] }),
    runNarrator: async () => parseReviewOutput(block),
  };
  const state: Record<string, unknown> = { providerApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  return state;
}

export const ANCHOR_DIFF = [
  "diff --git a/src/foo.ts b/src/foo.ts",
  "--- a/src/foo.ts",
  "+++ b/src/foo.ts",
  "@@ -10,3 +10,4 @@",
  " const a = 1;",
  "+const inserted = true;",
  " const b = 2;",
  " const c = 3;",
].join("\n");

// Deletion-only file: the path is in the changed set but carries no
// postable new-side line, so a snippet miss on it folds to the line-0
// sentinel — the BOOP-356 exit-criterion case.
export const DELETION_ONLY_DIFF = [
  "diff --git a/src/deleted.ts b/src/deleted.ts",
  "--- a/src/deleted.ts",
  "+++ b/src/deleted.ts",
  "@@ -10,2 +10,0 @@",
  "-const goneOne = 1;",
  "-const goneTwo = 2;",
].join("\n");

export function anchorBlock(rows: string[], inlines: string[]): string {
  return (
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    "A body long enough to clear the parser's two-hundred-byte shape check, " +
    "with a heading and a findings table so the structure guard accepts it. " +
    "It exists only to exercise the anchoring path end to end in this test.\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    rows.join("\n") +
    "\n=== INLINE COMMENTS ===\n" +
    inlines.join("\n") +
    "\n=== CONFIDENCE ===\nlow\n=== END ===\n"
  );
}

export function reviewAfterNarrate(state: Record<string, unknown>): {
  inlineComments: Array<{ path: string; line: number; narratorId?: string }>;
  summary: string;
} {
  return (state as {
    review?: {
      inlineComments: Array<{ path: string; line: number; narratorId?: string }>;
      summary: string;
    };
  }).review as {
    inlineComments: Array<{ path: string; line: number; narratorId?: string }>;
    summary: string;
  };
}

// assertRowsJoinFindings pins the id join the artifact's unanchored
// rows promise (PR #719 F3): a row's id column is the narrator's label,
// while the findings ledger carries canonical ids. Every row id must
// resolve to a canonical finding through the shared normalizer
// (parseNarratorTag), so a consumer joining the artifact's unanchored
// array against the ledger finds the finding the row describes.
// Legacy id-less rows are skipped — they carry no id to join.
export function assertRowsJoinFindings(
  rows: Array<{ narratorId?: string }>,
  findings: Array<{ id: string }>,
): void {
  const ledger = new Set(
    findings
      .map((f) => parseNarratorTag(f.id))
      .filter((v): v is string => v != null),
  );
  for (const row of rows) {
    if (!row.narratorId) continue;
    const key = parseNarratorTag(row.narratorId);
    assert.ok(
      key != null && ledger.has(key),
      `row id ${row.narratorId} must resolve to a canonical finding via parseNarratorTag (ledger: ${[...ledger].join(", ") || "empty"})`,
    );
  }
}

// runNarrateStage drives the narrate sub-stage directly, so the
// BOOP-357 wiring and fold branches run without the upstream scope
// sub-stage refusing a fixture whose git calls are stubbed.
export async function runNarrateStage(
  block: string,
  findings: AnchorFinding[],
  ctx: Record<string, unknown>,
  depsOverrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const deps = recordingDeps({
    fs: { readFile: async () => "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
    ...depsOverrides,
  });
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  const state: Record<string, unknown> = {
    providerApiKey: "fake",
    walkthrough: "(test fixture walkthrough)",
    findings,
  };
  await narrate.run(
    ctx as never,
    deps as never,
    { runNarrator: async () => parseReviewOutput(block) } as never,
    state as never,
  );
  return state;
}

// --- BOOP-1377: the contract-centered review's plan path ---------------
//
// The plan path's fixture: a git seam that answers the scope's file
// list and the plan's range read, the contract the survey names, the
// concern bundle the assignment picks, and the overrides that take a
// review through the survey, the assignment, the plan and the packets.
//
// The diff is the one hunk every fixture shares. Its header is what
// the plan's range reader parses, and the file header is what names
// the path.

export const PLAN_DIFF = [
  "diff --git a/src/billing.ts b/src/billing.ts",
  "--- a/src/billing.ts",
  "+++ b/src/billing.ts",
  "@@ -1,1 +1,5 @@",
  "+const summaries = [];",
  "+for (const invoice of invoices) {",
  "+  const items = await db.invoiceItem.findMany({});",
  "+}",
  "+return summaries;",
  "",
].join("\n");

/** The contract the survey names. */
export const PLAN_CARD = {
  contract: "invoiceSummaries",
  kind: "behavior" as const,
  files: ["src/billing.ts"],
  callers: [],
  workflow: "billing",
  change: "the summary is built per invoice",
  ranges: [{ path: "src/billing.ts", start: 1, end: 5 }],
};

/** The concern bundle the assignment picks for the contract. */
export const PLAN_ASSIGNMENT = {
  contract: PLAN_CARD.contract,
  kind: PLAN_CARD.kind,
  bundles: ["performance"],
  selected: "performance",
  degraded: false,
};

/**
 * The deps the plan path needs: a git seam that answers the scope's
 * file list and the plan's range read.
 */
export function planPathDeps(overrides: Record<string, unknown> = {}) {
  return recordingDeps({
    execFile: async (cmd: string, args: string[]) => {
      if (cmd !== "git") return { stdout: "", exitCode: 0 };
      if (args.includes("--name-only")) {
        return { stdout: "src/billing.ts\n", exitCode: 0 };
      }
      if (args.includes("--unified=0")) return { stdout: PLAN_DIFF, exitCode: 0 };
      return { stdout: "", exitCode: 0 };
    },
    ...overrides,
  });
}

/** The context the scope stage resolves for the plan path. */
export function planPathCtx(overrides: Record<string, unknown> = {}): Ctx {
  return {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    ...overrides,
  } as unknown as Ctx;
}

/**
 * The overrides that take a review through the plan path: the survey
 * names the contract, the assignment picks the bundle, and the packets
 * answer with the findings the caller supplies.
 */
export function planPathOverrides(
  findings: unknown[] = [],
  overrides: Record<string, unknown> = {},
) {
  return {
    runContractSurvey: async () => ({
      cards: [PLAN_CARD],
      telemetry: null,
      rejected: [],
    }),
    runBundleAssignment: async () => ({
      assignments: [PLAN_ASSIGNMENT],
      degraded: false,
    }),
    runPackets: async () => ({
      packets: [
        {
          index: 0,
          answer: {
            findings,
            verdict: findings.length > 0 ? ("concerns" as const) : ("clear" as const),
            rangesRead: [{ path: "src/billing.ts", start: 1, end: 5 }],
            unverified: [],
            nonIssues: [],
          },
          malformed: false,
          failed: false,
          reason: "",
          telemetry: null,
        },
      ],
      findings,
      failed: [],
      telemetry: [],
    }),
    ...overrides,
  };
}

// --- BOOP-300: chunked dispatch ---------------------------------------
//
// The chunk plan and the merge reducer are unit-tested in
// chunking.test.ts / chunk_merge.test.ts. These pin the wiring:
// the dispatch stage splits an oversized change set, each chunk
// gets its own scope, the results are merged, and a chunk that
// fails is reported rather than dropped.

export const chunkSelection = (paths: string[], lines = 10) => ({
  range: "main...head",
  rangeResolved: true,
  decisions: paths.map((p) => ({
    path: p,
    willReview: true,
    reason: "review" as const,
    changedLines: lines,
  })),
  reviewedPaths: paths,
  excludedDecisions: [],
});

// --- BOOP-309: diff-size model routing --------------------------------

export const ROUTING_BANDS = JSON.stringify([
  { band: "small", max_files: 2, max_hunks: 10, max_changed_lines: 50, model: "cheap/model" },
  { band: "large", max_files: 100, max_hunks: 500, max_changed_lines: 5000, model: "strong/model" },
]);

// --- BOOP-82: the "Also flagged (not inlined)" overflow section ----------

// countFindingsRows counts the data rows of the summary's Findings
// table — the invariant's "comment rows" term. The overflow section's
// rows are a different table (a `Location` header, so the two tables
// can never be confused) and are counted from state.overflowRows.
export function countFindingsRows(summary: string): number {
  const lines = summary.split("\n");
  let inTable = false;
  let rows = 0;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      inTable = /^##\s+Findings/.test(line);
      continue;
    }
    if (!inTable) continue;
    if (/^\|/.test(line) && !/^\|\s*[-:]/.test(line) && !/^\|\s*ID\s*\|/.test(line)) rows += 1;
  }
  return rows;
}

// overflowFixtureState runs the narrate fixture and returns the parts
// the invariant reads, with the invariant asserted: posted − unanchored
// == comment rows + folded + overflow (BOOP-69's invariant with BOOP-82's
// overflow term).
export async function overflowFixtureState(
  diff: string,
  block: string,
  findings: AnchorFinding[],
): Promise<Record<string, unknown>> {
  const state = await runNarrateFixture(diff, block, findings);
  const posted = (state.findings as Finding[]) || [];
  const unanchored = posted.filter((f) => !f.path || !Number.isInteger(f.line)).length;
  const rows = countFindingsRows(String((state.review as { summary?: string })?.summary ?? ""));
  const folded = ((state.dedupeRecord as unknown[]) || []).length;
  const overflow = ((state.overflowRows as unknown[]) || []).length;
  assert.equal(
    posted.length - unanchored,
    rows + folded + overflow,
    `invariant: posted(${posted.length}) − unanchored(${unanchored}) == rows(${rows}) + folded(${folded}) + overflow(${overflow})`,
  );
  return state;
}

export const LONG_TLDR =
  "A body long enough to clear the parser's two-hundred-byte shape check, " +
  "with a heading and a findings table so the structure guard accepts it. " +
  "It exists only to exercise the overflow path end to end in this test.";

