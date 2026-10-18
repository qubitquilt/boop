import { test } from "node:test";
import assert from "node:assert/strict";

import {
  EVIDENCE_MAX_CHARS,
  EVIDENCE_TOTAL_CHARS,
  buildEvidencePack,
  extractIdentifiers,
} from "./evidence.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

const ctx = {
  prOwner: "acme",
  prRepo: "boop",
  prNumber: 7,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  openrouterModel: "test-model",
} as Ctx;

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "error-handling",
    severity: "follow-up",
    title: "Unguarded parse",
    body: "`parsePayload` can throw on malformed input.",
    path: "src/handler.ts",
    line: 3,
    ...over,
  };
}

function deps(over: {
  files?: Record<string, string>;
  grep?: (args: string[]) => string | null;
} = {}): Deps {
  const files = over.files ?? {};
  return {
    log: () => {},
    errlog: () => {},
    fs: {
      readFile: async (p: string) => {
        const key = Object.keys(files).find((k) => p.endsWith(k));
        if (!key) throw new Error("ENOENT");
        return files[key] as string;
      },
      writeFile: async () => {},
      unlink: async () => {},
      rm: async () => {},
      mkdir: async () => {},
    },
    execFile: async (_cmd: string, args: string[]) => {
      const out = over.grep?.(args);
      if (out == null) {
        // `git grep` exits 1 on a genuine no-match. The extractor must
        // read that as a real zero, not a degraded search.
        throw Object.assign(new Error("exit 1"), { code: 1 });
      }
      return { stdout: out };
    },
    paths: {
      repoDir: "/work/repo",
      configSrc: "",
      netrc: "",
      gitconfig: "",
    },
  } as unknown as Deps;
}

test("extractIdentifiers prefers backticked code and ignores prose words", () => {
  // `payload` is only reachable through the backticked pass: the prose
  // fallback deliberately ignores plain lowercase words. With the
  // backticked loop deleted this list would be just handleRequest.
  const ids = extractIdentifiers(
    "Unguarded `payload` call",
    "handleRequest is reached from a plain value.",
  );
  assert.deepEqual(ids, ["payload", "handleRequest"]);
});

test("extractIdentifiers dedupes case-insensitively and caps the list", () => {
  const ids = extractIdentifiers(
    "`Alpha` `alpha` `BetaOne` `GammaTwo` `DeltaThree` `EpsilonFour` `ZetaFive` `EtaSix`",
    "",
  );
  assert.equal(ids.length, 6);
  assert.deepEqual(new Set(ids.map((i) => i.toLowerCase())).size, ids.length);
});

test("buildEvidencePack extracts the code window, imports, mentions and dependents", async () => {
  const source = [
    "import { parsePayload } from './parse';",
    "",
    "export function handleRequest(raw: string) {",
    "  return parsePayload(raw);",
    "}",
    "",
  ].join("\n");
  const greps: string[][] = [];
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": source },
      grep: (args) => {
        greps.push(args);
        if (args[0] === "grep" && args.includes("parsePayload")) {
          return [
            "src/handler.ts:4:   return parsePayload(raw);",
            "src/router.ts:9:  parsePayload(body)",
          ].join("\n");
        }
        if (args[0] === "grep" && args.at(-1) === "handler.ts") {
          return [
            "docs/handler.md:1: handler notes",
            'src/index.ts:2: import { h } from "./handler.ts"',
          ].join("\n");
        }
        return null;
      },
    }),
  );
  const text = pack.get("B-1") ?? "";
  assert.match(text, /code at src\/handler\.ts:3/);
  assert.match(text, /^\s+4 \|   return parsePayload\(raw\)/m);
  assert.match(text, /imports in src\/handler\.ts\nimport \{ parsePayload \}/);
  assert.match(text, /mentions of `parsePayload`\nsrc\/router\.ts:9:/);
  // The grep hit inside the finding's own file is dropped (the code
  // window already carries it).
  assert.doesNotMatch(text, /src\/handler\.ts:4:/);
  // Dependents rank the import-looking hit first, and the bare stem is
  // never a search candidate (it buries the real importer in noise).
  assert.match(text, /dependents of src\/handler\.ts\nsrc\/index\.ts\ndocs\/handler\.md/);
  assert.equal(greps.some((a) => a.at(-1) === "handler"), false);
});

test("buildEvidencePack skips findings without a usable anchor", async () => {
  const pack = await buildEvidencePack(
    [
      finding({ id: "no-path", path: undefined }),
      finding({ id: "line-zero", line: 0 }),
      finding({ id: "no-line", line: undefined }),
    ],
    ctx,
    deps(),
  );
  assert.equal(pack.size, 0);
});

test("buildEvidencePack degrades to an empty map without a repo", async () => {
  const d = deps();
  delete (d as { paths?: unknown }).paths;
  const pack = await buildEvidencePack([finding()], ctx, d);
  assert.equal(pack.size, 0);
});

test("buildEvidencePack caps one finding's pack", async () => {
  const ids = ["alphaOne", "betaTwo", "gammaThree", "deltaFour", "epsilonFive", "zetaSix"];
  const body = ids.map((id) => `\`${id}\``).join(" ");
  const long = "x".repeat(190);
  const pack = await buildEvidencePack(
    [finding({ body })],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: (args) => {
        if (args[0] !== "grep") return null;
        return Array.from({ length: 4 }, (_, i) => `src/a${i}.ts:1: ${long}`).join("\n");
      },
    }),
  );
  const text = pack.get("B-1") ?? "";
  assert.ok(text.length <= EVIDENCE_MAX_CHARS, `pack ${text.length} chars`);
  assert.match(text, /evidence truncated/);
});

