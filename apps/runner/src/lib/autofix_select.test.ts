// BOOP-409: lib/autofix_select.ts contract tests. The module is the
// trust-critical core of the auto-fix wave; these tests read like
// the contract they pin. The module is pure: no fs, no exec, no env
// (the import audit at the bottom makes that mechanical).
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  deniedFixPathReason,
  enforceDiffBounds,
  selectFixableFindings,
} from "./autofix_select.ts";
import type { Finding } from "../types.ts";

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    expert: "readability",
    severity: "optional",
    title: "tighten this",
    body: "The helper re-derives what the caller already has.",
    path: "src/util.ts",
    line: 12,
    ...overrides,
  };
}

test("Optional findings are selected; Follow-up never; Info never", () => {
  const input = [
    finding({ id: "O1", severity: "optional" }),
    finding({ id: "F1", severity: "follow-up" }),
    finding({ id: "Q1", severity: "info" }),
  ];
  const { fixable, skipped } = selectFixableFindings(input);
  assert.deepEqual(fixable.map((f) => f.id), ["O1"]);
  // The refusal carries the tier reason the fix summary quotes —
  // a skipped finding must never vanish silently.
  assert.deepEqual(
    skipped.map((s) => [s.finding.id, /not auto-fixed/.test(s.reason)]),
    [["F1", true], ["Q1", true]],
  );
});

test("Blocking findings are not structurally selected (the agent gate decides)", () => {
  const { fixable, skipped } = selectFixableFindings([
    finding({ id: "B1", severity: "blocking" }),
  ]);
  assert.deepEqual(fixable, []);
  assert.equal(skipped.length, 1);
  // The reason names the arrangement honestly: structural selection
  // stops at Optional; the fixer prompt owns Blocking semantics.
  assert.match(skipped[0]!.reason, /Blocking/);
});

test("a denied path drops only that finding, with the rule-naming reason", () => {
  const input = [
    finding({ id: "O1", path: "src/util.ts", line: 1 }),
    finding({ id: "O2", path: ".github/workflows/ci.yml", line: 4 }),
    finding({ id: "O3", path: "src/deep/vendor/lib.py", line: 9 }),
  ];
  const { fixable, skipped } = selectFixableFindings(input);
  assert.deepEqual(fixable.map((f) => f.id), ["O1"]);
  assert.deepEqual(
    skipped.map((s) => s.finding.id),
    ["O2", "O3"],
  );
  assert.match(skipped[0]!.reason, /denylist \(CI workflow\)/);
  assert.match(skipped[1]!.reason, /denylist \(vendored code\)/);
});

test("every denylist rule fires on its shape", () => {
  const cases: Array<[string, RegExp | null]> = [
    [".github/workflows/release.yml", /CI workflow/],
    ["vendor/lodash/index.js", /vendored/],
    ["third_party/tls/helper.go", /vendored/],
    ["package-lock.json", /lockfile/],
    ["pnpm-lock.yaml", /lockfile/],
    ["Cargo.lock", /lockfile/],
    ["go.sum", /lockfile/],
    [".env", /environment file/],
    [".env.production", /environment file/],
    ["certs/server.pem", /secret-shaped/],
    ["id_rsa", /secret-shaped/],
    ["conf/credentials.json", /secret-shaped/],
    ["auth/client_secrets.go", /secret-shaped/],
    // Not denied: ordinary source and a lock-adjacent-but-not-lock name.
    ["src/util.ts", null],
    ["src/locket.ts", /lockfile/], // over-denial is the safe direction
  ];
  for (const [p, expected] of cases) {
    const reason = deniedFixPathReason(p);
    if (expected === null) {
      assert.equal(reason, null, `${p} should be fixable, got: ${reason}`);
    } else {
      assert.match(reason ?? "", expected, `${p} should be denied`);
    }
  }
});

test("overlapping findings dedupe to one fix task (first wins)", () => {
  const input = [
    finding({ id: "O1", path: "src/util.ts", line: 12 }),
    finding({ id: "O2", expert: "design-pattern", path: "src/util.ts", line: 12 }),
    finding({ id: "O3", path: "src/util.ts", line: 40 }),
  ];
  const { fixable, skipped } = selectFixableFindings(input);
  assert.deepEqual(fixable.map((f) => f.id), ["O1", "O3"]);
  assert.deepEqual(skipped.map((s) => s.finding.id), ["O2"]);
  assert.match(skipped[0]!.reason, /duplicate anchor/);
});

test("a finding without a path:line anchor is skipped, not guessed at", () => {
  const { fixable, skipped } = selectFixableFindings([
    finding({ id: "O1", path: undefined }),
    finding({ id: "O2", line: undefined }),
  ]);
  assert.deepEqual(fixable, []);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0]!.reason, /no path:line anchor/);
});

test("empty input → empty selection", () => {
  assert.deepEqual(selectFixableFindings([]), { fixable: [], skipped: [] });
});

// --- enforceDiffBounds ---------------------------------------------------

const caps = { maxFiles: 3, maxLines: 20 };

test("diff bounds: inside the caps is ok, with the counts echoed", () => {
  const result = enforceDiffBounds(
    [
      { path: "a.ts", added: 4, deleted: 2 },
      { path: "b.ts", added: 1, deleted: 0 },
    ],
    caps,
  );
  assert.deepEqual(result, { ok: true, files: 2, changedLines: 7 });
});

test("diff bounds: over files → the structured violation, quoted verbatim by 390", () => {
  const result = enforceDiffBounds(
    [
      { path: "a.ts", added: 1, deleted: 0 },
      { path: "b.ts", added: 1, deleted: 0 },
      { path: "c.ts", added: 1, deleted: 0 },
      { path: "d.ts", added: 1, deleted: 0 },
    ],
    { maxFiles: 3, maxLines: 20 },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.deepEqual(result.violations, [
      { cap: "max_files", limit: 3, actual: 4 },
    ]);
  }
});

test("diff bounds: over lines → cap name, limit, actual", () => {
  const result = enforceDiffBounds(
    [{ path: "a.ts", added: 30, deleted: 0 }],
    { maxFiles: 3, maxLines: 20 },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.deepEqual(result.violations, [
      { cap: "max_lines", limit: 20, actual: 30 },
    ]);
  }
});

test("diff bounds: both caps can trip at once", () => {
  const result = enforceDiffBounds(
    [
      { path: "a.ts", added: 15, deleted: 10 },
      { path: "b.ts", added: 15, deleted: 10 },
      { path: "c.ts", added: 15, deleted: 10 },
      { path: "d.ts", added: 15, deleted: 10 },
    ],
    { maxFiles: 3, maxLines: 20 },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.deepEqual(
      result.violations.map((v) => v.cap),
      ["max_files", "max_lines"],
    );
  }
});

test("diff bounds: empty numstat is ok", () => {
  assert.deepEqual(enforceDiffBounds([], caps), {
    ok: true,
    files: 0,
    changedLines: 0,
  });
});

// --- the purity audit ----------------------------------------------------

test("the module imports nothing that touches fs, exec, or env", () => {
  // The selection decides what gets committed to a customer branch;
  // keeping it pure is what makes the tests a contract rather than a
  // fixture suite. Any node built-in import or process/env reach
  // fails here.
  const src = readFileSync(
    fileURLToPath(new URL("./autofix_select.ts", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(src, /node:(fs|child_process|os|process|path|crypto)\b/);
  assert.doesNotMatch(src, /\bprocess\.env\b/);
  assert.doesNotMatch(src, /\brequire\(/);
  // The only import is the Finding type.
  assert.match(src, /^import type \{ Finding \} from "\.\.\/types\.ts";$/m);
});