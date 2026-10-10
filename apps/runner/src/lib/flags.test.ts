// BOOP-287 D1: lib/flags.ts accessor tests. The env stamp
// contract: BOOP_FEATURE_FLAGS_JSON carries the receiver's
// RESOLVED map (key → true); absent / empty / malformed
// resolve to an empty set and never fail a review.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  FLAG_CODE_GRAPH,
  FLAG_CODE_HISTORY,
  RUNNER_FEATURE_FLAG_KEYS,
  isEnabled,
  parseFeatureFlags,
} from "./flags.ts";

describe("parseFeatureFlags", () => {
  it("absent / empty resolve to an empty set", () => {
    assert.deepEqual(parseFeatureFlags(undefined), {});
    assert.deepEqual(parseFeatureFlags(""), {});
    assert.deepEqual(parseFeatureFlags("   "), {});
    assert.deepEqual(parseFeatureFlags(null), {});
  });

  it("the receiver's resolution shape parses", () => {
    assert.deepEqual(parseFeatureFlags('{"sample":true}'), { sample: true });
    assert.deepEqual(parseFeatureFlags('{"sample":false}'), { sample: false });
    assert.deepEqual(parseFeatureFlags('{"a":true,"b":true,"c":false}'), {
      a: true,
      b: true,
      c: false,
    });
  });

  it("malformed JSON resolves to an empty set", () => {
    assert.deepEqual(parseFeatureFlags("{not json"), {});
    assert.deepEqual(parseFeatureFlags("[1,2,3]"), {});
    assert.deepEqual(parseFeatureFlags("true"), {});
    assert.deepEqual(parseFeatureFlags("null"), {});
  });

  it("non-boolean entries are dropped, not coerced", () => {
    assert.deepEqual(parseFeatureFlags('{"sample":"yes","ok":true}'), { ok: true });
    assert.deepEqual(parseFeatureFlags('{"n":1}'), {});
  });
});

describe("isEnabled", () => {
  it("absent is false; only true enables", () => {
    assert.equal(isEnabled({ sample: true }, "sample"), true);
    assert.equal(isEnabled({ sample: false }, "sample"), false);
    assert.equal(isEnabled({}, "sample"), false);
  });
});

