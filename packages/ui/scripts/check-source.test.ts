import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  countKeys,
  findingKey,
  reconcileBaseline,
  scanSourceLint,
  type Finding,
  type SourceRule,
  type SourceScan,
} from "./check-source.ts";
import { APPS } from "./inventory.ts";

/**
 * The source lint's own contract test.
 *
 * The scanner is only as good as its four rules and its baseline
 * reconciliation. In particular, a Set-based baseline would silently
 * grandfather a second copy of an identical line; this suite pins the
 * multiset behaviour that closes that hole, plus every rule and the
 * per-line allow comment.
 */

/** Build a throwaway workspace with the inventory's three `src` roots. */
function withFixture<T>(files: Record<string, string>, fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "boop-source-lint-"));
  try {
    for (const app of APPS) {
      mkdirSync(join(root, app.dir, "src"), { recursive: true });
    }
    for (const [name, content] of Object.entries(files)) {
      const target = join(root, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("scanSourceLint", () => {
  test("detects all four rules with real line numbers", () => {
    withFixture(
      {
        "apps/web-tenant/src/probe.tsx": [
          "export const a = <select />;",
          'export const b = "ship 🎉";',
          'export const c = "one — two";',
          'export const d = <div style={{ padding: "8px", color: "#fff" }} />;',
        ].join("\n"),
      },
      (root) => {
        const scan: SourceScan = scanSourceLint(root);
        expect(scan.complete).toBe(true);
        if (!scan.complete) return;
        expect(scan.findings.map((f) => [f.file, f.line, f.rule])).toEqual([
          ["apps/web-tenant/src/probe.tsx", 1, "native-select"],
          ["apps/web-tenant/src/probe.tsx", 2, "emoji"],
          ["apps/web-tenant/src/probe.tsx", 3, "em-dash"],
          ["apps/web-tenant/src/probe.tsx", 4, "raw-style-value"],
        ]);
        const rules: readonly SourceRule[] = scan.findings.map((f) => f.rule);
        expect(new Set(rules).size).toBe(4);
      },
    );
  });

  test("honors the per-line allow comment without suppressing other rules", () => {
    withFixture(
      {
        "apps/web-site/src/probe.tsx": [
          'export const a = "one — two"; // boop-allow-source-lint: em-dash',
          'export const b = "ship 🎉 — yes"; // boop-allow-source-lint: emoji',
          'export const c = "x — y 🎉"; // boop-allow-source-lint',
        ].join("\n"),
      },
      (root) => {
        const scan = scanSourceLint(root);
        expect(scan.complete).toBe(true);
        if (!scan.complete) return;
        expect(scan.findings.map((f) => [f.line, f.rule])).toEqual([[2, "em-dash"]]);
      },
    );
  });

  test("an unbalanced brace cannot disable raw-style-value for the rest of the file", () => {
    withFixture(
      {
        "apps/web-admin/src/probe.tsx": [
          'export const broken = <div style={{ padding: "4px" }} />;',
          "};",
          'export const ok = <div style={{ padding: "4px" }} />;',
        ].join("\n"),
      },
      (root) => {
        const scan = scanSourceLint(root);
        expect(scan.complete).toBe(true);
        if (!scan.complete) return;
        expect(scan.findings.map((f) => [f.line, f.rule])).toEqual([
          [1, "raw-style-value"],
          [3, "raw-style-value"],
        ]);
      },
    );
  });

  test("fails closed when an app's src root is missing", () => {
    withFixture({}, (root) => {
      rmSync(join(root, "apps/web-site/src"), { recursive: true, force: true });
      expect(scanSourceLint(root)).toEqual({
        complete: false,
        missingRoots: ["apps/web-site/src"],
        untrackedApps: [],
      });
    });
  });

  test("fails closed when an on-disk web app is missing from the inventory", () => {
    withFixture({}, (root) => {
      mkdirSync(join(root, "apps/web-extra/src"), { recursive: true });
      writeFileSync(join(root, "apps/web-extra/src/page.tsx"), "export const x = 1;\n");
      expect(scanSourceLint(root)).toEqual({
        complete: false,
        missingRoots: [],
        untrackedApps: ["apps/web-extra — add to inventory.ts"],
      });
    });
  });
});

describe("findingKey and countKeys", () => {
  test("keys ignore line numbers but count duplicate occurrences", () => {
    const findings: Finding[] = [
      { file: "a.tsx", line: 2, rule: "em-dash", text: "x — y" },
      { file: "a.tsx", line: 9, rule: "em-dash", text: "x — y" },
      { file: "a.tsx", line: 10, rule: "emoji", text: "🎉" },
    ];
    const keys = findings.map(findingKey);
    expect(keys[0]).toBe("a.tsx:em-dash:x — y");
    expect(keys[0]).toBe(keys[1]);
    expect(countKeys(keys, (k) => k)).toEqual(
      new Map([
        ["a.tsx:em-dash:x — y", 2],
        ["a.tsx:emoji:🎉", 1],
      ]),
    );
  });
});

describe("reconcileBaseline", () => {
  const findingAt = (line: number): Finding => ({
    file: "apps/web-tenant/src/goals-view.tsx",
    line,
    rule: "native-select",
    text: "<select",
  });
  const key = findingKey(findingAt(1));

  test("a second identical line beyond the baseline count is a new finding", () => {
    const result = reconcileBaseline([findingAt(380), findingAt(532)], [key]);
    expect(result.exitCode).toBe(1);
    expect(result.newFindings).toEqual([findingAt(532)]);
    expect(result.stale).toEqual([]);
    expect(result.malformed).toEqual([]);
  });

  test("two baseline occurrences cover two scan occurrences", () => {
    const result = reconcileBaseline([findingAt(380), findingAt(532)], [key, key]);
    expect(result.exitCode).toBe(0);
    expect(result.newFindings).toEqual([]);
    expect(result.stale).toEqual([]);
    expect(result.malformed).toEqual([]);
  });

  test("a fixed occurrence leaves a stale baseline entry", () => {
    const result = reconcileBaseline([findingAt(380)], [key, key]);
    expect(result.exitCode).toBe(1);
    expect(result.newFindings).toEqual([]);
    expect(result.stale).toEqual([key]);
    expect(result.malformed).toEqual([]);
  });

  test("a fixed baseline key (zero scan occurrences) is stale, not malformed", () => {
    const result = reconcileBaseline([], [key]);
    expect(result.exitCode).toBe(1);
    expect(result.newFindings).toEqual([]);
    expect(result.stale).toEqual([key]);
    expect(result.malformed).toEqual([]);
  });

  test("a mistyped baseline key is malformed", () => {
    const result = reconcileBaseline([], ["not-a-valid-key"]);
    expect(result.exitCode).toBe(1);
    expect(result.stale).toEqual([]);
    expect(result.malformed).toEqual(["not-a-valid-key"]);
  });

  test("a clean reconciliation exits 0", () => {
    const result = reconcileBaseline([findingAt(9)], [key]);
    expect(result).toEqual({ newFindings: [], stale: [], malformed: [], exitCode: 0 });
  });
});

describe("design-gate workflow path filters", () => {
  test("cover every directory under apps/, not just web-* names", () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
    for (const workflow of ["theme-drift.yaml", "a11y-gate.yaml"]) {
      const text = readFileSync(join(repoRoot, ".github/workflows", workflow), "utf8");
      expect(text).toContain("- 'apps/**'");
      expect(text).not.toContain("- 'apps/web-*/**'");
    }
  });
});
