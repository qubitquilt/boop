// BOOP-1002: the prompt-input inventory contract.
//
// The inventory lives in `prompt_inputs.ts`; the freeze contract is
// clause C10 of docs/workflow-contract.md. This test makes both
// executable:
//
//   - every environment read in `src/` is classified (prompt input, or
//     deliberately not one); computed-key reads are enumerated
//     explicitly because the classifier cannot see their names;
//   - every feature flag the runner consumes is in the inventory;
//   - every post-freeze stage has a manifest, and its direct environment
//     reads and declared reader calls stay inside it;
//   - every live (non-frozen) input has a known gap with an owner.
//
// The stage scan is intentionally shallow: it does not follow a helper
// body, so a new reader must be added to STAGE_ENV_READERS or
// STAGE_RESOURCE_READERS to be attributed to a stage. Global
// classification alone does not attribute the read; the gap assertion
// still covers every input marked live.
//
// The document and the code are checked in both directions so neither
// can move alone.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { REVIEW_SUB_STAGES, STAGES } from "./workflow.ts";
import { RUNNER_FEATURE_FLAG_KEYS } from "./flags.ts";
import {
  COMPUTED_ENV_ACCESS,
  FREEZE_MANIFEST,
  FREEZE_STAGE_ID,
  INDIRECT_ENV_READS,
  KNOWN_GAPS,
  NON_PROMPT_ENV,
  PROMPT_INPUTS,
  STAGE_ENV_READERS,
  STAGE_RESOURCE_READERS,
  type PromptInput,
} from "./prompt_inputs.ts";
import type { Stage } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../../docs/workflow-contract.md", import.meta.url),
);
const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The prefixes the global scan classifies. */
const SCANNED_ENV_PREFIX = /^(BOOP_|OPENROUTER_|PR_|GITHUB_APP_)/;

/**
 * Blank out comments while preserving offsets, so a comment that
 * mentions an env var is not mistaken for a read. Strings are copied
 * through untouched: the scan exists to see string-literal env names,
 * and a `/*` inside a prose string must not start a comment.
 */
