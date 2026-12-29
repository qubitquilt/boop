// BOOP-305: the per-language rule layer.
//
// The layer is a second prompt layer, not a second skill catalog. The
// contract this file pins:
//
//   1. A rule file declares its language and its globs; the catalog
//      is the directory, so there is no index to keep in step.
//   2. For a given path, the FIRST matching rule file wins it.
//   3. The language layer merges OVER the system layer — the skill
//      contract and the skill's checklist come first.
//   4. The matcher agrees with the CLI's Go port, or the CLI's
//      `boop rules check` would explain a resolution the runner does
//      not perform.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as realFs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  loadRuleCatalog,
  parseRuleFile,
  renderRuleBlock,
  resolveRules,
  selectRuleBindings,
  type RuleCatalog,
} from "./rules.ts";
import { matchGlobs } from "../selection.ts";
import { runExperts } from "../experts.ts";
import { compareCodeUnit } from "../strings.ts";

const RULE_FILE = [
  "---",
  "language: typescript",
  'globs: "*.ts,*.tsx"',
  "---",
  "",
  "# TypeScript Rules",
  "",
  "- A cast that silences a real mismatch.",
].join("\n");

test("parseRuleFile reads the language, the globs, and the body", () => {
  const rule = parseRuleFile("typescript.md", RULE_FILE);
  assert.ok(rule, "the rule file must parse");
  assert.equal(rule.language, "typescript");
  assert.deepEqual(rule.globs, ["*.ts", "*.tsx"]);
  assert.equal(rule.source, "typescript.md");
  assert.match(rule.body, /A cast that silences a real mismatch/);
  // The frontmatter is metadata, not content: it must not ride along
  // into the prompt.
  assert.doesNotMatch(rule.body, /globs:/);
});

test("parseRuleFile rejects a file that is not a rule", () => {  // No language.
  assert.equal(parseRuleFile("x.md", "---\nglobs: \"*.ts\"\n---\n\nbody"), null);
  // No globs.
  assert.equal(parseRuleFile("x.md", "---\nlanguage: go\n---\n\nbody"), null);
  // No frontmatter at all.
  assert.equal(parseRuleFile("x.md", "just a body"), null);
  // Frontmatter but no body.
  assert.equal(parseRuleFile("x.md", "---\nlanguage: go\nglobs: \"*.go\"\n---\n"), null);
});

test("parseRuleFile keeps a brace glob whole", () => {
  // The matcher understands `{a,b}`, so a frontmatter that carries
  // one has to survive the parse. A bare comma split would break it
  // into two globs that match nothing — and the shared fixture
  // claims the matcher handles that form.
  const rule = parseRuleFile(
    "x.md",
    '---\nlanguage: typescript\nglobs: "{*.ts,*.tsx}"\n---\n\nbody',
  );
  assert.ok(rule);
  assert.deepEqual(rule.globs, ["{*.ts,*.tsx}"]);
  // And the whole glob still matches.
  assert.equal(matchGlobs("a.tsx", rule.globs), "{*.ts,*.tsx}");
});

test("loadRuleCatalog reads the directory and skips what is not a rule", async () => {
  const files: Record<string, string> = {
    "typescript.md": RULE_FILE,
    "go.md": "---\nlanguage: go\nglobs: \"*.go\"\n---\n\n# Go Rules\n\n- A defer in a loop.",
    "notes.txt": "not a rule",
    "broken.md": "---\nlanguage: nothing\n---\n\nno globs",
  };
  const catalog = await loadRuleCatalog(
    {
      readFile: async (p: string) => {
        const name = p.split("/").pop()!;
        const body = files[name];
        if (body === undefined) throw new Error("ENOENT");
        return body;
      },
      readdir: async () => Object.keys(files),
    },
    "/config/skills/boop/rules",
  );
  assert.deepEqual(
    catalog.files.map((f) => f.language),
    ["go", "typescript"],
    "the catalog is ordered by language, so the resolution order is stable",
  );
});

test("loadRuleCatalog survives a missing rules directory", async () => {
  const catalog = await loadRuleCatalog(
    {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      readdir: async () => {
        throw new Error("ENOENT");
      },
    },
    "/config/skills/boop/rules",
  );
  // An unreadable rules directory leaves the layer inert. It must
  // never throw — the layer sharpens a prompt, it does not decide
  // the review.
  assert.deepEqual(catalog.files, []);
});

test("loadRuleCatalog without a readdir seam yields an empty catalog and logs why", async () => {
  // An unwired readdir must not fail the layer, but it must not be
  // silent either: a silent empty catalog reads downstream as "no
  // rule files exist" while the mount holds them.
  const logs: Array<{ stage: string; msg: string }> = [];
  const catalog = await loadRuleCatalog(
    {
      readFile: async () => RULE_FILE,
    },
    "/config/skills/boop/rules",
    (stage, msg) => logs.push({ stage, msg }),
  );
  assert.deepEqual(catalog.files, []);
  assert.deepEqual(
    logs,
    [{ stage: "rules", msg: "no readdir in the fs seam; the rule layer is inert" }],
    "the missing-readdir dropout must be diagnosable, not silent",
  );
});

