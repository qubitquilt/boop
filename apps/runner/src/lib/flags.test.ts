// BOOP-44 D1: lib/flags.ts accessor tests. The env stamp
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
  FLAG_AUTO_FIX,
  FLAG_CHUNKING,
  FLAG_CODE_GRAPH,
  FLAG_DIFF_SIZE_ROUTING,
  FLAG_CODE_HISTORY,
  FLAG_LEARNINGS,
  FLAG_MINED_RULES,
  FLAG_RELEVANCE_PROVENANCE,
  FLAG_RISK_AREAS,
  FLAG_REVIEW_DEPTH,
  FLAG_LANGUAGE_RULES,
  FLAG_VERIFICATION,
  FLAG_OBLIGATIONS,
  FLAG_STACK_PLAN,
  FLAG_STACK_SEAMS,
  RUNNER_FEATURE_FLAG_KEYS,
  isEnabled,
  parseFeatureFlags,
} from "./flags.ts";
import { compareCodeUnit } from "./strings.ts";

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

// BOOP-109 / BOOP-111: the flag keys are a cross-app contract —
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
    // BOOP-320 / BOOP-321: the expert output spec's two optional
    // blocks, each behind its own flag.
    "./experts.ts",
    // The workflow split moved the gate call sites out of the
    // orchestrator. The stage modules carry them now.
    "./workflow_macro_stages.ts",
    "./workflow_context_stages.ts",
    "./workflow_dispatch_stages.ts",
    "./workflow_findings_stages.ts",
    "./workflow_narrate_stages.ts",
    "./workflow_end_stages.ts",
    "./stack_plan.ts",
    "./stack_seams.ts",
  ];

  /**
   * Blank out comments, preserving offsets so the walk below still
   * sees real code at real positions.
   *
   * Without this, a comment that merely MENTIONS `isEnabled(` —
   * which is likely, since the gates.ts comment block explains the
   * pattern — becomes a fake gate and fails the bare-literal test
   * with a message pointing at a comment. Worse, a mention with no
   * closing paren (a prose example, a code fence) runs the paren
   * walk off the end and silently truncates that file's scan.
   *
   * Strings are NOT stripped: the bare-literal check needs to see
   * `isEnabled(flags, "code_history")`, which is the exact shape
   * it exists to catch. A string CONTAINING `isEnabled(` would
   * still read as a gate — no source does that today, and the
   * count-of-four assertion in the declared-key test turns it
   * loud rather than silent if one ever does.
   */
  const stripComments = (text: string): string => {
    let out = "";
    let i = 0;
    const keep = (ch: string) => (ch === "\n" ? "\n" : " ");
    while (i < text.length) {
      const two = text.slice(i, i + 2);
      if (two === "//") {
        while (i < text.length && text[i] !== "\n") out += keep(text[i++]);
        continue;
      }
      if (two === "/*") {
        out += keep(text[i++]) + keep(text[i++]);
        while (i < text.length && text.slice(i, i + 2) !== "*/") {
          out += keep(text[i++]);
        }
        if (i < text.length) out += keep(text[i++]) + keep(text[i++]);
        continue;
      }
      out += text[i++];
    }
    return out;
  };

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
  const gateCalls = (raw: string): string[] => {
    const text = stripComments(raw);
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
    // A trailing comma leaves an empty last part, so the call's last
    // argument is the one before it. Without this, a gate written
    // across several lines is invisible to the audit: the key comes
    // back null and the call site is skipped, so a real gate could
    // sit in a source file undeclared.
    while (parts.length > 1 && parts[parts.length - 1]!.trim() === "") {
      parts.pop();
    }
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
          /^["'](code_graph|code_history|auto_fix|learnings)["']$/,
          `${path}: isEnabled(${args.trim()}) uses a bare flag literal; ` +
            `use the declared FLAG_* constant`,
        );
      }
    }
  });

  it("the gate scanner reads synthetic call shapes correctly", () => {
    // Non-vacuity, by construction: these are SYNTHETIC sources,
    // not the real gate files. What they prove is that the walker
    // behaves — that a refactor breaking it fails here rather than
    // silently matching nothing. That the walker also reads the
    // real sources correctly is the count-of-four assertion in the
    // declared-key test below, which is where the real sources are
    // scanned. Two tests, two jobs; this one is named for the body.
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

  it("the gate scanner ignores isEnabled( mentioned in a comment", () => {
    // Comments are stripped before the walk, so prose that
    // explains the pattern is not read as a gate. Without this a
    // doc comment quoting `isEnabled(...)` fails the bare-literal
    // test pointing at a comment — and a mention with no closing
    // paren runs the walk off the end and silently truncates that
    // file's scan.
    const commented =
      '// gates on isEnabled(flags, "code_history") to check the flag\n' +
      '/* block mention: isEnabled( */\n' +
      "isEnabled(flags, FLAG_CODE_GRAPH);\n";
    const keys = gateCalls(commented).map(gateKey);
    assert.equal(keys.length, 1, "only the real gate counts");
    assert.equal(keys[0], "FLAG_CODE_GRAPH");
  });

  it("the gate scanner survives an unterminated mention without truncating", () => {
    // A comment with `isEnabled(` and no closing paren would
    // otherwise run the paren walk to EOF, dropping every real gate
    // in the file after it. With comment stripping the prose is
    // gone before the walk starts.
    const dangling =
      '// see isEnabled( for the pattern\n' +
      "isEnabled(flags, FLAG_CODE_HISTORY);\n";
    assert.equal(gateCalls(dangling).length, 1, "the real gate must survive");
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
    const IDENTIFIERS = [
      "FLAG_CODE_GRAPH",
      "FLAG_CODE_HISTORY",
      "FLAG_AUTO_FIX",
      "FLAG_LEARNINGS",
      "FLAG_MINED_RULES",
      "FLAG_RELEVANCE_PROVENANCE",
      "FLAG_RISK_AREAS",
      "FLAG_CHUNKING",
      "FLAG_DIFF_SIZE_ROUTING",
      "FLAG_REVIEW_DEPTH",
      "FLAG_LANGUAGE_RULES",
      "FLAG_VERIFICATION",
      "FLAG_OBLIGATIONS",
      "FLAG_STACK_PLAN",
      "FLAG_STACK_SEAMS",
    ];
    const IDENTIFIER_VALUE: Record<string, string> = {
      FLAG_CODE_GRAPH: FLAG_CODE_GRAPH,
      FLAG_CODE_HISTORY: FLAG_CODE_HISTORY,
      FLAG_AUTO_FIX: FLAG_AUTO_FIX,
      FLAG_LEARNINGS: FLAG_LEARNINGS,
      FLAG_MINED_RULES: FLAG_MINED_RULES,
      FLAG_RELEVANCE_PROVENANCE: FLAG_RELEVANCE_PROVENANCE,
      FLAG_RISK_AREAS: FLAG_RISK_AREAS,
      FLAG_CHUNKING: FLAG_CHUNKING,
      FLAG_DIFF_SIZE_ROUTING: FLAG_DIFF_SIZE_ROUTING,
      FLAG_REVIEW_DEPTH: FLAG_REVIEW_DEPTH,
      FLAG_LANGUAGE_RULES: FLAG_LANGUAGE_RULES,
      FLAG_VERIFICATION: FLAG_VERIFICATION,
      FLAG_OBLIGATIONS: FLAG_OBLIGATIONS,
      FLAG_STACK_PLAN: FLAG_STACK_PLAN,
      FLAG_STACK_SEAMS: FLAG_STACK_SEAMS,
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
          `${path}: gate on '${key}' — not a declared FLAG_* constant`,
        );
        const wireKey = IDENTIFIER_VALUE[key];
        assert.ok(
          declared.has(wireKey),
          `${path}: gate on '${key}' resolves to '${wireKey}', which is not in RUNNER_FEATURE_FLAG_KEYS`,
        );
      }
    }
    // The count lives HERE, not in the synthetic-snippet test above:
    // this is the only assertion that scans the real sources, and
    // it is what proves the walker reads them correctly. If a
    // future cleanup reads the two as redundant and drops this,
    // the scanner test above still passes while the walk silently
    // stops seeing the real gates.
    // The verification flag has ONE reader — `featureBlocks` in
    // experts.ts — so it is read once for the output spec and once
    // for the parse, from the same place. The obligations flag adds
    // one gate of its own.
    assert.equal(gates, 22, "expected the twenty-two documented gate call sites");
  });

  it("declares every key exactly once in the key list", () => {
    assert.deepEqual(
      [...RUNNER_FEATURE_FLAG_KEYS].sort(compareCodeUnit),
      [FLAG_CODE_GRAPH, FLAG_CODE_HISTORY, FLAG_AUTO_FIX, FLAG_LEARNINGS, FLAG_MINED_RULES, FLAG_RELEVANCE_PROVENANCE, FLAG_RISK_AREAS, FLAG_CHUNKING, FLAG_DIFF_SIZE_ROUTING, FLAG_REVIEW_DEPTH, FLAG_LANGUAGE_RULES, FLAG_VERIFICATION, FLAG_OBLIGATIONS, FLAG_STACK_PLAN, FLAG_STACK_SEAMS].sort(compareCodeUnit),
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
    assert.equal(FLAG_AUTO_FIX, "auto_fix");
    assert.equal(FLAG_LEARNINGS, "learnings");
    assert.equal(FLAG_MINED_RULES, "mined_rules");
    assert.equal(FLAG_RELEVANCE_PROVENANCE, "relevance_provenance");
    assert.equal(FLAG_RISK_AREAS, "risk_areas");
    assert.equal(FLAG_CHUNKING, "chunking");
    assert.equal(FLAG_DIFF_SIZE_ROUTING, "diff_size_routing");
    assert.equal(FLAG_REVIEW_DEPTH, "review_depth");
    assert.equal(FLAG_LANGUAGE_RULES, "language_rules");
    assert.equal(FLAG_VERIFICATION, "verification");
    assert.equal(FLAG_OBLIGATIONS, "obligations");
    assert.equal(FLAG_STACK_PLAN, "stack_plan");
    assert.equal(FLAG_STACK_SEAMS, "stack_seams");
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
