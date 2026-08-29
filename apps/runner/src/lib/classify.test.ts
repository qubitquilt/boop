import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PR_TYPES,
  defaultClassify,
  normalizeClassification,
  buildClassifyPrompt,
} from "./classify.ts";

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
  assert.match(prompt, /EXACTLY ONE WORD/);
  assert.match(prompt, /No prose, no punctuation/);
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
