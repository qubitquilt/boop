import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PR_TYPES,
  defaultClassify,
  defaultRankedForType,
  rankSkillsByProbability,
  confidenceFromProbability,
  readDiffFingerprint,
  readPrType,
  PR_TYPE_DEFAULT_POOLS,
} from "./classify.ts";
import {
  selectSkills,
} from "./experts.ts";
import {
  SKILLS,
  SKILL_NAMES,
  MAX_DISPATCH_SKILLS,
  configureResolvedSkills,
} from "./experts/registry.ts";

// BOOP-91: the classifier no longer calls a chat model, so the
// fixtures inject `deps.decide` (the typed-answer seam) rather
// than a `callOpenRouter` reply to be parsed.
function makeCtx(over: Record<string, unknown> = {}) {
  return {
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "fix(runner): something",
    ...over,
  };
}

function makeDeps(over: Record<string, unknown> = {}) {
  return {
    paths: { repoDir: "/work/repo" },
    env: { OPENROUTER_API_KEY: "sk-test" },
    execFile: (async (_bin: string, args: string[]) => {
      if (args.includes("--name-only")) return { stdout: "a.ts\nb.ts\n", stderr: "" };
      if (args.includes("--shortstat")) return { stdout: "2 files changed, 47 insertions(+)", stderr: "" };
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    }) as never,
    log: () => {},
    ...over,
  };
}

test("PR_TYPES is a closed vocabulary the dispatcher keys on", () => {
  // Pinned by QUB-94. The dispatch sub-stage (QUB-95) maps
  // a type to a set of experts. Adding a new type means
  // updating both PR_TYPES and the dispatcher's mapping.
  // Removing or renaming a type is a breaking change for
  // the dispatcher + every prior run that wrote the type
  // into the dashboard.
  assert.ok(Array.isArray(PR_TYPES));
  assert.ok(PR_TYPES.includes("unknown"), "PR_TYPES must include 'unknown' as the default");
  for (const t of [
    "feature",
    "bug-fix",
    "refactor",
    "docs",
    "test-only",
    "infra",
  ]) {
    assert.ok(PR_TYPES.includes(t), `PR_TYPES missing ${t}`);
  }
});

test("defaultClassify returns 'unknown/low' when deps lacks repoDir/execFile (pre-LLM fallback)", async () => {
  // The classifier falls back to { type: "unknown", confidence: "low" }
  // when it cannot read the diff fingerprint (no repoDir / no
  // execFile). The orchestrator's dispatch sub-stage picks the
  // default expert pool for "unknown" — the same routing the
  // pre-2026-08-28 stub used. This test pins the pre-LLM fallback
  // shape so an operator debugging a no-classification run sees
  // the same {unknown, low} the stub produced.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  const result = await defaultClassify(ctx, {});
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify returns 'unknown/low' when the decisions module is off", async () => {
  // BOOP_DECISIONS_ENABLED=0 is the module brake. The
  // classifier takes today's unknown fallback rather than
  // falling back to a chat completion the pipeline no longer
  // carries.
  const ctx = makeCtx();
  const deps = makeDeps({ env: { BOOP_DECISIONS_ENABLED: "0" } });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify routes a bug-fix PR to bug-fix from a typed choice answer", async () => {
  // PR #214's pre-fix shape: a bug-fix PR routed to the wrong
  // expert pool because the classifier returned `unknown`.
  const ctx = makeCtx({ prTitle: "fix(runner): write credential helper store file" });
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "bug-fix", confidence: 0.82, probabilities: { "bug-fix": 0.82 } },
        skills: { type: "choice", choice: "silent-fallbacks", probabilities: { "silent-fallbacks": 0.5, "scenario-walk": 0.3, "test-gap-taxonomy": 0.2 } },
      },
      model: "typesafe/jev-1.13-20260917",
      provider: "TypeSafe",
      usage: { input_tokens: 476, output_tokens: 70, cost: 0.00002 },
    }),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "bug-fix");
  // 0.82 clears the policy threshold but is not near-certain, so it
  // reads as `medium` rather than `high`. The old `high` band meant
  // "the model echoed the exact word we asked for", which has no
  // equivalent here — a decision answer is always a key we sent.
  assert.equal(result.confidence, "medium");
  assert.deepEqual(result.ranked, ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"]);
  assert.equal(result.degraded, false);
});

