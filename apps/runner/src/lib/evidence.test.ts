import { test } from "node:test";
import assert from "node:assert/strict";

import {
  EVIDENCE_MAX_CHARS,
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
      if (out == null) throw new Error("exit 1");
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
  const ids = extractIdentifiers(
    "Unguarded `parsePayload` call",
    "parsePayload is reached from handleRequest and returns a plain value.",
  );
  assert.deepEqual(ids, ["parsePayload", "handleRequest"]);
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
  const pack = await buildEvidencePack(
    [finding()],
    ctx,
    deps({
      files: { "src/handler.ts": source },
      grep: (args) => {
        if (args[0] === "grep" && args.includes("parsePayload")) {
          return "src/router.ts:9:  parsePayload(body)\n";
        }
        if (args[0] === "grep" && args.at(-1) === "src/handler") {
          return "src/index.ts\n";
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
  assert.match(text, /dependents of src\/handler\.ts\nsrc\/index\.ts/);
  // The finding's own file never appears as its own dependent/mention.
  assert.doesNotMatch(text, /src\/handler\.ts:3:.*parsePayload\(raw\)/);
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