test("one unreadable finding does not erase another finding's pack", async () => {
  const pack = await buildEvidencePack(
    [finding({ id: "broken", path: "src/missing.ts" }), finding({ id: "ok" })],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: () => null,
    }),
  );
  // A deleted/unreadable file is itself evidence ("could not be read"),
  // not a silent absence; the other finding still gets its pack.
  assert.match(pack.get("broken") ?? "", /could not be read/);
  assert.match(pack.get("ok") ?? "", /code at src\/handler\.ts:3/);
});

test("the batch budget holds for a 40-finding run", async () => {
  const long = "x".repeat(190);
  const findings = Array.from({ length: 40 }, (_, i) =>
    finding({ id: `F-${i}`, body: "`parsePayload` `handleRequest`" }),
  );
  const pack = await buildEvidencePack(
    findings,
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: () =>
        Array.from({ length: 4 }, (_, i) => `src/a${i}.ts:1: ${long}`).join("\n"),
    }),
  );
  assert.equal(pack.size, 40, "every finding in the batch should get a pack");
  const total = [...pack.values()].reduce((n, text) => n + text.length, 0);
  assert.ok(total > 0, "an empty map would pass an upper bound vacuously");
  assert.ok(
    total <= EVIDENCE_TOTAL_CHARS,
    `batch packs = ${total} chars, want <= ${EVIDENCE_TOTAL_CHARS}`,
  );
});

test("a failed grep is marked unknown, not reported as no mentions", async () => {
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: () => {
        throw Object.assign(new Error("timeout"), { code: 2 });
      },
    }),
  );
  assert.match(
    pack.get("B-1") ?? "",
    /mentions of `parsePayload`\n\(grep failed; treat as unknown, not absent\)/,
  );
});

test("a denied path contributes no file content, including grep hit text", async () => {
  const pack = await buildEvidencePack(
    [finding({ path: ".boop/setup.yaml", line: 1 })],
    ctx,
    deps({
      files: { ".boop/setup.yaml": "secret: value\n" },
      grep: (args) => {
        if (args[0] !== "grep") return null;
        return [
          ".boop/setup.yaml:1: secret: value",
          "src/router.ts:9: parsePayload(body)",
        ].join("\n");
      },
    }),
  );
  const text = pack.get("B-1") ?? "";
  assert.match(text, /read deny list; code window omitted/);
  assert.doesNotMatch(text, /secret: value/);
  // A normal file's mention still lands; the filter is per file.
  assert.match(text, /src\/router\.ts:9:/);
});

test("a genuine no-match grep is not marked as a failed search", async () => {
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: () => null, // helper throws code 1
    }),
  );
  assert.doesNotMatch(pack.get("B-1") ?? "", /grep failed/);
});

test("a failed dependent search is marked even when a partial list survives", async () => {
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: (args) => {
        if (args[0] !== "grep") return null;
        if (args.at(-1) === "handler.ts") {
          return "src/index.ts:2: import { h } from \"./handler.ts\"";
        }
        // The full-path candidate fails; the basename candidate found one.
        throw Object.assign(new Error("timeout"), { code: 2 });
      },
    }),
  );
  const text = pack.get("B-1") ?? "";
  assert.match(text, /dependents of src\/handler\.ts\nsrc\/index\.ts/);
  assert.match(text, /dependent search incomplete; treat as unknown/);
});

test("a root-level file does not search its bare stem", async () => {
  const greps: string[][] = [];
  await buildEvidencePack(
    [finding({ path: "handler.ts" })],
    ctx,
    deps({
      files: { "handler.ts": "const x = 1;\n" },
      grep: (args) => {
        greps.push(args);
        return null;
      },
    }),
  );
  assert.equal(greps.some((a) => a.at(-1) === "handler"), false);
  assert.equal(greps.some((a) => a.at(-1) === "handler.ts"), true);
});

test("a denied grep hit is filtered for a normal finding path", async () => {
  // The deny branch must run for the hit's file, not because the finding
  // itself is denied. This is the path #566 review 3 called out.
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: (args) => {
        if (args[0] !== "grep") return null;
        return [
          ".boop/setup.yaml:1: secret: value",
          "src/router.ts:9: parsePayload(body)",
        ].join("\n");
      },
    }),
  );
  const text = pack.get("B-1") ?? "";
  assert.doesNotMatch(text, /secret: value/);
  assert.match(text, /src\/router\.ts:9:/);
});

test("a truncated pack keeps its degrade marker", async () => {
  // The per-finding share is 400 at 40 findings; the marker must sit
  // before the body so clamp cannot drop it.
  const long = "x".repeat(190);
  const findings = Array.from({ length: 40 }, (_, i) =>
    finding({ id: `F-${i}`, body: "`parsePayload` `handleRequest`" }),
  );
  const pack = await buildEvidencePack(
    findings,
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: () => {
        throw Object.assign(new Error("timeout"), { code: 2 });
      },
    }),
  );
  for (const text of pack.values()) {
    assert.match(text, /grep failed; treat as unknown/);
    assert.ok(text.length <= 400, `pack ${text.length} chars`);
  }
});

test("a fully failed dependents search keeps its owner header", async () => {
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": "const x = 1;\n" },
      grep: (args) => {
        if (args[0] !== "grep") return null;
        throw Object.assign(new Error("timeout"), { code: 2 });
      },
    }),
  );
  assert.match(
    pack.get("B-1") ?? "",
    /dependents of src\/handler\.ts\n\(dependent search failed; treat as unknown, not absent\)/,
  );
});