test("defaultClassify falls back to defaultRankedForType when no probabilities come back", async () => {
  // A choice answer with no distribution carries no ranking. The
  // mechanical pool for the type is the honest fallback — never
  // a partial or guessed list.
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "refactor", confidence: 0.9 },
        skills: { type: "choice", choice: "naming-clarity" },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "refactor");
  assert.deepEqual(result.ranked, defaultRankedForType("refactor"));
});

test("defaultClassify falls back to unknown/low when the decision call throws", async () => {
  // The classifier must not block the run. An OpenRouter 5xx,
  // network blip, or an open breaker falls through to the
  // default expert pool — same shape as every other failure.
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async () => {
      throw new Error("decisions: HTTP 500");
    },
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify falls back to unknown/low when the answer is below threshold", async () => {
  // A low-confidence answer is a real answer, not an error: the
  // log says so, so an operator tuning the threshold can tell the
  // two apart in the run log.
  const ctx = makeCtx();
  const logs: string[] = [];
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "bug-fix", confidence: 0.2 },
        skills: { type: "choice", choice: "naming-clarity" },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    log: (stage: string, msg: string) => logs.push(`${stage}:${msg}`),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
  assert.ok(
    logs.some((l) => l.includes("below threshold")),
    `expected a low-confidence log line, got ${JSON.stringify(logs)}`,
  );
});

test("an 'unknown' verdict at high confidence is still degraded", async () => {
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "unknown", confidence: 0.95 },
        skills: { type: "choice", choice: "naming-clarity" },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
  assert.equal(result.degraded, true);
  assert.deepEqual(result.ranked, defaultRankedForType("unknown"));
});

test("defaultClassify falls back to unknown/low when pr_type names an unoffered type", async () => {
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "add-new-endpoint", confidence: 0.99 },
        skills: { type: "choice", choice: "api-surface" },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
});

test("a served classification records one decisions:pr_type lens row", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const ctx = makeCtx();
  const deps = makeDeps({
    decideLensTelemetry: rows,
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "bug-fix", confidence: 0.9 },
        skills: { type: "choice", choice: "silent-fallbacks", probabilities: { "silent-fallbacks": 0.9 } },
      },
      model: "typesafe/jev-1.13-20260917",
      provider: "TypeSafe",
      usage: { input_tokens: 476, output_tokens: 70, cost: 0.000019992 },
    }),
  });
  await defaultClassify(ctx as never, deps as never);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:pr_type");
  assert.equal(rows[0]!.costUsd, 0.000019992);
});

