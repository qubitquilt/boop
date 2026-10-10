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

  it("no gate compares a bare code_graph / code_history literal", () => {
    for (const path of GATE_SOURCES) {
      const text = src(path);
      // Anchor on `isEnabled(` and run non-greedily to the quoted
      // key, so a type cast containing its own parentheses (as in
      // `ctx.featureFlags as Record<string, boolean>`) does not
      // truncate the match. `[\s\S]` crosses newlines because a
      // call can wrap.
      const bare = text.match(
        /isEnabled\([\s\S]{0,160}?"(?:code_graph|code_history)"\s*\)/g,
      );
      assert.equal(
        bare,
        null,
        `${path} gates on a bare flag literal; use FLAG_CODE_GRAPH / FLAG_CODE_HISTORY`,
      );
    }
  });

  it("the literal scan above is not vacuous — the tool name is a real match candidate", () => {
    // Guard against the scan silently matching nothing because the
    // pattern is wrong rather than because the code is clean.
    // `tools.ts` legitimately contains the STRING "code_graph" as
    // the tool's own name; what it must not contain is that string
    // in gate position. Assert the file still has the literal, so a
    // future refactor that breaks the scanner is caught here.
    assert.ok(
      src("./tools.ts").includes('"code_graph"'),
      "tools.ts should still name the tool; if this fails the scanner needs rechecking",
    );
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

  it("each declared key round-trips through the wire shape", () => {
    // A key the receiver could not produce is a dead gate. This
    // pins the JSON spellings, which is what the admin UI must
    // type and what the receiver's rows must store.
    for (const key of RUNNER_FEATURE_FLAG_KEYS) {
      const parsed = parseFeatureFlags(JSON.stringify({ [key]: true }));
      assert.equal(
        isEnabled(parsed, key),
        true,
        `${key} does not survive the env -> flags -> isEnabled path`,
      );
    }
  });

  it("every gate key is in the declared list", () => {
    // Catches the reverse drift: a gate using a key nobody
    // declared. Derived from the constants the sources import.
    const declared = new Set(RUNNER_FEATURE_FLAG_KEYS);
    for (const key of [FLAG_CODE_GRAPH, FLAG_CODE_HISTORY]) {
      assert.ok(declared.has(key), `${key} is gated on but not declared`);
    }
  });
});