const CATALOG: RuleCatalog = {
  files: [
    { language: "go", globs: ["*.go"], body: "# Go Rules", source: "go.md" },
    {
      language: "typescript",
      globs: ["*.ts", "*.tsx"],
      body: "# TypeScript Rules",
      source: "typescript.md",
    },
  ],
};

test("resolveRules gives a path to the first rule file that matches it", () => {
  const bindings = resolveRules(CATALOG, ["cmd/main.go", "src/a.ts"]);
  assert.deepEqual(
    bindings.map((b) => [b.language, b.paths]),
    [
      ["go", ["cmd/main.go"]],
      ["typescript", ["src/a.ts"]],
    ],
  );
});

test("resolveRules leaves a path that matches nothing unbound", () => {
  const bindings = resolveRules(CATALOG, ["README.md"]);
  assert.deepEqual(bindings, []);
});

test("resolveRules returns the bindings in catalog order, not path order", () => {
  // The merged prompt must not depend on the order the paths
  // happened to arrive in: the catalog order is the declaration
  // order, and it is the same order every run and every
  // implementation sees.
  const bindings = resolveRules(CATALOG, ["src/a.ts", "cmd/main.go"]);
  assert.deepEqual(
    bindings.map((b) => b.language),
    ["go", "typescript"],
  );
});

test("resolveRules gives an overlapping path to the first matching rule file", () => {
  const overlapping: RuleCatalog = {
    files: [
      { language: "first", globs: ["*.ts"], body: "a", source: "first.md" },
      { language: "second", globs: ["*.ts"], body: "b", source: "second.md" },
    ],
  };
  const bindings = resolveRules(overlapping, ["a.ts"]);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0]!.language, "first");
});

test("selectRuleBindings narrows the layer to one pass's scope", () => {
  const bindings = resolveRules(CATALOG, ["cmd/main.go", "src/a.ts"]);
  const scoped = selectRuleBindings(bindings, ["src/a.ts"]);
  assert.deepEqual(
    scoped.map((b) => b.language),
    ["typescript"],
    "a pass whose scope holds no Go file must not carry the Go checklist",
  );
  // An empty scope means "no scope" — the whole run is in play.
  assert.equal(selectRuleBindings(bindings, []).length, 2);
  assert.equal(selectRuleBindings(bindings, undefined).length, 2);
  assert.deepEqual(selectRuleBindings(undefined, ["a.ts"]), []);
});

test("renderRuleBlock names the language and the files the checklist covers", () => {
  const bindings = resolveRules(CATALOG, ["cmd/main.go"]);
  const block = renderRuleBlock(bindings);
  assert.match(block, /### go — cmd\/main\.go/);
  assert.match(block, /# Go Rules/);
  assert.equal(renderRuleBlock([]), "");
});

test("the language layer merges OVER the skill contract (BOOP-305)", async () => {
  const calls: Array<{ system?: string }> = [];
  const deps = {
    callOpenRouter: async (_prompt: string, opts: { system?: string }) => {
      calls.push(opts);
      return {
        text: '{"findings": []}',
        model: "test-model",
        usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
      };
    },
    fs: {
      readFile: async (p: string) =>
        p.endsWith("_contract.md")
          ? "CONTRACT-TIER-VOICE"
          : "SKILL-CHECKLIST",
    },
    postStatus: async () => {},
    env: {},
    log: () => {},
    errlog: () => {},
  };
  await runExperts(
    ["silent-fallbacks"],
    {
      paths: { configSrc: "/tmp" },
      openrouterModel: "minimax/minimax-m3",
      ruleBindings: resolveRules(CATALOG, ["src/a.ts"]),
    },
    deps,
  );
  assert.equal(calls.length, 1);
  const system = calls[0]!.system ?? "";
  const contract = system.indexOf("CONTRACT-TIER-VOICE");
  const skill = system.indexOf("SKILL-CHECKLIST");
  const rules = system.indexOf("# TypeScript Rules");
  assert.ok(contract >= 0, "the skill contract must be in the system prompt");
  assert.ok(skill >= 0, "the skill's own checklist must be in the system prompt");
  assert.ok(rules >= 0, "the language layer must be in the system prompt");
  assert.ok(
    contract < skill && skill < rules,
    "the merge order is the system layer first (contract, then the skill checklist) and the per-file language layer over it",
  );
});

test("the expert prompt is unchanged when the rule layer is off", async () => {
  const calls: Array<{ system?: string }> = [];
  const deps = {
    callOpenRouter: async (_prompt: string, opts: { system?: string }) => {
      calls.push(opts);
      return {
        text: '{"findings": []}',
        model: "test-model",
        usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
      };
    },
    fs: {
      readFile: async (p: string) =>
        p.endsWith("_contract.md") ? "CONTRACT" : "SKILL",
    },
    postStatus: async () => {},
    env: {},
    log: () => {},
    errlog: () => {},
  };
  await runExperts(
    ["silent-fallbacks"],
    { paths: { configSrc: "/tmp" }, openrouterModel: "m" },
    deps,
  );
  assert.equal(calls[0]!.system, "CONTRACT\n\n---\n\nSKILL");
});

// The cross-language contract. The runner matches with
// lib/selection.ts's matchGlobs; the CLI's `boop rules check` matches
// with the Go port in apps/cli/internal/rules. Both suites read the
// same file, so a change to one matcher that the other does not make
// fails one of the two suites.
//
// The fixture sits beside the rules directory both implementations
// read: it is the contract for the data next to it, not a file that
// belongs to the runner's production tree.
const FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../../../k8s/base/runner-config/skills/boop/rules/_resolution.json",
        import.meta.url,
      ),
    ),
    "utf8",
  ),
) as { cases: Array<{ path: string; globs: string[]; expected: number }> };