test("the 200-file cap still truncates the state", async () => {
  let state: { files?: string[] } = {};
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async (req) => {
      state = req.state as { files?: string[] };
      return {
        answers: {
          pr_type: { type: "choice", choice: "feature", confidence: 0.9 },
          skills: { type: "choice", choice: "api-surface" },
        },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const many = Array.from({ length: 500 }, (_, i) => `file${i}.ts`).join("\n");
  deps.execFile = (async (_bin: string, args: string[]) => {
    if (args.includes("--name-only")) return { stdout: many, stderr: "" };
    if (args.includes("--shortstat")) return { stdout: "500 files changed", stderr: "" };
    throw new Error("unexpected");
  }) as never;
  await defaultClassify(ctx as never, deps as never);
  assert.equal(state.files?.length, 200);
});

test("defaultClassify falls back to unknown/low when the answer carries no type", async () => {
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "" },
        skills: { type: "choice", choice: "naming-clarity" },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("readDiffFingerprint reads the repo dir the scope used", async () => {
  // BOOP-358: the scope resolves the repo dir from one slice
  // (deps.paths, then ctx.paths, then ctx.repoDir). The fingerprint
  // must use the same one, or a scope that resolved through
  // `ctx.repoDir` — the local run path — leaves the classifier
  // without a file list and shrinks the expert pool.
  const ctx = {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: 1,
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    repoDir: "/work/repo",
  };
  const deps = {
    paths: {},
    execFile: async () => ({
      stdout: "2 files changed, 10 insertions(+), 1 deletion(-)",
      stderr: "",
    }),
    log: () => {},
  };
  const fingerprint = await readDiffFingerprint(ctx as never, deps as never, {
    range: "main...0123456789abcdef0123456789abcdef01234567",
    changedFiles: ["a.ts", "b.ts"],
    crossChecked: false,
  });
  assert.ok(fingerprint, "the fingerprint must be built from the scope");
  assert.deepEqual(fingerprint.files, ["a.ts", "b.ts"]);
  assert.match(fingerprint.shortstat, /2 files changed/);
});

test("defaultClassify falls back to unknown/low when git diff fails (no clone / invalid range)", async () => {
  // Production runner guarantees `paths.repoDir` is populated
  // by the fetch stage, but the test surface exercises the
  // no-clone path too (a test harness that injects a custom
  // execFile that throws on every git call).
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async () => {
      throw new Error("fatal: not a git repository");
    },
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify recovers from shallow-clone 'no merge base' by deepening both refs", async () => {
  // PRs whose shallow-clone history does not include the merge
  // base (deepseek-v4-flash-0731 local-run on 905245b, the
  // 2026-08-29 qubitquilt/boop#210 incident) used to fall
  // through to `unknown/low` and collapse the dispatcher to the
  // two-lens default. The fix deepens BOTH refs on demand (base
  // ref + head SHA) and retries the diff once. Deepening the
  // base ref alone is not enough — the head SHA's own shallow
  // boundary still clips its history and the merge base sits at
  // the intersection of both ref chains. This test pins the
  // recovery shape: first call to `git diff --name-only` throws
  // with `no merge base`; the classifier then issues a
  // `git fetch --depth <N> origin <baseRef> <headSha>`; the
  // second `git diff --name-only` call succeeds and the LLM is
  // asked for the type.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "fix(receiver): gate fork PRs and cap per-install run rate",
  };
  const calls: string[][] = [];
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (_bin: string, args: string[]) => {
      calls.push(args);
      if (args.includes("--name-only")) {
        if (calls.filter((c) => c.includes("--name-only")).length === 1) {
          throw new Error("fatal: main...0123456789: no merge base");
        }
        return {
          stdout: "apps/receiver/internal/webhook/handler.go\napps/receiver/internal/store/rate_limit.go\n",
          stderr: "",
        };
      }
      if (args.includes("--shortstat")) {
        return { stdout: "2 files changed, 80 insertions(+), 17 deletions(-)", stderr: "" };
      }
      if (args[0] === "fetch") {
        return { stdout: "", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    },
    decide: async () => ({
      answers: {
        pr_type: { type: "choice", choice: "bug-fix", confidence: 0.95 },
        skills: { type: "choice", choice: "silent-fallbacks", probabilities: { "silent-fallbacks": 0.9 } },
      },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    log: () => {},
  };
  const result = await defaultClassify(ctx as never, deps as never);
  assert.equal(result.type, "bug-fix");
  // Recovery must run before the retry: one `git fetch --depth`
  // call between the failing diff and the succeeding retry.
  const fetchCall = calls.find((c) => c[0] === "fetch");
  assert.ok(fetchCall, "expected a git fetch call to deepen the refs");
  assert.ok(fetchCall.includes("main"), "fetch must target the PR base ref");
  assert.ok(
    fetchCall.includes("0123456789abcdef0123456789abcdef01234567"),
    "fetch must also target the PR head SHA — deepening the base alone leaves the head half-clipped (boop-210)",
  );
  const nameOnlyCount = calls.filter((c) => c.includes("--name-only")).length;
  assert.equal(nameOnlyCount, 2, "expected one initial + one retry diff call");
});

test("defaultClassify does NOT fetch when git diff fails for a non-merge-base reason", async () => {
  // The recovery must be narrowly scoped to the specific
  // `no merge base` error. A different git failure (auth,
  // missing repo, bad range) must fall through unchanged —
  // the dispatcher still gets the unknown/low fallback and
  // the runner does not spend a fetch budget chasing an
  // unrecoverable error.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  let fetchCalls = 0;
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (_bin: string, args: string[]) => {
      if (args[0] === "fetch") {
        fetchCalls++;
        return { stdout: "", stderr: "" };
      }
      throw new Error("fatal: not a git repository");
    },
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
  assert.equal(fetchCalls, 0, "must not fetch on unrelated git errors");
});

test("defaultClassify falls back to unknown/low when the recovery fetch itself fails", async () => {
  // The classifier must not block the run. If both the diff
  // AND the recovery fetch fail (e.g. the remote is
  // unreachable, the base ref was deleted), the classifier
  // returns the same `{unknown, low}` shape the pre-fix code
  // produced — the recovery is best-effort, not a correctness
  // gate.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (_bin: string, args: string[]) => {
      if (args[0] === "fetch") {
        throw new Error("fatal: unable to access origin: could not resolve host");
      }
      throw new Error("fatal: main...0123456789: no merge base");
    },
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("BOOP-344: the merge-base recovery fetch carries the clone's git credential config", async () => {
  // The stacked-PR case: the base ref is another branch, not in
  // the shallow clone, so `git diff` fails with the ambiguous
  // argument and the recovery fetch runs. That fetch must use the
  // same GIT_CONFIG_GLOBAL (the credential.helper = store file)
  // the clone used, or it fails with "could not read Username"
  // and the classifier runs with no file list.
  const ctx = {
    ...makeCtx({ prBaseRef: "boop-431-202-retry-contract" }),
    home: "/home/runner",
  };
  let fetchEnv: NodeJS.ProcessEnv | undefined;
  const deps = {
    paths: {
      repoDir: "/work/repo",
      gitconfig: "/home/runner/.config/boop/gitconfig",
    },
    // The clone's gitconfig is on disk — the override applies.
    fs: { stat: async () => ({ mtimeMs: 0, size: 1 }) },
    env: { OPENROUTER_API_KEY: "sk-test" },
    execFile: (async (_bin: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args[0] === "fetch") {
        fetchEnv = opts?.env;
        return { stdout: "", stderr: "" };
      }
      // Both diff attempts fail: the test only cares that the
      // fetch ran with the credential env.
      throw new Error("fatal: ambiguous argument 'x...y': unknown revision");
    }) as never,
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps as never);
  assert.equal(result.type, "unknown");
  assert.ok(fetchEnv, "expected the recovery fetch to run");
  assert.equal(fetchEnv?.GIT_CONFIG_GLOBAL, "/home/runner/.config/boop/gitconfig");
  assert.equal(fetchEnv?.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(fetchEnv?.HOME, "/home/runner");
});

test("the recovery fetch does not point git at a gitconfig that is not there", async () => {
  // GIT_CONFIG_GLOBAL REPLACES the global config. Pointing it at a
  // path that does not exist discards the caller's whole git
  // configuration — including the credential helper that made the
  // fetch work. In local review mode the path is the pod's
  // (/tmp/boop-gitconfig) and the file is absent, so the override
  // dropped the operator's `gh auth` helper and the fetch could
  // not authenticate; it then asked for a username on the
  // operator's terminal.
  const ctx = {
    ...makeCtx({ prBaseRef: "boop-431-202-retry-contract" }),
    home: "/home/runner",
  };
  let fetchEnv: NodeJS.ProcessEnv | undefined;
  const deps = {
    paths: {
      repoDir: "/work/repo",
      gitconfig: "/tmp/boop-gitconfig",
    },
    // The gitconfig is NOT on disk.
    fs: {
      stat: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    },
    env: { OPENROUTER_API_KEY: "sk-test" },
    execFile: (async (_bin: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args[0] === "fetch") {
        fetchEnv = opts?.env;
        return { stdout: "", stderr: "" };
      }
      throw new Error("fatal: ambiguous argument 'x...y': unknown revision");
    }) as never,
    log: () => {},
  };
  await defaultClassify(ctx, deps as never);
  assert.ok(fetchEnv, "expected the recovery fetch to run");
  assert.equal(
    fetchEnv?.GIT_CONFIG_GLOBAL,
    undefined,
    "a missing gitconfig must not replace the caller's git config",
  );
  assert.equal(
    fetchEnv?.GIT_TERMINAL_PROMPT,
    "0",
    "git must fail fast instead of prompting for a username",
  );
});

test("every default ranking resolves to registry skills, capped at 3", () => {
  // Selection model: the classifier ranks from the long menu;
  // pickExperts takes the top 3. Every PR-type default ranking
  // must resolve to real registry skills — a ghost name in a
  // pool means the classifier could rank a skill the dispatcher
  // silently drops (the 2026-09-08 run: api-design ranked #1
  // with no lens file behind it).
  for (const t of PR_TYPES) {
    const ranked = defaultRankedForType(t);
    const selected = selectSkills(ranked.filter((n) => SKILLS[n]));
    assert.ok(selected.length > 0, `ranking for ${t} selects an empty panel`);
    assert.ok(
      selected.length <= MAX_DISPATCH_SKILLS,
      `ranking for ${t} exceeds the skill cap`,
    );
    for (const name of ranked) {
      assert.ok(SKILLS[name], `pool for ${t} contains ghost skill "${name}"`);
    }
    // A pool holds exactly three entries — the pickExperts cap. The
    // docs-pool comment in pr_type_pools.ts states this as a contract
    // that this test enforces: a future author adding a lens to a
    // pool must drop one or confront this assertion.
    assert.equal(ranked.length, 3, `pool for ${t} holds ${ranked.length} entries, want 3`);
  }
});

test("BOOP-468: the static docs default pool lists doc-accuracy first", () => {
  // The 20261102-150555 bench run emitted zero documentation findings
  // while the golden set carries 21, because the docs pool mapped to
  // code-style lenses only. This pins the static default pool's
  // composition — the runtime dispatch set comes from the receiver's
  // pr_type_experts row (migration v50 re-binds seeded databases),
  // which the store-side tests pin separately. doc-accuracy leads the
  // pool and clarity-patterns is dropped (it stays in the catalog and
  // reachable via other pools/complexity dispatch).
  assert.deepEqual(
    PR_TYPE_DEFAULT_POOLS["docs"],
    ["doc-accuracy", "naming-clarity", "magic-values"],
  );
});

test("BOOP-469: the static feature/refactor/infra pools dispatch performance-lens", () => {
  // The 20261102-150555 bench run emitted zero performance findings
  // while the golden set carries 12 (RETRO 4.3): no performance lens
  // existed. The lens now takes the third slot in the three pools whose
  // diffs size the data. Each dropped lens stays reachable:
  // test-gap-taxonomy through the bug-fix and test-only pools,
  // naming-clarity through the docs and unknown pools, and
  // conditional-dispatch from the full classifier menu.
  assert.deepEqual(
    PR_TYPE_DEFAULT_POOLS["feature"],
    ["api-surface", "unhandled-failures", "performance-lens"],
  );
  assert.deepEqual(
    PR_TYPE_DEFAULT_POOLS["refactor"],
    ["mixed-responsibilities", "complexity-hotspots", "performance-lens"],
  );
  assert.deepEqual(
    PR_TYPE_DEFAULT_POOLS["infra"],
    ["recovery-resilience", "dependency-testability", "performance-lens"],
  );
});

test("BOOP-469: the feature, refactor and infra pools carry the performance lens", () => {
  // RETRO 4.3: the performance category held 12 golden findings and no
  // lens at all. The performance lens joins the three PR types whose
  // diffs size the data they process. Each pool keeps exactly three
  // entries, so one lens drops per pool and stays reachable elsewhere:
  // test-gap-taxonomy through bug-fix/test-only, naming-clarity through
  // docs/unknown, and conditional-dispatch through the classifier's
  // full-menu ranking.
  assert.deepEqual(PR_TYPE_DEFAULT_POOLS["feature"], [
    "api-surface",
    "unhandled-failures",
    "performance-lens",
  ]);
  assert.deepEqual(PR_TYPE_DEFAULT_POOLS["refactor"], [
    "mixed-responsibilities",
    "complexity-hotspots",
    "performance-lens",
  ]);
  assert.deepEqual(PR_TYPE_DEFAULT_POOLS["infra"], [
    "recovery-resilience",
    "dependency-testability",
    "performance-lens",
  ]);
});

test("parseClassifyReply extracts type + ranked skills from a JSON reply", () => {
  // BOOP-91 replaced the JSON-reply path with typed choice
  // answers. The shape this test pinned — a ranked list of
  // registry names — now arrives as a probability map, and
  // ranking is a pure sort.
  const ranked = rankSkillsByProbability(
    { "silent-fallbacks": 0.42, "scenario-walk": 0.31, "test-gap-taxonomy": 0.27 },
    3,
  );
  assert.deepEqual(ranked, ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"]);
});

test("skill ranking takes the top N by probability, descending", () => {
  const ranked = rankSkillsByProbability(
    { "scenario-walk": 0.9, "naming-clarity": 0.1, "api-surface": 0.5 },
    2,
  );
  assert.deepEqual(ranked, ["scenario-walk", "api-surface"]);
});

test("skill ranking returns null when no distribution came back", () => {
  // Null means "no signal" and sends the caller to
  // defaultRankedForType. Guessing an order here would dispatch
  // an arbitrary panel.
  assert.equal(rankSkillsByProbability(undefined, 3), null);
  assert.equal(rankSkillsByProbability({}, 3), null);
});

test("skill ranking ignores probabilities for skills we never offered", () => {
  // A key outside SKILL_NAMES cannot reach the dispatcher, so it
  // must not displace a real skill in the ranking.
  const ranked = rankSkillsByProbability(
    { "regressionhunter": 0.99, "naming-clarity": 0.4 },
    3,
  );
  assert.deepEqual(ranked, ["naming-clarity"]);
});

test("a choice answer can never name a type we did not ask for", () => {
  // The old fuzzy matcher mapped "Bug fix" / "add new endpoint"
  // onto buckets by keyword. A choice answer is a key we sent, so
  // an unrecognised one falls to the unknown path instead of
  // silently routing on a guess.
  const type = readPrType({ type: "choice", choice: "add new endpoint" });
  assert.equal(type, null);
  assert.equal(readPrType({ type: "choice", choice: "bug-fix" }), "bug-fix");
});

test("confidence bands come from the policy threshold, not a verbatim heuristic", () => {
  assert.equal(confidenceFromProbability(0.95, {}, "pr_type"), "high");
  assert.equal(confidenceFromProbability(0.6, {}, "pr_type"), "medium");
  assert.equal(confidenceFromProbability(0.2, {}, "pr_type"), "low");
  assert.equal(confidenceFromProbability(null, {}, "pr_type"), "low");
});

test("defaultClassify marks the classification degraded on every fallback path", async () => {
  // Degraded = the dispatch ran (or will run) the light
  // fallback panel. The narrate stage turns this flag into a
  // coverage gap + a confidence cap, so every fallback path
  // (no model, git failure, LLM error, empty reply, unknown
  // type) must carry it.
  const classifyCtx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "t",
  };
  const noModel = await defaultClassify(
    { ...classifyCtx, openrouterModel: null },
    { log: () => {} },
  );
  assert.equal(noModel.degraded, true);

  const gitFail = await defaultClassify(
    { ...classifyCtx },
    {
      log: () => {},
      paths: { repoDir: "/work/repo" },
      execFile: async () => {
        throw new Error("git died");
      },
    },
  );
  assert.equal(gitFail.type, "unknown");
  assert.equal(gitFail.degraded, true);

  const llmFail = await defaultClassify(
    { ...classifyCtx },
    {
      log: () => {},
      paths: { repoDir: "/work/repo" },
      execFile: async () => ({ stdout: "a.ts\n" }),
      decide: async () => {
        throw new Error("aborted");
      },
    },
  );
  assert.equal(llmFail.degraded, true);
});

test("defaultClassify sends one request carrying both questions and the structured state", async () => {
  // The point of the swap: the state is structured (not a
  // flattened prompt string) and both questions ride in one
  // request, evaluated against that same state.
  let captured: { state?: unknown; questions?: Record<string, { type: string }> } = {};
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async (req: { state: unknown; questions: Record<string, { type: string }> }) => {
      captured = { state: req.state, questions: req.questions };
      return {
        answers: {
          pr_type: { type: "choice", choice: "bug-fix", confidence: 0.95 },
          skills: { type: "choice", choice: "silent-fallbacks", probabilities: { "silent-fallbacks": 0.9 } },
        },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  await defaultClassify(ctx as never, deps as never);
  assert.deepEqual(Object.keys(captured.questions ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["pr_type", "skills"]);
  const state = captured.state as { title: string; files: string[]; shortstat: string };
  assert.equal(typeof state.title, "string");
  assert.ok(Array.isArray(state.files));
  assert.equal(typeof state.shortstat, "string");
});

test("the pr_type criteria are exactly the seven PR_TYPES", async () => {
  let criteria: Record<string, string> | null = null;
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async (req: { questions: Record<string, { criteria?: unknown }> }) => {
      criteria = req.questions.pr_type?.criteria as Record<string, string>;
      return {
        answers: {
          pr_type: { type: "choice", choice: "bug-fix", confidence: 0.95 },
          skills: { type: "choice", choice: "naming-clarity" },
        },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  await defaultClassify(ctx as never, deps as never);
  assert.deepEqual(Object.keys(criteria ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [...PR_TYPES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});

test("the skills criteria are exactly the registry catalog", async () => {
  // The skill catalog stays the single source of truth: the
  // menu the old prompt rendered is now the criteria map, built
  // from the same registry names.
  let criteria: Record<string, string> | null = null;
  const ctx = makeCtx();
  const deps = makeDeps({
    decide: async (req: { questions: Record<string, { criteria?: unknown }> }) => {
      criteria = req.questions.skills?.criteria as Record<string, string>;
      return {
        answers: {
          pr_type: { type: "choice", choice: "bug-fix", confidence: 0.95 },
          skills: { type: "choice", choice: "naming-clarity" },
        },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  await defaultClassify(ctx as never, deps as never);
  assert.deepEqual(Object.keys(criteria ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [...SKILL_NAMES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});

test("BOOP-343: the skills criteria is the resolved tier menu, not the full catalog", async () => {
  // A pick outside the tenant's tier set used to be silently
  // filtered by the dispatch gate, which is how a confident
  // classification still ended in an empty panel. The menu is
  // now the resolved set, so the classifier only ranks what can
  // actually run.
  const menu = ["api-surface", "assertion-intent", "composition-tests"];
  configureResolvedSkills(JSON.stringify({
    plan: "team",
    quota: 3,
    skills: menu.map((name) => ({ name })),
  }));
  try {
    let criteria: Record<string, string> | null = null;
    const ctx = makeCtx();
    const deps = makeDeps({
      decide: async (req: { questions: Record<string, { criteria?: unknown }> }) => {
        criteria = req.questions.skills?.criteria as Record<string, string>;
        return {
          answers: {
            pr_type: { type: "choice", choice: "feature", confidence: 0.95 },
            skills: { type: "choice", choice: "api-surface" },
          },
          model: "m",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    });
    await defaultClassify(ctx as never, deps as never);
    assert.deepEqual(Object.keys(criteria ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [...menu].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  } finally {
    configureResolvedSkills(null);
  }
});

test("readDiffFingerprint carries PR title when present and stays empty when absent (#1362)", async () => {
  const scope = {
    range: "main...0123456789abcdef0123456789abcdef01234567",
    changedFiles: ["apps/receiver/internal/webhook/jobbuilder.go"],
    rangeResolved: true,
    deepened: false,
  };
  const deps = {
    log: () => {},
    paths: { repoDir: "/work/repo" },
    execFile: async () => ({ stdout: " 1 file changed, 10 insertions(+)\n" }),
  };

  const withTitle = await readDiffFingerprint(
    makeCtx({ prTitle: "feat(receiver): carry PR title and body" }) as never,
    deps as never,
    scope,
  );
  assert.equal(withTitle?.title, "feat(receiver): carry PR title and body");

  const withoutTitle = await readDiffFingerprint(
    makeCtx({ prTitle: undefined }) as never,
    deps as never,
    scope,
  );
  assert.equal(withoutTitle?.title, "");
});
