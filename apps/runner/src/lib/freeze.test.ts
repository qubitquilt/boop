// #1003: the freeze boundary's canonical manifests.
//
// The builders are pure over the injected ctx/deps, so the test pins the
// canonical serialization, the frozen/gap split, the content digests, and
// the record path's explicit missing status without touching a network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { canonicalJson } from "./canonical.ts";
import {
  buildConfigurationManifest,
  buildInputManifest,
  recordFreeze,
  replaceAnglePlaceholders,
} from "./freeze.ts";
import { scopeSubStage } from "./workflow_context_stages.ts";
import type { ArtifactsRuntime } from "./artifacts.ts";
import type { Ctx, Deps, Overrides, State } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

const TEXT = new TextEncoder();

/** The digest a correct implementation must produce for exactly these bytes. */
function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function testDeps(files: Record<string, string>, artifacts?: Partial<ArtifactsRuntime>): Deps {
  const fs = {
    readFile: async (path: string) => {
      const body = files[path];
      if (body === undefined) throw new Error(`missing ${path}`);
      return body;
    },
    readdir: async (path: string) => {
      const prefix = `${path.replace(/\/+$/, "")}/`;
      const names = new Set<string>();
      for (const key of Object.keys(files)) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        names.add(slash >= 0 ? rest.slice(0, slash) : rest);
      }
      if (names.size === 0) throw new Error(`not a directory: ${path}`);
      return [...names].sort(compareCodeUnit);
    },
    stat: async (path: string) => {
      const body = files[path];
      if (body === undefined) throw new Error(`missing ${path}`);
      return { mtimeMs: 0, size: body.length };
    },
  };
  const execFile = async (_cmd: string, args: string[]) => {
    if (args.includes("log")) return { stdout: "commit-a\ncommit-b\n", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse") return { stdout: "base-tree-sha\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  return {
    fs: fs as unknown as Deps["fs"],
    execFile: execFile as unknown as Deps["execFile"],
    getOctokit: () => null,
    env: {
      PR_OWNER: "acme",
      PR_REPO: "boop",
      PR_NUMBER: "7",
      PR_HEAD_SHA: "abc1234",
      PR_BASE_REF: "main",
      OPENROUTER_MODEL: "vendor/model",
      BOOP_AGENT_EXPERT_CORRECTNESS_MODEL: "vendor/expert",
      BOOP_CHUNK_MAX_FILES: "20",
      OPENROUTER_API_KEY: "secret-not-in-inventory",
      TOKENADE_INDEX_DB: "/index.db",
    } as Deps["env"],
    paths: { repoDir: "/repo", configSrc: "/config", netrc: "", gitconfig: "" },
    log: () => {},
    errlog: () => {},
    ...(artifacts ? { artifacts: artifacts as ArtifactsRuntime } : {}),
  } as unknown as Deps;
}

function testCtx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "acme",
    prRepo: "boop",
    prNumber: "7",
    prHeadSha: "abc1234",
    prBaseRef: "main",
    previousHeadSha: null,
    repoDir: "/repo",
    configSrc: "/config",
    jobName: "boop-acme-boop-7-abc1234",
    reviewNumber: 1,
    openrouterModel: "vendor/model",
    decisionModel: "typesafe/jev",
    stepCap: 10,
    jobDeadlineSecs: 1500,
    runnerCallTimeoutMs: 1000,
    expertTimeoutMs: 2000,
    walkthroughTimeoutMs: 3000,
    autofixDeadlineMs: 0,
    autofixMaxIterations: 1,
    autofixMaxFiles: 1,
    autofixMaxLines: 1,
    steLintEnabled: true,
    steMaxDrift: 0,
    steMaxIterations: 5,
    toolsEnabled: true,
    skipSkill: false,
    featureFlags: { chunking: true },
    scope: { range: "main...abc1234", changedFiles: ["b.ts", "a.ts"], crossChecked: true },
    ...overrides,
  } as unknown as Ctx;
}