test("the matcher answers the shared resolution fixture", () => {
  for (const c of FIXTURE.cases) {
    const winner = matchGlobs(c.path, c.globs);
    const index = winner === null ? -1 : c.globs.indexOf(winner);
    assert.equal(
      index,
      c.expected,
      `${c.path} against [${c.globs.join(", ")}]: got ${winner ?? "no match"}, want index ${c.expected}`,
    );
  }
});

// The rules the repo actually ships. The catalog IS the directory, so
// a frontmatter drift in a shipped file resolves to zero bindings —
// and a suite that only ever reads a literal catalog cannot see it.
const REAL_RULES_DIR = fileURLToPath(
  new URL("../../../../k8s/base/runner-config/skills/boop/rules", import.meta.url),
);

test("the shipped rule files load and resolve", async () => {
  const catalog = await loadRuleCatalog(
    realFs as unknown as Parameters<typeof loadRuleCatalog>[0],
    REAL_RULES_DIR,
  );
  // The EXPECTED language set, not "whatever survived the parse". A
  // file whose frontmatter drifts is skipped by the loader, so a
  // suite that only inspects what survived cannot see it: the
  // directory is not empty, and every file that made it in is fine.
  // The set is what catches the dropped one.
  assert.deepEqual(
    catalog.files.map((f) => f.language).sort(compareCodeUnit),
    ["go", "javascript", "python", "rust", "typescript"],
    "the shipped rule files must name exactly these languages",
  );
  for (const f of catalog.files) {
    assert.ok(f.language, `${f.source} must name a language`);
    assert.ok(f.globs.length > 0, `${f.source} must name its globs`);
    assert.ok(f.body.length > 0, `${f.source} must carry a body`);
  }
  // One path per language resolves to that language's rule. A file
  // that parsed but binds to nothing is as inert as one that did not
  // parse at all.
  for (const [path, language] of [
    ["src/app.ts", "typescript"],
    ["src/app.js", "javascript"],
    ["cmd/main.go", "go"],
    ["script.py", "python"],
    ["src/main.rs", "rust"],
  ] as const) {
    const [rule] = resolveRules(catalog, [path]);
    assert.ok(rule, `${path} must resolve to a rule`);
    assert.equal(rule.language, language, `${path} must resolve to the ${language} rule`);
  }
  // A TypeScript file resolves to the TypeScript rule, and a Go file
  // to the Go rule.
  const bindings = resolveRules(catalog, ["src/app.ts", "cmd/main.go"]);
  assert.deepEqual(
    bindings.map((b) => b.language).sort(compareCodeUnit),
    ["go", "typescript"],
  );
});

test("a chunk holding no Go file drops the Go checklist", async () => {
  const catalog = await loadRuleCatalog(
    realFs as unknown as Parameters<typeof loadRuleCatalog>[0],
    REAL_RULES_DIR,
  );
  const bindings = resolveRules(catalog, ["src/app.ts", "cmd/main.go"]);
  const scoped = selectRuleBindings(bindings, ["src/app.ts"]);
  assert.deepEqual(
    scoped.map((b) => b.language),
    ["typescript"],
    "a pass whose scope holds no Go file must not carry the Go checklist",
  );
});

test("a binding with many paths names twelve and counts the rest", () => {
  const paths = Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`);
  const block = renderRuleBlock(resolveRules(CATALOG, paths));
  assert.match(block, /\+1 more/);
  const named = block.match(/src\/f\d+\.ts/g) ?? [];
  assert.equal(named.length, 12, "twelve paths are named; the rest are counted");
});