function stripComments(text: string): string {
  let out = "";
  let i = 0;
  let state: "normal" | "line" | "block" | "single" | "double" | "template" =
    "normal";
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (state === "normal") {
      if (ch === "/" && next === "/") {
        out += "  ";
        i += 2;
        state = "line";
        continue;
      }
      if (ch === "/" && next === "*") {
        out += "  ";
        i += 2;
        state = "block";
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      i++;
      continue;
    }
    if (state === "line") {
      out += ch === "\n" ? "\n" : " ";
      if (ch === "\n") state = "normal";
      i++;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out += "  ";
        i += 2;
        state = "normal";
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    // Inside a string or template literal: copy everything, honouring
    // escapes so a quote cannot close the string early.
    if (ch === "\\") {
      out += ch;
      if (i + 1 < text.length) out += text[i + 1];
      i += 2;
      continue;
    }
    if (
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`")
    ) {
      state = "normal";
    }
    out += ch;
    i++;
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const SOURCES = sourceFiles(SRC_ROOT).map((file) => ({
  file,
  text: stripComments(readFileSync(file, "utf8")),
}));

/** Environment names read literally in the runner source. */
function scannedEnvNames(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const pattern =
    /(?:process\.env|(?:deps\.)?env)\s*(?:\?\.|\.)\s*([A-Z][A-Z0-9_]*)|(?:process\.env|(?:deps\.)?env)\s*\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
  for (const { file, text } of SOURCES) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1] ?? match[2];
      if (!name || !SCANNED_ENV_PREFIX.test(name)) continue;
      const files = found.get(name) ?? [];
      files.push(path.relative(SRC_ROOT, file));
      found.set(name, files);
    }
  }
  return found;
}

/** Computed-key environment reads in one source text. */
function computedReadsIn(text: string, rel: string): Map<string, number> {
  const found = new Map<string, number>();
  // `[\s\S]` so a key on its own line is still a computed read.
  const pattern = /(?:process\.env|(?:deps\.)?env)\s*\[([\s\S]+?)\]/g;
  for (const match of text.matchAll(pattern)) {
    const expression = match[1]!.trim();
    const at = match.index ?? 0;
    const after = text.slice(at + match[0].length);
    const before = text.slice(Math.max(0, at - 12), at);
    // A write or delete is not a read; the inventory classifies reads.
    if (/^\s*=(?!=)/.test(after)) continue;
    if (/\bdelete\s*$/.test(before)) continue;
    const key = `${rel}\u0000${expression}`;
    found.set(key, (found.get(key) ?? 0) + 1);
  }
  return found;
}

/** Computed-key environment reads, keyed by source path + expression. */
function computedEnvReads(): Map<string, number> {
  const found = new Map<string, number>();
  for (const { file, text } of SOURCES) {
    const rel = path.relative(SRC_ROOT, file);
    for (const [key, count] of computedReadsIn(text, rel)) {
      found.set(key, (found.get(key) ?? 0) + count);
    }
  }
  return found;
}

/** Is a computed access's cover id a non-prompt entry or family? */
function nonPromptCovers(id: string): boolean {
  return NON_PROMPT_ENV.some((entry) =>
    "prefix" in entry ? id === `${entry.prefix}*` : entry.ids.includes(id),
  );
}

/** Does any computed access use this cover id? */
function computedCovers(id: string): boolean {
  return COMPUTED_ENV_ACCESS.some((access) => access.covers.includes(id));
}

/** Does an inventory id cover an env name? `*` and `<...>` are families. */
function covers(id: string, name: string): boolean {
  if (id === name) return true;
  if (id.endsWith("*")) return name.startsWith(id.slice(0, -1));
  if (id.includes("<")) return name.startsWith(id.slice(0, id.indexOf("<")));
  return false;
}

const PROMPT_INPUT_IDS = new Set(PROMPT_INPUTS.map((input) => input.id));

function hasKnownGap(id: string): boolean {
  return KNOWN_GAPS.some((gap) => gap.ids.includes(id));
}

/** The function body of a top-level declaration, by name. */
function functionBody(file: string, name: string): string | null {
  const text = readFileSync(file, "utf8");
  const decl = new RegExp(`\\n(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = decl.exec(text);
  if (!match || match.index === undefined) return null;
  const start = match.index + 1;
  const rest = text.slice(start + 1);
  const next = rest.search(
    /\n(?:export |async function |function |const |let |type |interface |class )/,
  );
  return text.slice(start, next === -1 ? text.length : start + 1 + next);
}

const LIB_FILES = SOURCES.map((source) => source.file).filter((file) =>
  file.includes(`${path.sep}lib${path.sep}`),
);

function bodyFor(fnName: string): string {
  for (const file of LIB_FILES) {
    const body = functionBody(file, fnName);
    if (body) return body;
  }
  assert.fail(`could not find the source of ${fnName} in src/lib`);
}

type Collected = {
  env: Set<string>;
  resources: Set<string>;
  readsEnvironment: boolean;
};

function collectInputs(body: string): Collected {
  const text = stripComments(body);
  const envNames = new Set<string>();
  const resources = new Set<string>();

  for (const match of text.matchAll(
    /(?:process\.env|(?:deps\.)?env)\s*(?:\?\.|\.)\s*([A-Z][A-Z0-9_]*)/g,
  )) {
    if (match[1]) envNames.add(match[1]);
  }

  const calls = new Set<string>();
  for (const match of text.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
    if (match[1]) calls.add(match[1]);
  }
  for (const call of calls) {
    for (const id of STAGE_ENV_READERS[call] ?? []) envNames.add(id);
    for (const id of STAGE_RESOURCE_READERS[call] ?? []) resources.add(id);
  }

  return {
    env: envNames,
    resources,
    readsEnvironment: /\b(?:deps\.env|process\.env)\b/.test(text),
  };
}

function stageBody(stage: Stage, kind: "run" | "gate"): string {
  const name = stage[kind].name;
  assert.ok(name, `${stage.id}: the ${kind} must be a named function`);
  return bodyFor(name);
}

const freezeIndex = REVIEW_SUB_STAGES.findIndex((s) => s.id === FREEZE_STAGE_ID);
const sniffIndex = STAGES.findIndex((s) => s.id === "sniff");

it("the freeze and sniff stages are in their stage lists", () => {
  assert.notEqual(freezeIndex, -1, `${FREEZE_STAGE_ID} is not in REVIEW_SUB_STAGES`);
  assert.notEqual(sniffIndex, -1, "sniff is not in STAGES");
});

const POST_FREEZE_SUB_STAGES = REVIEW_SUB_STAGES.slice(freezeIndex + 1);
const POST_FREEZE_MACRO_STAGES = STAGES.slice(sniffIndex + 1);
const POST_FREEZE_STAGES: Array<Stage & { scope: "macro" | "sub" }> = [
  ...POST_FREEZE_SUB_STAGES.map((stage) => ({ ...stage, scope: "sub" as const })),
  ...POST_FREEZE_MACRO_STAGES.map((stage) => ({ ...stage, scope: "macro" as const })),
];

const CONTRACT_MARKDOWN = readFileSync(CONTRACT_PATH, "utf8");

type Contract = {
  contractVersion: number;
  freeze: {
    ticket: string;
    stage: string;
    manifestFile: string;
    proof: string;
    clause: string;
  };
  clauses: Array<{ id: string; title: string; tickets: string[] }>;
};

function extractContract(): Contract {
  const blocks = [...CONTRACT_MARKDOWN.matchAll(/```json\n([\s\S]*?)\n```/g)];
  assert.equal(
    blocks.length,
    1,
    `docs/workflow-contract.md must carry exactly one fenced json block, found ${blocks.length}`,
  );
  return JSON.parse(blocks[0][1]) as Contract;
}

const CONTRACT = extractContract();

describe("the prompt-input inventory classifies every source read", () => {
  it("every scanned environment read is an input or explicitly not one", () => {
    const envNames = scannedEnvNames();
    assert.ok(envNames.size > 0, "the source scan found no environment reads");

    for (const [name, files] of envNames) {
      const covered =
        [...PROMPT_INPUT_IDS].some(
          (id) => id.startsWith("BOOP_") || id.startsWith("OPENROUTER_") || id.startsWith("PR_") || id.startsWith("GITHUB_APP_")
            ? covers(id, name)
            : false,
        ) ||
        NON_PROMPT_ENV.some((entry) =>
          "prefix" in entry ? name.startsWith(entry.prefix) : entry.ids.includes(name),
        );
      assert.ok(
        covered,
        `${name} (${files.join(", ")}) is read but not classified. Add it to PROMPT_INPUTS or NON_PROMPT_ENV in lib/prompt_inputs.ts.`,
      );
    }
  });

  it("every prompt-input env entry is still read", () => {
    const envNames = scannedEnvNames();
    for (const input of PROMPT_INPUTS) {
      if (input.source !== "env") continue;
      if (input.id.includes("<") || input.id.endsWith("*")) continue;
      if (INDIRECT_ENV_READS.includes(input.id)) continue;
      assert.ok(
        envNames.has(input.id),
        `${input.id} is in the inventory but nothing in src reads it; remove it or point it at the real read.`,
      );
    }
  });

  it("every indirect env read is an inventory input", () => {
    for (const id of INDIRECT_ENV_READS) {
      assert.ok(
        PROMPT_INPUT_IDS.has(id),
        `${id} is read indirectly but is not in PROMPT_INPUTS`,
      );
    }
  });

  it("every non-prompt exact env entry is still read", () => {
    const envNames = scannedEnvNames();
    for (const entry of NON_PROMPT_ENV) {
      if ("prefix" in entry) {
        if (entry.computedOnly) {
          assert.ok(
            computedCovers(`${entry.prefix}*`),
            `${entry.prefix}* is exempted as computed-only but no computed access covers it`,
          );
          continue;
        }
        assert.ok(
          [...envNames.keys()].some((name) => name.startsWith(entry.prefix)),
          `${entry.prefix}* is exempted but nothing reads it`,
        );
        continue;
      }
      for (const id of entry.ids) {
        const read = entry.computedOnly ? computedCovers(id) : envNames.has(id);
        assert.ok(
          read,
          `${id} is exempted as non-prompt but nothing ${entry.computedOnly ? "computed " : "in src "}reads it`,
        );
      }
    }
  });

  it("detects a multiline computed environment read", () => {
    const found = computedReadsIn(
      "const value = process.env[\n  name\n];",
      "fixture.ts",
    );
    assert.equal(found.get("fixture.ts\u0000name"), 1);
  });

  it("every computed-key environment read is explicitly enumerated", () => {
    const found = computedEnvReads();
    const listed = new Map(
      COMPUTED_ENV_ACCESS.map((access) => [
        `${access.file}\u0000${access.expression}`,
        access,
      ]),
    );
    for (const [key, count] of found) {
      const [file, expression] = key.split("\u0000");
      const access = listed.get(key);
      assert.ok(
        access,
        `${file} reads a computed env key "${expression}" but it is not in COMPUTED_ENV_ACCESS. Add it there with a reason.`,
      );
      assert.equal(
        count,
        access.count,
        `${file} "${expression}": the computed read count changed; update COMPUTED_ENV_ACCESS.`,
      );
    }
    for (const [key, access] of listed) {
      assert.ok(
        found.has(key),
        `${access.file} "${access.expression}" is listed in COMPUTED_ENV_ACCESS but is no longer read.`,
      );
      assert.ok(
        access.reason.trim().length > 0,
        `${access.file} "${access.expression}" needs a reason.`,
      );
      assert.ok(
        access.covers.length > 0,
        `${access.file} "${access.expression}" needs an inventory cover.`,
      );
      for (const id of access.covers) {
        if (access.kind === "prompt") {
          assert.ok(
            PROMPT_INPUT_IDS.has(id),
            `${access.file} "${access.expression}": "${id}" is not in PROMPT_INPUTS.`,
          );
        } else {
          assert.ok(
            nonPromptCovers(id),
            `${access.file} "${access.expression}": "${id}" is not in NON_PROMPT_ENV.`,
          );
        }
      }
    }
  });

  it("every runner feature flag is in the inventory", () => {
    for (const key of RUNNER_FEATURE_FLAG_KEYS) {
      assert.ok(
        PROMPT_INPUT_IDS.has(`flag:${key}`),
        `flag ${key} is read by the runner but missing from PROMPT_INPUTS`,
      );
    }
  });

  it("the inventory has no duplicate ids", () => {
    const ids = PROMPT_INPUTS.map((input) => input.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate inventory id");
  });

  it("every live input has a known gap with an owner", () => {
    // Independent of FREEZE_MANIFEST and the reader maps: a live-
    // classified input needs an owner even when no stage reader names
    // it. Registration affects stage attribution, not this assertion.
    for (const input of PROMPT_INPUTS) {
      if (input.frozen) continue;
      assert.ok(
        hasKnownGap(input.id),
        `${input.id} is read after the freeze but has no KNOWN_GAPS entry`,
      );
    }
    for (const gap of KNOWN_GAPS) {
      assert.ok(gap.owner.trim().length > 0, `${gap.ids.join(", ")} has no owner`);
      assert.ok(gap.reason.trim().length > 0, `${gap.ids.join(", ")} has no reason`);
      for (const id of gap.ids) {
        assert.ok(
          PROMPT_INPUT_IDS.has(id),
          `${id} is in KNOWN_GAPS but not in PROMPT_INPUTS`,
        );
      }
    }
  });

  it("every inventory resource exists or is a declared mount glob", () => {
    const runnerConfig = fileURLToPath(
      new URL("../../../../apps/k8s/base/runner-config/skills/boop/", import.meta.url),
    );
    for (const input of PROMPT_INPUTS) {
      if (input.source !== "skill-resource") continue;
      const rel = input.id.slice("skill:".length);
      if (rel.endsWith("*.md")) {
        const dir = path.dirname(path.join(runnerConfig, rel));
        const files = readdirSync(dir).filter((name) => name.endsWith(".md"));
        assert.ok(files.length > 0, `${input.id}: ${dir} has no markdown files`);
      } else {
        assert.ok(
          readdirSync(path.dirname(path.join(runnerConfig, rel))).includes(
            path.basename(rel),
          ),
          `${input.id}: missing under apps/k8s/base/runner-config/skills/boop/`,
        );
      }
    }
  });
});

describe("the freeze manifest covers every post-freeze stage", () => {
  it("has a key for every post-freeze stage and nothing else", () => {
    assert.deepEqual(
      Object.keys(FREEZE_MANIFEST).sort(compareCodeUnit),
      POST_FREEZE_STAGES.map((stage) => stage.id).sort(compareCodeUnit),
    );
  });

  it("names only inventory inputs", () => {
    for (const [stage, ids] of Object.entries(FREEZE_MANIFEST)) {
      for (const id of ids) {
        assert.ok(
          PROMPT_INPUT_IDS.has(id),
          `${stage}: "${id}" is not in PROMPT_INPUTS`,
        );
      }
    }
  });

  it("every live input a manifest names is a known gap", () => {
    for (const [stage, ids] of Object.entries(FREEZE_MANIFEST)) {
      for (const id of ids) {
        const input = PROMPT_INPUTS.find((candidate) => candidate.id === id);
        assert.ok(input, `${stage}: "${id}" is not in PROMPT_INPUTS`);
        if (!input.frozen) {
          assert.ok(
            hasKnownGap(id),
            `${stage}: "${id}" is live after the freeze but has no owner`,
          );
        }
      }
    }
  });

  it("every helper in the reader maps is an inventory input", () => {
    for (const [helper, ids] of Object.entries(STAGE_ENV_READERS)) {
      for (const id of ids) {
        assert.ok(
          PROMPT_INPUT_IDS.has(id),
          `STAGE_ENV_READERS.${helper}: "${id}" is not in PROMPT_INPUTS`,
        );
      }
    }
    for (const [helper, ids] of Object.entries(STAGE_RESOURCE_READERS)) {
      for (const id of ids) {
        assert.ok(
          PROMPT_INPUT_IDS.has(id),
          `STAGE_RESOURCE_READERS.${helper}: "${id}" is not in PROMPT_INPUTS`,
        );
      }
    }
  });

  for (const stage of POST_FREEZE_STAGES) {
    it(`${stage.id} does not read outside its manifest`, () => {
      const manifest = new Set(FREEZE_MANIFEST[stage.id] ?? []);
      for (const kind of ["run", "gate"] as const) {
        const collected = collectInputs(stageBody(stage, kind));
        if (collected.readsEnvironment) {
          assert.ok(
            collected.env.size > 0,
            `${stage.id} (${kind}) reads deps.env through an undeclared helper. Add the helper to STAGE_ENV_READERS in lib/prompt_inputs.ts.`,
          );
        }
        for (const id of [...collected.env, ...collected.resources]) {
          assert.ok(
            manifest.has(id),
            `${stage.id} (${kind}) reads "${id}" but its freeze manifest does not name it. Add it to FREEZE_MANIFEST or stop reading it after the freeze.`,
          );
        }
      }
    });
  }
});

describe("the freeze contract is pinned in the document", () => {
  it("names the freeze stage the code uses", () => {
    assert.equal(CONTRACT.freeze.stage, FREEZE_STAGE_ID);
  });

  it("points at this inventory and this test", () => {
    assert.match(CONTRACT.freeze.manifestFile, /apps\/runner\/src\/lib\/prompt_inputs\.ts$/);
    assert.match(CONTRACT.freeze.proof, /apps\/runner\/src\/lib\/prompt_inputs\.test\.ts$/);
    assert.equal(CONTRACT.freeze.ticket, "#1002");
  });

  it("carries clause C10 in the machine-readable clause table", () => {
    const clause = CONTRACT.clauses.find((entry) => entry.id === "C10");
    assert.ok(clause, "C10 is missing from the contract's clause table");
    assert.equal(clause.title, "Frozen prompt inputs");
    assert.deepEqual(clause.tickets, ["#1002"]);
  });

  it("carries the C10 prose and conformance-table row", () => {
    assert.ok(
      CONTRACT_MARKDOWN.includes("### C10 — Frozen prompt inputs"),
      "C10 needs a section of its own",
    );
    assert.match(CONTRACT_MARKDOWN, /^\|\s*C10\s*\|/m, "C10 needs a conformance-table row");
  });
});