test("canonicalJson sorts keys recursively and drops undefined (#1003)", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 5, e: 4 }] } }),
    '{"a":{"c":[3,{"e":4,"f":5}],"d":2},"b":1}',
  );
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  const withProto = JSON.parse('{"__proto__":{"x":1},"a":2}') as Record<string, unknown>;
  assert.equal(canonicalJson(withProto), '{"__proto__":{"x":1},"a":2}');
  assert.notEqual(canonicalJson(withProto), canonicalJson({ a: 2 }));
});

test("buildInputManifest records frozen inputs, digests resources, and names live gaps (#1003)", async () => {
  const deps = testDeps({
    "/repo/AGENTS.md": "repo rules",
    "/repo/.boop/skills/a.md": "skill a",
    "/config/SKILL.md": "orchestrator",
    "/index.db": "index-bytes",
  });
  const built = await buildInputManifest(testCtx(), deps, {
    tokenadeIndexStats: { fileCount: 3, symbolCount: 9, dbSizeBytes: 100, indexMs: 5 },
  }, "2026-11-13T00:00:00.000Z");
  const entries = new Map(built.manifest.entries.map((entry) => [entry.id, entry]));

  assert.equal(built.manifest.kind, "input");
  assert.equal(built.manifest.run.head_sha, "abc1234");
  assert.deepEqual(built.manifest.run.changed_files, ["a.ts", "b.ts"]);
  assert.equal(built.manifest.captured_at, "2026-11-13T00:00:00.000Z");

  const owner = entries.get("PR_OWNER");
  assert.ok(owner);
  assert.equal(owner.present, true);
  assert.equal(owner.value, "acme");
  assert.equal(owner.sha256, sha256(canonicalJson("acme")));
  assert.equal(owner.bytes, TEXT.encode(canonicalJson("acme")).byteLength);

  // A pattern input expands to the env keys actually present.
  const expert = entries.get("BOOP_AGENT_EXPERT_CORRECTNESS_MODEL");
  assert.ok(expert);
  assert.equal(expert.value, "vendor/expert");

  const agents = entries.get("repo:AGENTS.md");
  assert.ok(agents);
  assert.equal(agents.present, true);
  assert.equal(agents.bytes, "repo rules".length);
  assert.equal(agents.sha256, sha256("repo rules"));

  const skills = entries.get("repo:.boop/skills");
  assert.ok(skills);
  assert.deepEqual(skills.files?.map((file) => file.path), ["a.md"]);
  assert.equal(
    skills.sha256,
    sha256(canonicalJson({
      files: [{ path: "a.md", sha256: sha256("skill a"), bytes: "skill a".length }],
      unreadable: [],
    })),
  );

  // A missing resource is explicit, not omitted.
  const setup = entries.get("repo:.boop/setup.yaml");
  assert.ok(setup);
  assert.equal(setup.present, false);

  // Frozen durable-store inputs are represented, not silently dropped.
  const indexStats = { fileCount: 3, symbolCount: 9, dbSizeBytes: 100, indexMs: 5 };
  const index = entries.get("index:tokenade");
  assert.ok(index);
  assert.equal(index.present, true);
  assert.equal(
    index.sha256,
    sha256(canonicalJson({
      available: false,
      stats: indexStats,
      index_sha256: sha256("index-bytes"),
    })),
  );
  assert.deepEqual(index.value, {
    stats: indexStats,
    index_sha256: sha256("index-bytes"),
  });
  const history = entries.get("git:history");
  assert.ok(history);
  assert.equal(history.present, true);
  assert.deepEqual(history.value, { commits: 2 });
  assert.equal(history.sha256, sha256(canonicalJson({ commits: ["commit-a", "commit-b"] })));
  const baseTree = entries.get("git:base-tree");
  assert.ok(baseTree);
  assert.equal(baseTree.present, true);
  assert.deepEqual(baseTree.value, { tree: "base-tree-sha" });
  assert.equal(baseTree.sha256, sha256(canonicalJson({ tree: "base-tree-sha" })));

  assert.ok(built.manifest.live_gaps.includes("BOOP_REVIEW_INCLUDE"));
  assert.ok(!built.manifest.live_gaps.includes("PR_OWNER"));
  assert.equal(built.digest, sha256(built.bytes));
  assert.equal(new TextDecoder().decode(built.bytes), canonicalJson(built.manifest));

  // The digest is over the canonical bytes, and the same inputs hash the
  // same way.
  const again = await buildInputManifest(testCtx(), deps, {
    tokenadeIndexStats: { fileCount: 3, symbolCount: 9, dbSizeBytes: 100, indexMs: 5 },
  }, "2026-11-13T00:00:00.000Z");
  assert.equal(again.digest, built.digest);
  assert.equal(again.digest, sha256(again.bytes));
  assert.equal(new TextDecoder().decode(again.bytes), canonicalJson(again.manifest));
});

