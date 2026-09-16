import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PR_TYPES,
  defaultClassify,
  normalizeClassification,
  buildClassifyPrompt,
  parseClassifyReply,
  defaultRankedForType,
  PR_TYPE_DEFAULT_POOLS,
} from "./classify.ts";
import {
  selectSkills,
} from "./experts.ts";
import {
  SKILLS,
  MAX_DISPATCH_SKILLS,
} from "./experts/registry.ts";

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

test("defaultClassify returns 'unknown/low' when ctx.openrouterModel is unset", async () => {
  // Without a model the classifier cannot make the LLM call.
  // Falling back to the dispatcher's default expert pool is
  // safer than picking a routing the operator never configured.
  const ctx = {
    openrouterModel: null,
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async () => ({ stdout: "a.ts\nb.ts\n", stderr: "" }),
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify routes a bug-fix PR to bug-fix (LLM reply verbatim)", async () => {
  // PR #214's pre-fix shape: a bug-fix PR routed to the wrong
  // expert pool (design-pattern + readability) because the
  // classifier returned `unknown`. The post-fix classifier
  // reads `git diff --name-only` for the changed files and
  // asks the model for a one-word type. A model that returns
  // the exact word `bug-fix` lands in the `bug-fix` bucket
  // with `high` confidence (the verbatim-from-PR_TYPES path).
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "fix(runner): write credential helper store file in git-credential URL format",
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (bin, args) => {
      if (args.includes("--name-only")) {
        return { stdout: "apps/runner/src/lib/git.ts\napps/runner/src/lib/git.test.ts\n", stderr: "" };
      }
      if (args.includes("--shortstat")) {
        return { stdout: "2 files changed, 47 insertions(+), 12 deletions(-)", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    },
    callOpenRouter: async () => ({
      text: "bug-fix",
      model: "minimax/minimax-m3",
      usage: { prompt_tokens: 100, completion_tokens: 5, cost: 0.0001 },
    }),
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "bug-fix");
  assert.equal(result.confidence, "high");
});

test("defaultClassify normalizes a fuzzy reply and stamps confidence=medium", async () => {
  // A model that says "add a new endpoint" should land in the
  // `feature` bucket (the keyword `add` triggers the feature
  // fallback in normalizeClassification). The confidence is
  // `medium`, not `high`, because the reply was not verbatim
  // from PR_TYPES — the operator may want to know the LLM had
  // to do fuzzy matching.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "Add a new endpoint for /api/reviews",
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (bin, args) => {
      if (args.includes("--name-only")) {
        return { stdout: "apps/receiver/internal/webhook/handler.go\n", stderr: "" };
      }
      if (args.includes("--shortstat")) {
        return { stdout: "1 file changed, 30 insertions(+)", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    },
    callOpenRouter: async () => ({
      text: "feature work — adds a new endpoint",
      model: "minimax/minimax-m3",
      usage: {},
    }),
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "feature");
  assert.equal(result.confidence, "medium");
});

test("defaultClassify falls back to unknown/low when the LLM call throws", async () => {
  // The classifier must not block the run. An OpenRouter 5xx,
  // network blip, or aborted request falls through to the
  // default expert pool — same as the stub.
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
    prTitle: "fix(runner): ...something",
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (bin, args) => {
      if (args.includes("--name-only")) {
        return { stdout: "apps/runner/src/lib/git.ts\n", stderr: "" };
      }
      if (args.includes("--shortstat")) {
        return { stdout: "1 file changed, 5 insertions(+), 2 deletions(-)", stderr: "" };
      }
      throw new Error("unexpected");
    },
    callOpenRouter: async () => {
      throw new Error("OpenRouter 502");
    },
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
});

test("defaultClassify falls back to unknown/low on empty LLM reply", async () => {
  const ctx = {
    openrouterModel: "minimax/minimax-m3",
    prBaseRef: "main",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    previousHeadSha: null,
    reviewNumber: 1,
  };
  const deps = {
    paths: { repoDir: "/work/repo" },
    execFile: async (bin, args) => {
      if (args.includes("--name-only")) return { stdout: "a.ts\n", stderr: "" };
      if (args.includes("--shortstat")) return { stdout: "1 file changed", stderr: "" };
      throw new Error("unexpected");
    },
    callOpenRouter: async () => ({ text: "", model: "x", usage: {} }),
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
  assert.equal(result.type, "unknown");
  assert.equal(result.confidence, "low");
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
    callOpenRouter: async () => ({ text: "bug-fix", model: "x", usage: {} }),
    log: () => {},
  };
  const result = await defaultClassify(ctx, deps);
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

test("buildClassifyPrompt lists the seven PR-type words verbatim", () => {
  // The model is asked to pick one of seven types. The prompt
  // must list every type verbatim (PR_TYPES is the closed
  // vocabulary; the dispatcher keys on these exact strings).
  const prompt = buildClassifyPrompt({
    title: "fix(runner): some bug",
    files: ["a.ts"],
    shortstat: "1 file changed, 5 insertions(+), 2 deletions(-)",
  });
  for (const t of PR_TYPES) {
    assert.ok(prompt.includes(t), `prompt missing type: ${t}`);
  }
  assert.match(prompt, /ONE LINE OF JSON/);
  assert.match(prompt, /"experts"/);
  assert.match(prompt, /effort/);
  assert.match(prompt, /No prose, no markdown fences/);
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
  }
});

test("parseClassifyReply extracts type + ranked skills from a JSON reply", () => {
  const parsed = parseClassifyReply(
    '{"type": "bug-fix", "experts": ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"]}',
  );
  assert.equal(parsed.type, "bug-fix");
  assert.deepEqual(parsed.ranked, [
    "silent-fallbacks",
    "scenario-walk",
    "test-gap-taxonomy",
  ]);
});

test("parseClassifyReply snaps fuzzy skill names and drops unknown ones", () => {
  const parsed = parseClassifyReply(
    '{"type": "feature", "experts": ["Silent Fallbacks", "unhandledfailures", "made-up-lens", "naming-clarity"]}',
  );
  assert.equal(parsed.type, "feature");
  assert.deepEqual(parsed.ranked, [
    "silent-fallbacks",
    "unhandled-failures",
    "naming-clarity",
  ]);
});

test("parseClassifyReply falls back to a bare type word (pre-ranked format)", () => {
  const parsed = parseClassifyReply("refactor");
  assert.equal(parsed.type, "refactor");
  assert.equal(parsed.ranked, null);
});

test("normalizeClassification maps known types verbatim", () => {
  // The real classifier can return any string the LLM emits.
  // The normalizer coerces it to a known bucket so the
  // dispatcher's mapping never sees a surprise.
  for (const t of PR_TYPES) {
    assert.equal(normalizeClassification(t), t);
  }
  assert.equal(normalizeClassification("FEATURE"), "feature");
  assert.equal(normalizeClassification("  feature  "), "feature");
});

test("normalizeClassification maps fuzzy types to the right bucket", () => {
  assert.equal(normalizeClassification("bug fix"), "bug-fix");
  assert.equal(normalizeClassification("Bug Fix"), "bug-fix");
  assert.equal(normalizeClassification("feature work"), "feature");
  assert.equal(normalizeClassification("add new endpoint"), "feature");
  assert.equal(normalizeClassification("refactor this"), "refactor");
  assert.equal(normalizeClassification("clean up"), "refactor");
  assert.equal(normalizeClassification("update docs"), "docs");
  assert.equal(normalizeClassification("readme"), "docs");
  assert.equal(normalizeClassification("add tests"), "test-only");
  assert.equal(normalizeClassification("ci config"), "infra");
  assert.equal(normalizeClassification("build script"), "infra");
});

test("normalizeClassification falls back to 'unknown' on garbage", () => {
  assert.equal(normalizeClassification(""), "unknown");
  assert.equal(normalizeClassification("nonsense"), "unknown");
  assert.equal(normalizeClassification(null), "unknown");
  assert.equal(normalizeClassification(undefined), "unknown");
  assert.equal(normalizeClassification(42), "unknown");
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
      callOpenRouter: async () => {
        throw new Error("aborted");
      },
    },
  );
  assert.equal(llmFail.degraded, true);
});

test("defaultClassify passes low reasoning effort on the classify call", async () => {
  // The classifier must not let a reasoning model burn its
  // 30s budget on thinking tokens. Capture the deps the
  // wrapper receives and assert the reasoning control.
  let captured = null;
  const result = await defaultClassify(
    {
      openrouterModel: "minimax/minimax-m3",
      prBaseRef: "main",
      prHeadSha: "0123456789abcdef0123456789abcdef01234567",
      previousHeadSha: null,
      reviewNumber: 1,
      prTitle: "fix(runner): write credential helper store file",
    },
    {
      log: () => {},
      paths: { repoDir: "/work/repo" },
      execFile: async () => ({ stdout: "a.ts\n" }),
      callOpenRouter: async (_prompt, callDeps) => {
        captured = callDeps;
        return { text: "bug-fix" };
      },
    },
  );
  assert.deepEqual(captured?.reasoning, { effort: "low", exclude: true });
  assert.equal(captured?.timeoutMs, 30_000);
  assert.equal(result.type, "bug-fix");
  assert.equal(result.degraded, false);
});