// BOOP-360 / BOOP-362: the flag keys are a cross-app contract —
// the receiver resolves the tenant's `feature_flags` rows into
// BOOP_FEATURE_FLAGS_JSON, an admin types the key into the
// settings UI, and this runner compares it at four call sites in
// three files. Nothing in that path shares a type, so the
// agreement was four bare literals plus a ticket file.
//
// These pin the runner's side structurally: no gate may compare a
// raw string, and the declared key list must match what the gates
// actually use.
describe("runner feature-flag keys", () => {
  const src = (p: string) =>
    readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

  const GATE_SOURCES = [
    "./workflow.ts",
    "./tools.ts",
    "./openrouter/prompt.ts",
  ];

  // Every `isEnabled(` argument list in a source file, scanned
  // with a paren-aware walk rather than a character window.
  //
  // A window (`[\s\S]{0,160}?`) cannot express "the second
  // argument of this call": it keeps scanning past the closing
  // paren, so a clean gate followed by any quoted "code_graph"
  // within 160 characters matches — a log line, a tool-name
  // reference, an unrelated string. That would fail CI for code
  // that has nothing to do with flags. Matching balanced parens
  // instead means a match is always genuinely inside one call.
  const gateCalls = (text: string): string[] => {
    const calls: string[] = [];
    const OPEN = "isEnabled(";
    for (let i = text.indexOf(OPEN); i !== -1; i = text.indexOf(OPEN, i + 1)) {
      let depth = 0;
      let end = -1;
      for (let j = i + OPEN.length - 1; j < text.length; j++) {
        const ch = text[j];
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
      if (end === -1) break; // unbalanced from here on
      calls.push(text.slice(i + OPEN.length, end));
    }
    return calls;
  };

  /** The key argument of a call: `flags, KEY` -> `KEY`. */
  const gateKey = (args: string): string | null => {
    // Split on top-level commas only, so a cast containing commas
    // does not shift the argument index.
    const parts: string[] = [];
    let depth = 0;
    let cur = "";
    for (const ch of args) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      if (ch === "," && depth === 0) {
        parts.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
    }
    parts.push(cur);
    const last = parts[parts.length - 1]?.trim() ?? "";
    return last.length > 0 ? last : null;
  };

  it("no gate compares a bare code_graph / code_history literal", () => {
    for (const path of GATE_SOURCES) {
      for (const args of gateCalls(src(path))) {
        const key = gateKey(args);
        if (key === null) continue;
        assert.doesNotMatch(
          key,
          /^["'](code_graph|code_history)["']$/,
          `${path}: isEnabled(${args.trim()}) uses a bare flag literal; ` +
            `use FLAG_CODE_GRAPH / FLAG_CODE_HISTORY`,
        );
      }
    }
  });

  it("the gate scanner finds the four real call sites", () => {
    // Non-vacuity, by construction: run the scanner over a
    // SYNTHETIC source and assert it both finds a bare gate and
    // does not fire on a clean gate followed by an unrelated
    // quoted flag string. A refactor that breaks the paren walk
    // fails here rather than silently matching nothing.
    const bare = 'isEnabled(flags, "code_history")';
    assert.equal(gateCalls(bare).length, 1, "scanner must find a bare gate");
    assert.equal(gateKey(gateCalls(bare)[0]!), '"code_history"');

    // The exact trap the paren-aware walk exists to avoid: a
    // clean gate, then a quoted flag string in a LATER call.
    const trap =
      'isEnabled(flags, FLAG_CODE_HISTORY);\n' +
      'deps.log("code-graph", "code_history");\n';
    const keys = gateCalls(trap).map(gateKey);
    assert.equal(keys.length, 1, "only the isEnabled call counts");
    assert.equal(keys[0], "FLAG_CODE_HISTORY");
    assert.doesNotMatch(keys[0]!, /^["']/, "must not pick up the trailing literal");

    // A cast with commas and parens must still yield the key.
    const cast = 'isEnabled((ctx?.featureFlags ?? {}) as Record<string, boolean>, FLAG_CODE_GRAPH)';
    assert.equal(gateKey(gateCalls(cast)[0]!), "FLAG_CODE_GRAPH");
  });

  it("every gate key in the sources is a declared constant", () => {
    // The reverse-drift check, and this one actually can fail: the
    // keys are read out of the gate sources rather than restated
    // here, so a gate on an undeclared key is visible. (A loop over
    // the two constants against a list built from those same
    // constants cannot fail, which is why the previous version of
    // this test was dropped.)
    // Two different namespaces meet here, and conflating them is
    // the bug this test was rewritten to avoid:
    //
    //   IDENTIFIERS — what a gate site names in source:
    //                  FLAG_CODE_GRAPH, FLAG_CODE_HISTORY
    //   KEYS        — what those constants' VALUES are on the
    //                  wire: "code_graph", "code_history"
    //
    // A gate site writes the identifier, so the source scan must
    // compare identifiers. The `declared` check below maps each
    // identifier to its value and confirms the value is a declared
    // key — which is the half that actually fails on drift.
    const IDENTIFIERS = ["FLAG_CODE_GRAPH", "FLAG_CODE_HISTORY"];
    const IDENTIFIER_VALUE: Record<string, string> = {
      FLAG_CODE_GRAPH: FLAG_CODE_GRAPH,
      FLAG_CODE_HISTORY: FLAG_CODE_HISTORY,
    };
    const declared = new Set(RUNNER_FEATURE_FLAG_KEYS);
    let gates = 0;
    for (const path of GATE_SOURCES) {
      for (const args of gateCalls(src(path))) {
        const key = gateKey(args);
        if (key === null) continue;
        gates++;
        assert.ok(
          IDENTIFIERS.includes(key),
          `${path}: gate on '${key}' — not FLAG_CODE_GRAPH / FLAG_CODE_HISTORY`,
        );
        const wireKey = IDENTIFIER_VALUE[key];
        assert.ok(
          declared.has(wireKey),
          `${path}: gate on '${key}' resolves to '${wireKey}', which is not in RUNNER_FEATURE_FLAG_KEYS`,
        );
      }
    }
    assert.equal(gates, 4, "expected the four documented gate call sites");
  });

  it("declares both keys exactly once in the key list", () => {
    assert.deepEqual(
      [...RUNNER_FEATURE_FLAG_KEYS].sort(),
      [FLAG_CODE_GRAPH, FLAG_CODE_HISTORY].sort(),
    );
    // No duplicates — a repeated entry would mean the list drifted.
    assert.equal(
      new Set(RUNNER_FEATURE_FLAG_KEYS).size,
      RUNNER_FEATURE_FLAG_KEYS.length,
    );
  });

  it("the constants carry the wire spelling the receiver must send", () => {
    // This is the part the round-trip test cannot reach. A key the
    // receiver could not produce is a dead gate, and JSON.stringify
    // / parse / isEnabled are all spelling-agnostic — they round-
    // trip ANY string. So the round-trip test below only pins the
    // wire SHAPE; the spellings are pinned here, against literals.
    assert.equal(FLAG_CODE_GRAPH, "code_graph");
    assert.equal(FLAG_CODE_HISTORY, "code_history");
  });

  it("each declared key survives the env -> flags -> isEnabled round trip", () => {
    // Pins the wire SHAPE only: a stamp carrying this key, as the
    // receiver emits it, resolves to an enabled gate. Spelling is
    // the test above's job.
    for (const key of RUNNER_FEATURE_FLAG_KEYS) {
      const parsed = parseFeatureFlags(JSON.stringify({ [key]: true }));
      assert.equal(
        isEnabled(parsed, key),
        true,
        `${key} does not survive the env -> flags -> isEnabled path`,
      );
    }
  });
});