test("buildConfigurationManifest records resolved model, flags, and budgets (#1003)", () => {
  const built = buildConfigurationManifest(testCtx(), testDeps({}), "2026-11-13T00:00:00.000Z");
  const config = built.manifest.configuration as Record<string, any>;
  assert.equal(config.model.run, "vendor/model");
  assert.equal(config.model.decision, "typesafe/jev");
  assert.deepEqual(config.flags, { chunking: true });
  assert.equal(config.budgets.job_deadline_secs, 1500);
  assert.equal(config.budgets.chunk_max_files, "20");
  assert.equal(config.limits.step_cap, 10);
  assert.equal(config.ste.enabled, true);
  assert.equal(built.digest, sha256(built.bytes));
  assert.equal(new TextDecoder().decode(built.bytes), canonicalJson(built.manifest));
});

test("recordFreeze records both manifests once and keeps explicit missing status (#1003)", async () => {
  const calls: { kind: string; digest: string; inputCount: number }[] = [];
  const artifacts = {
    recordManifest: async (entry: { kind: "input" | "configuration"; digest: string; inputCount: number }) => {
      calls.push({ kind: entry.kind, digest: entry.digest, inputCount: entry.inputCount });
      // The configuration blob fails read-back; the input one verifies.
      return entry.kind === "input"
        ? { verified: true, missing: false, digest: entry.digest, key: "k-input" }
        : { verified: false, missing: true, digest: entry.digest, key: "k-config" };
    },
  };
  const state: State = {};
  const deps = testDeps({}, artifacts);
  const status = await recordFreeze(testCtx(), deps, state);
  assert.ok(status);
  assert.equal(status.input.verified, true);
  assert.equal(status.configuration.missing, true);
  assert.equal(state.freezeRecorded, true);
  assert.equal(state.freeze, status);
  assert.deepEqual(calls.map((call) => call.kind).sort(compareCodeUnit), ["configuration", "input"]);

  // Idempotent: the second call does not record again.
  const again = await recordFreeze(testCtx(), deps, state);
  assert.equal(again, status);
  assert.equal(calls.length, 2);
});

test("recordFreeze is explicit when no artifact runtime is wired (#1003)", async () => {
  const state: State = {};
  const status = await recordFreeze(testCtx(), testDeps({}), state);
  assert.equal(status, null);
  assert.equal(state.freezeRecorded, true);
  // #1005: the attempt digests are derived from the built manifests, not
  // from the recording result. A missing artifact runtime must not leave
  // an acquired attempt unbound to its inputs.
  assert.ok(state.freezeAttempt?.input, "the input digest must survive a missing artifact runtime");
  assert.equal(state.freezeAttempt?.input.length, 64);
  assert.ok(state.freezeAttempt?.configuration);
  assert.equal(state.freezeAttempt?.configuration.length, 64);
});

test("directory manifests name unreadable children instead of omitting them (#1003)", async () => {
  const deps = testDeps({ "/repo/.boop/skills/ok.md": "ok" });
  deps.fs.readdir = async (path: string) => {
    if (path === "/repo/.boop/skills") return ["locked.md", "ok.md"];
    throw new Error(`not a directory: ${path}`);
  };
  deps.fs.readFile = async (path: string) => {
    if (path.endsWith("/ok.md")) return "ok";
    throw new Error(`unreadable: ${path}`);
  };

  const built = await buildInputManifest(testCtx(), deps, {}, "2026-11-13T00:00:00.000Z");
  const skills = built.manifest.entries.find((entry) => entry.id === "repo:.boop/skills");
  assert.ok(skills);
  assert.equal(skills.present, true);
  assert.deepEqual(skills.files?.map((file) => file.path), ["ok.md"]);
  assert.deepEqual(skills.unreadable, ["locked.md"]);
});

test("scopeSubStage records the resolved scope at the freeze boundary (#1003)", async () => {
  const ctx = testCtx();
  delete ctx.scope;
  const recorded: { kind: string; manifest: Record<string, unknown>; scope: string | undefined }[] = [];
  const artifacts = {
    recordManifest: async (entry: { kind: "input" | "configuration"; bytes: Uint8Array; digest: string }) => {
      recorded.push({
        kind: entry.kind,
        manifest: JSON.parse(new TextDecoder().decode(entry.bytes)) as Record<string, unknown>,
        // The manifest must be captured after the scope is resolved, so a
        // wiring regression cannot record a manifest with no range/files.
        scope: (ctx.scope as { range?: string } | undefined)?.range,
      });
      return { verified: true, missing: false, digest: entry.digest, key: `k-${entry.kind}` };
    },
  };

  const deps = testDeps({}, artifacts);
  deps.execFile = (async (_cmd: string, args: string[]) => {
    if (args.includes("--name-only")) return { stdout: "a.ts\nb.ts\n", stderr: "", exitCode: 0 };
    if (args.includes("--numstat")) return { stdout: "1\t0\ta.ts\n2\t1\tb.ts\n", stderr: "", exitCode: 0 };
    if (args.includes("log")) return { stdout: "commit-a\n", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse") return { stdout: "tree-sha\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as unknown as Deps["execFile"];

  const state: State = {};
  await scopeSubStage(ctx, deps, {} as Overrides, state);

  assert.equal(ctx.scope?.range, "main...abc1234");
  assert.deepEqual(ctx.scope?.changedFiles, ["a.ts", "b.ts"]);
  assert.ok(state.freeze);
  assert.equal(recorded.length, 2);
  const input = recorded.find((entry) => entry.kind === "input");
  assert.ok(input);
  const run = input.manifest.run as { diff_range?: string; changed_files?: string[] };
  assert.equal(input.scope, "main...abc1234");
  assert.equal(run.diff_range, "main...abc1234");
  assert.deepEqual(run.changed_files, ["a.ts", "b.ts"]);
});

// --- replaceAnglePlaceholders: differential pin --------------------------
//
// The linear scan replaced `/<[^>]+>/g`. The reference below is the old
// regex, kept here so a future divergence fails this test instead of
// surviving on a comment.

/** The pre-rewrite reference: the regex the linear scan replaced. */
function replaceAnglePlaceholdersReference(text: string): string {
  return text.replace(/<[^>]+>/g, ".+");
}

/** A deterministic LCG (no Math.random) for the differential fuzz. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("replaceAnglePlaceholders is exactly the regex it replaced", () => {
  const curated = [
    "",
    "<>",
    "<",
    "<a",
    "<a>",
    "<a<>b>",
    "<<>>",
    "<a>b",
    "<<<>>>",
    "<".repeat(1000),
    "<>".repeat(500),
    "x<y>z<w>",
    "<a><b>",
    "><",
    "<>x<>",
  ];
  for (const text of curated) {
    assert.equal(
      replaceAnglePlaceholders(text),
      replaceAnglePlaceholdersReference(text),
      JSON.stringify(text),
    );
  }
  const random = lcg(0x5eed);
  const alphabet = ["<", ">", "a", "b", "=", "\n", " ", ".", "+"];
  for (let i = 0; i < 2000; i++) {
    const target = Math.floor(random() * 121);
    let text = "";
    while (text.length < target) {
      text += alphabet[Math.floor(random() * alphabet.length)]!;
    }
    text = text.slice(0, 120);
    assert.equal(
      replaceAnglePlaceholders(text),
      replaceAnglePlaceholdersReference(text),
      JSON.stringify(text),
    );
  }
});
