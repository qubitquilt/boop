// BOOP-471: the pre-existing gate's tests.
//
// The pinned behaviors, one per seeded shape the bench retro (§4.7)
// produced and the exit criterion asks for:
//   - a pre-existing defect (the flagged code present at base) is
//     demoted with the explicit stamp — never silently dropped;
//   - a genuine regression (a line the diff introduced or modified)
//     survives the gate;
//   - a base read failure (and a file absent at base — the "the PR
//     created it" answer) keeps the finding: fail-soft;
//   - the demote's label survives: the summary section renders, and
//     the stage's state carries the demote ledger.
//
// The git-side readers are exercised against a fake execFile that
// dispatches on the git argv — the same fixture shape
// checkpoint.test.ts uses — plus a real temp git repo for the
// end-to-end base read (`git show <sha>:<path>`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  anchorWindowTargets,
  gatePreExistingFindings,
  isPreExistingInBase,
  preExistingStampedIds,
  reportIdlessFindings,
  stampedWithIdFindings,
  PREEXISTING_MIN_WINDOW_CHARS,
  PREEXISTING_WINDOW_RADIUS,
} from "./preexisting.ts";
import { preExistingGateSubStage } from "./workflow_findings_stages.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";

const execFileAsync = promisify(execFileCb);

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "B-1",
    expert: "security",
    severity: "blocking",
    title: "path traversal via symlink",
    body: "The extraction does not canonicalize the target path; a symlink escapes the destination.",
    path: "src/extract.go",
    line: 40,
    ...over,
  };
}

// --- anchorWindowTargets ---------------------------------------------------

test("anchorWindowTargets extracts the ±radius window, normalized (BOOP-471)", () => {
  const text = [
    "",
    "  prepare(dataSource)  ",
    "+flushMetrics(sink)",
    "",
    "auditTrail(log)",
    "closeSession(db)",
    "releaseLocks(all)",
    "exitCleanup(0)",
  ].join("\n");
  // Anchor line 5 (auditTrail); the window is lines 3..7, blank lines
  // dropped, each line normalized (trim + one leading diff marker
  // stripped).
  const targets = anchorWindowTargets(text, 5);
  assert.deepEqual(targets, [
    "flushMetrics(sink)",
    "auditTrail(log)",
    "closeSession(db)",
    "releaseLocks(all)",
  ]);
});

test("anchorWindowTargets clamps at the file's edges (BOOP-471)", () => {
  const text = ["prepare(dataSource)", "flushMetrics(sink)"].join("\n");
  assert.deepEqual(anchorWindowTargets(text, 1), ["prepare(dataSource)", "flushMetrics(sink)"]);
  assert.deepEqual(anchorWindowTargets(text, 2), ["prepare(dataSource)", "flushMetrics(sink)"]);
});

test("a window under the content floor is unevaluable (BOOP-471)", () => {
  // PR #835 review O2: a `}`-shaped neighborhood cannot identify a
  // location in the file, so it must never demote — the window's
  // normalized content is under the floor and the caller keeps the
  // finding.
  assert.equal(anchorWindowTargets("}\n}", 1), null);
  // A window whose blank neighbors leave two short lines is the same.
  assert.equal(anchorWindowTargets("{\n}\n\nif (x) {\n}", 2), null);
});

test("anchorWindowTargets returns null for an anchor outside the file (BOOP-471)", () => {
  assert.equal(anchorWindowTargets("one\ntwo", 9), null);
  assert.equal(anchorWindowTargets("one\ntwo", 0), null);
  assert.equal(anchorWindowTargets("", 1), null);
  assert.equal(anchorWindowTargets("one\ntwo", Number.NaN), null);
});

test("the window radius is the documented ±2 (BOOP-471)", () => {
  // The radius is the gate's stated approximation; a change to it is a
  // docs change (docs/runner.md) made deliberately.
  assert.equal(PREEXISTING_WINDOW_RADIUS, 2);
});

test("the content floor is the documented 20 characters (BOOP-471)", () => {
  // Same discipline as the radius: the floor is the gate's stated
  // approximation (PR #835 review O2), documented in docs/runner.md.
  assert.equal(PREEXISTING_MIN_WINDOW_CHARS, 20);
});

// --- isPreExistingInBase ---------------------------------------------------

test("flagged code present at base demotes, even at a different position or indent (BOOP-471)", () => {
  const head = [
    "func Extract(dst string) error {",
    "    target := filepath.Join(dst, r.Name)",
    "    // unchanged defect: no canonicalization",
    "    return copyFile(r.Body, target)",
    "}",
  ].join("\n");
  // The base file holds the same five lines at a different position,
  // with different indentation — the match is content, not position.
  const base = [
    "package old",
    "",
    "// years of history above the defect",
    "// more of it",
    "func Extract(dst string) error {",
    "  target := filepath.Join(dst, r.Name)",
    "  // unchanged defect: no canonicalization",
    "  return copyFile(r.Body, target)",
    "}",
  ].join("\n");
  const v = isPreExistingInBase(head, base, 3);
  assert.equal(v?.preExisting, true);
  assert.equal(v?.matchedBaseLine, 5);
});

test("a modified flagged line does not match base — the regression survives (BOOP-471)", () => {
  const head = [
    "func Extract(dst string) error {",
    "    target := filepath.Join(dst, r.Name)",
    "    target = filepath.Clean(target) // the PR's fix-shaped change",
    "    return copyFile(r.Body, target)",
    "}",
  ].join("\n");
  const base = [
    "func Extract(dst string) error {",
    "    target := filepath.Join(dst, r.Name)",
    "    // unchanged defect: no canonicalization",
    "    return copyFile(r.Body, target)",
    "}",
  ].join("\n");
  const v = isPreExistingInBase(head, base, 3);
  assert.equal(v?.preExisting, false);
});

test("a window whose lines exist at base but never adjacently does not demote (BOOP-471)", () => {
  // The contiguity requirement's own fixture: every line of the window
  // exists in the base file — a per-line matcher would demote — but
  // they never sit adjacent there (beta sits between). Only the
  // contiguous-run match can answer "present at base", and it does
  // not, so the finding survives.
  const head = ["alphaMetrics(dataSource)", "gammaMetrics(sink)"].join("\n");
  const base = [
    "alphaMetrics(dataSource)",
    "betaMetrics(mid)",
    "gammaMetrics(sink)",
  ].join("\n");
  const v = isPreExistingInBase(head, base, 1);
  assert.equal(v?.preExisting, false);
});

test("a boilerplate window below the content floor is unevaluable (BOOP-471)", () => {
  // PR #835 review O2: near a file edge (the ±2 window clamps to as
  // few as one line) or around blank lines, the window can shrink to a
  // `}`-shaped neighborhood that matches ANYWHERE in the base file —
  // a match that would demote a finding sitting on a changed line.
  // Below the floor the window cannot identify a location: unevaluable,
  // the finding stays untouched. A per-line matcher would still call
  // both braces present at base, so this pins the floor, not just
  // contiguity.
  const head = ["}", "}"].join("\n");
  const base = ["func f() {", "}", "}", "func g() {", "}"].join("\n");
  const v = isPreExistingInBase(head, base, 1);
  assert.equal(v, null, "a window that cannot identify a location must not evaluate");
});

test("an unevaluable window (anchor outside the file) yields null (BOOP-471)", () => {
  assert.equal(isPreExistingInBase("one\ntwo", "one\ntwo", 9), null);
});

// --- gatePreExistingFindings ------------------------------------------------

test("a seeded pre-existing defect is stamped in place, never removed (BOOP-471)", async () => {
  const head = ["const cap = 100;", "const re = /(a+)+$/;", "match(re, input);"].join("\n");
  const base = ["const cap = 100;", "const re = /(a+)+$/;", "match(re, input);"].join("\n");
  const f = finding({ line: 2 });
  const r = await gatePreExistingFindings([f], {
    readHead: async () => head,
    readBase: async () => base,
    baseLabel: "abc1234",
  });
  assert.equal(r.checked, 1);
  assert.equal(r.readFailures, 0);
  assert.equal(r.demoted.length, 1);
  // The maintainer's 2026-11-03 decision: the demoted finding stays a
  // kept finding — the stamp is explicit, the removal is not the gate's.
  assert.equal(r.findings.length, 1);
  const d = r.findings[0]!;
  assert.equal(d.preExisting, true);
  assert.match(d.preExistingReason ?? "", /present at base abc1234/);
  assert.match(d.preExistingReason ?? "", /matched base line/);
  assert.equal(r.demoted[0]!.preExisting, true);
});

test("a genuine regression (introduced by the diff) survives untouched (BOOP-471)", async () => {
  const head = ["const cap = 100;", "const re = /(.*)*$/;", "match(re, input);"].join("\n");
  const base = ["const cap = 100;", "const re = /(a+)+$/;", "match(re, input);"].join("\n");
  const f = finding({ line: 2 });
  const r = await gatePreExistingFindings([f], {
    readHead: async () => head,
    readBase: async () => base,
  });
  assert.equal(r.demoted.length, 0);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0]!.preExisting, undefined, "a surviving finding carries no demote stamp");
});

test("a base read failure leaves the finding untouched (fail-soft) and is counted (BOOP-471)", async () => {
  const head = ["a", "b", "c"].join("\n");
  const f = finding({ line: 2 });
  const r = await gatePreExistingFindings([f], {
    readHead: async () => head,
    readBase: async () => null,
  });
  assert.equal(r.demoted.length, 0);
  assert.equal(r.findings.length, 1);
  assert.equal(r.readFailures, 1);
});

test("a head read failure leaves the finding untouched (fail-soft) and is counted (BOOP-471)", async () => {
  const f = finding({ line: 2 });
  const r = await gatePreExistingFindings([f], {
    readHead: async () => null,
    readBase: async () => "content",
  });
  assert.equal(r.demoted.length, 0);
  assert.equal(r.findings.length, 1);
  assert.equal(r.readFailures, 1);
});

test("an anchor outside the file is unevaluable and leaves the finding untouched (BOOP-471)", async () => {
  const f = finding({ line: 99 });
  const r = await gatePreExistingFindings([f], {
    readHead: async () => "a\nb",
    readBase: async () => "a\nb",
  });
  assert.equal(r.demoted.length, 0);
  assert.equal(r.findings.length, 1);
  assert.equal(r.unevaluable, 1);
  assert.equal(r.checked, 1);
});

test("findings without a path and line, and verified non-issues, are not checked (BOOP-471)", async () => {
  const orphan = finding({ id: "O-1", path: undefined, line: undefined });
  const nonIssue = finding({ id: "N-1", kind: "non-issue" });
  let reads = 0;
  const r = await gatePreExistingFindings([orphan, nonIssue], {
    readHead: async () => {
      reads += 1;
      return "a\nb\nc";
    },
    readBase: async () => "a\nb\nc",
  });
  assert.equal(reads, 0, "the gate reads nothing for an uncheckable finding");
  assert.equal(r.checked, 0);
  assert.equal(r.findings.length, 2);
  assert.equal(r.demoted.length, 0);
});

test("the stamped predicate is one definition for both post stages (BOOP-471)", () => {
  // PR #835 review O1 + round 2: the summary stage's row surgery and
  // the inlines stage's posted-set filter must not carry two spellings
  // of "stamped". Both helpers derive from stampedWithIdFindings
  // (preexisting.ts), so the id-less case is decided in one place.
  const stampedIded = finding({ id: "S-1", preExisting: true });
  // A hypothetical future writer that stamps without an id: STAMPED,
  // id-less (PR #835 review round 3, B1 — the stamp is what the id
  // guard filters on; without it here the test passes even with the
  // guard removed). Invisible to BOTH consumers — the finding keeps
  // its table row and posts its inline — rather than rendering in the
  // section while its inline posts (the two-stages-disagree drift the
  // consolidation closes).
  const stampedIdless = { ...finding({ id: "S-2", preExisting: true }), id: undefined };
  // PR #835 review round 8, F1: an UNSTAMPED id-less finding with its
  // own path. The stamped scope must not report it — without this
  // row, dropping the stamp requirement from the complement predicate
  // (making it about id-less-ness alone) passes every assertion here.
  const unstampedIdless = finding({ id: undefined, path: "src/unstamped.go" });
  const findings = [stampedIded, stampedIdless, unstampedIdless];
  const ids = preExistingStampedIds(findings);
  assert.deepEqual([...ids], ["S-1"]);
  assert.deepEqual(stampedWithIdFindings(findings).map((f) => f.id), ["S-1"]);
  // The visibility half (PR #835 review sf-idless + round 7 O1/F2/F4):
  // one wrapper owns the log spine for BOTH signals, the options object
  // names every argument, and the log line carries the signal so a
  // retrospective greps one invariant without parsing prose.
  const lines: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const errlog = (stage: string, msg: string, extra?: Record<string, unknown>) =>
    lines.push({ stage, msg, extra });
  reportIdlessFindings({
    errlog,
    stage: "summary",
    scope: "stamped-idless",
    consequence: "the presentation demotion skips it",
    findings,
  });
  reportIdlessFindings({
    errlog,
    stage: "inlines",
    scope: "stamped-idless",
    consequence: "its inline posts (fail open)",
    findings,
  });
  assert.deepEqual(
    lines.map((l) => l.msg),
    [
      "a pre-existing-stamped finding carries no id; the presentation demotion skips it",
      "a pre-existing-stamped finding carries no id; its inline posts (fail open)",
    ],
  );
  assert.deepEqual(lines.map((l) => (l.extra as { signal: string }).signal), [
    "stamped-id",
    "stamped-id",
  ]);
  // The unstamped id-less finding is not the stamped scope's signal:
  // its path never appears, so a predicate that forgets the stamp
  // requirement fails here.
  assert.deepEqual(lines.map((l) => (l.extra as { paths: string[] }).paths), [
    ["src/extract.go"],
    ["src/extract.go"],
  ]);
  reportIdlessFindings({
    errlog,
    stage: "summary",
    scope: "stamped-idless",
    consequence: "the presentation demotion skips it",
    findings: [stampedIded],
  });
  assert.equal(lines.length, 2, "no log when every stamped finding carries an id");
  // The broader scope (round 7 F5, confirmed deliberate): the gate's
  // writer-invariant watch reports ANY id-less finding, stamped or not,
  // under its own signal name.
  reportIdlessFindings({
    errlog,
    stage: "pre-existing-gate",
    scope: "any-idless",
    consequence: "the pre-existing gate did not evaluate it (fail open)",
    findings: [unstampedIdless],
  });
  assert.deepEqual(lines.map((l) => (l.extra as { signal: string }).signal).slice(-1), [
    "writer-invariant",
  ]);
  assert.match(lines[lines.length - 1]!.msg, /a finding arrived without an id/);
  // The contrast the pair of fixtures exists for: the finding the
  // stamped scope refused is the one the writer-invariant watch reports.
  assert.deepEqual(lines.map((l) => (l.extra as { paths: string[] }).paths).slice(-1), [
    ["src/unstamped.go"],
  ]);
});

test("the list's order is preserved (the reconciler's positional contract) (BOOP-471)", async () => {
  const head = ["const cap = 100;", "const re = /(a+)+$/;", "match(re, input);"].join("\n");
  const base = ["const cap = 100;", "const re = /(a+)+$/;", "match(re, input);"].join("\n");
  const first = finding({ id: "F-1", line: 1, title: "first" });
  const second = finding({ id: "F-2", line: 2, title: "second" });
  const third = finding({ id: "F-3", line: 3, title: "third" });
  const r = await gatePreExistingFindings([first, second, third], {
    readHead: async () => head,
    readBase: async () => base,
  });
  // F-2's window (lines 1-3) is fully present at base; all three stamp,
  // in place, in input order.
  assert.deepEqual(r.findings.map((f) => f.id), ["F-1", "F-2", "F-3"]);
  assert.equal(r.findings.every((f) => f.preExisting === true), true);
});

// --- the git-side readers, end to end -------------------------------------

// A real throwaway git repo exercises the whole stage path the way a
// clone does: merge-base, `git show <base>:<path>`, and the checkout
// read — one seeded pre-existing defect (the flagged window is
// unchanged at base) and one genuine regression (the flagged line the
// diff rewrote), in the same file.
async function seedRepo(): Promise<{ dir: string; base: string; head: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop471-"));
  const run = async (args: string[]) => {
    await execFileAsync("git", args, { cwd: dir });
  };
  await run(["init", "-b", "main"]);
  await run(["config", "user.email", "test@example.com"]);
  await run(["config", "user.name", "test"]);
  await run(["config", "commit.gpgsign", "false"]);
  // Base: the defect's neighborhood is already there (ten lines).
  await fs.writeFile(
    path.join(dir, "src.txt"),
    Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
  );
  await run(["add", "src.txt"]);
  await run(["commit", "-m", "base"]);
  const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  // Head: the PR appends one line below the unchanged defect block.
  await fs.writeFile(
    path.join(dir, "src.txt"),
    Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") +
      "\nline eleven appended\n",
  );
  await run(["add", "src.txt"]);
  await run(["commit", "-m", "head"]);
  const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  return { dir, base, head };
}

test("the stage end to end on a real repo: seeded pre-existing defect demoted, regression kept (BOOP-471)", async () => {
  const repo = await seedRepo();
  const ctx = stageCtx({
    repoDir: repo.dir,
    scope: {
      range: `${repo.base}...${repo.head}`,
      changedFiles: ["src.txt"],
      crossChecked: true,
    },
  } as unknown as Partial<Ctx>);
  const deps = {
    log: () => {},
    errlog: () => {},
    env: {},
    fs: await import("node:fs/promises"),
    execFile: async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
      try {
        const { stdout } = await execFileAsync(cmd, args, opts as never);
        return { stdout };
      } catch (err) {
        const e = err as { stderr?: string; code?: number };
        return { stdout: "", stderr: e.stderr ?? String(e), exitCode: e.code ?? 1 };
      }
    },
  } as unknown as Deps;
  // The defect: the flagged window (head lines 3-7) is verbatim at
  // base → stamped. The regression: the appended line's window (head
  // lines 9-11) carries the line the diff introduced → untouched.
  const preExisting = finding({ id: "PRE-1", path: "src.txt", line: 5, title: "the old defect" });
  const regression = finding({ id: "REG-1", path: "src.txt", line: 11, title: "the new defect" });
  const state = {
    findings: [preExisting, regression],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  // Both stay kept (the maintainer's stamp-in-place contract); only
  // the pre-existing one carries the stamp.
  assert.deepEqual(
    (state.findings as Finding[]).map((f) => f.id),
    ["PRE-1", "REG-1"],
  );
  assert.equal(state.findings?.[0]!.preExisting, true);
  assert.equal(state.findings?.[1]!.preExisting, undefined);
  assert.deepEqual(state.preExistingSummary, { ran: true, checked: 2, demoted: 1 });
  assert.match(
    state.findings?.[0]!.preExistingReason ?? "",
    /matched base line 3/,
  );
});

// --- the stage -------------------------------------------------------------

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MERGE_BASE = "abcdef0123456789abcdef0123456789abcdef01";

function stageCtx(over: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "acme",
    prRepo: "boop",
    prNumber: 7,
    prHeadSha: HEAD,
    prBaseRef: "main",
    reviewNumber: 1,
    repoDir: "/work/repo",
    scope: {
      range: `main...${HEAD}`,
      changedFiles: ["src/extract.go", "src/new.go"],
      crossChecked: true,
    },
    ...over,
  } as unknown as Ctx;
}

// A deps whose execFile dispatches on git argv:
//   merge-base <base> <head> -> MERGE_BASE
//   show <sha>:<path>        -> the fixture's base file content (or the error shape)
function stageDeps(over: {
  baseFiles?: Record<string, string>;
  workFiles?: Record<string, string>;
  mergeBase?: string | null;
  showExitCode?: number;
  onExec?: (cmd: string, args: string[]) => void;
} = {}): Deps {
  const baseFiles = over.baseFiles ?? {};
  const workFiles = over.workFiles ?? {};
  return {
    log: () => {},
    errlog: () => {},
    env: {},
    fs: {
      readFile: async (p: string) => {
        const hit = Object.entries(workFiles).find(([k]) => p.endsWith(k));
        if (hit) return hit[1];
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
      writeFile: async () => {},
      unlink: async () => {},
      rm: async () => {},
      mkdir: async () => {},
    },
    execFile: async (cmd: string, args: string[]) => {
      over.onExec?.(cmd, args);
      if (args[0] === "merge-base") {
        if (over.mergeBase === null) {
          return { stdout: "", stderr: "fatal: not a valid object name", exitCode: 1 };
        }
        return { stdout: `${over.mergeBase ?? MERGE_BASE}\n` };
      }
      if (args[0] === "show") {
        const spec = args[1] ?? "";
        const at = spec.indexOf(":");
        const p = at >= 0 ? spec.slice(at + 1) : "";
        if (over.showExitCode !== undefined) {
          return { stdout: "", stderr: "fatal: boom", exitCode: over.showExitCode };
        }
        if (p in baseFiles) return { stdout: baseFiles[p] };
        return { stdout: "", stderr: `fatal: path '${p}' does not exist in '${MERGE_BASE}'`, exitCode: 128 };
      }
      throw new Error(`unexpected exec: ${cmd} ${args.join(" ")}`);
    },
  } as unknown as Deps;
}

test("the stage stamps a pre-existing finding in place and records the audit trail (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: {
      "src/extract.go": "line one\nline two\nline three\nline four\nline five\n",
    },
    workFiles: {
      "src/extract.go": "line one\nline two\nline three\nline four\nline five\n",
    },
  });
  const state = {
    findings: [finding({ line: 2 })],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  // The maintainer's 2026-11-03 decision: the stamped finding STAYS a
  // kept finding — the narrator still sees it, so the benchmark's
  // serialization-as-usual carries it; the summary stage demotes its
  // presentation.
  assert.equal(state.findings?.length, 1);
  assert.equal(state.findings?.[0]!.preExisting, true);
  assert.match(state.findings?.[0]!.preExistingReason ?? "", /present at base abcdef0/);
  assert.deepEqual(state.preExistingSummary, {
    ran: true,
    checked: 1,
    demoted: 1,
  });
});

test("the stage leaves a genuine regression untouched (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: {
      "src/extract.go": "line one\nOLD two\nline three\nline four\nline five\n",
    },
    workFiles: {
      "src/extract.go": "line one\nline two\nline three\nline four\nline five\n",
    },
  });
  const state = {
    findings: [finding({ line: 2 })],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.equal(state.findings?.length, 1, "the regression survives, unstamped");
  assert.equal(state.findings?.[0]!.preExisting, undefined);
  assert.deepEqual(state.preExistingSummary, {
    ran: true,
    checked: 1,
    demoted: 0,
  });
});

test("a base read failure is fail-soft keep (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: {},
    workFiles: { "src/extract.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
    showExitCode: 1,
  });
  const state = {
    findings: [finding({ line: 2 })],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.equal(state.findings?.length, 1, "the finding survives the failed read");
  assert.equal(state.findings?.[0]!.preExisting, undefined, "no stamp without the base evidence");
  assert.deepEqual(state.preExistingSummary, {
    ran: true,
    checked: 1,
    demoted: 0,
  });
});

test("a file the PR created is left untouched — absent at base is the new-at-base answer (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: {},
    workFiles: { "src/new.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
  });
  const state = {
    findings: [finding({ id: "N-9", path: "src/new.go", line: 2 })],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.equal(state.findings?.length, 1);
  assert.equal(state.findings?.[0]!.preExisting, undefined);
  assert.deepEqual(state.preExistingSummary, {
    ran: true,
    checked: 1,
    demoted: 0,
  });
});

test("the stage skips visibly when the base commit cannot be resolved (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({ mergeBase: null });
  const state = {
    findings: [finding()],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.equal(state.findings?.length, 1, "fail-soft: the finding stays kept");
  assert.deepEqual(state.preExistingSummary, {
    ran: false,
    checked: 0,
    demoted: 0,
    reason: "the base commit could not be resolved",
  });
});

test("the stage skips visibly without a repo directory or a scope (BOOP-471)", async () => {
  const deps = stageDeps();
  const state = { findings: [finding()] } as unknown as State;
  await preExistingGateSubStage(stageCtx({ repoDir: undefined } as Partial<Ctx>), deps, {} as never, state);
  assert.deepEqual(state.preExistingSummary, {
    ran: false,
    checked: 0,
    demoted: 0,
    reason: "no repo directory was available",
  });
  assert.equal(state.findings?.length, 1);

  const state2 = { findings: [finding()] } as unknown as State;
  await preExistingGateSubStage(stageCtx({ scope: null } as Partial<Ctx>), deps, {} as never, state2);
  assert.deepEqual(state2.preExistingSummary, {
    ran: false,
    checked: 0,
    demoted: 0,
    reason: "the review scope could not be resolved",
  });
  assert.equal(state2.findings?.length, 1);
});

test("the gate logs an id-less finding and leaves it unstamped (the writer invariant's watch) (BOOP-471)", async () => {
  // PR #835 review round 6, F1: every writer of state.findings mints an
  // id (the expert parser `${name}-${i}`, static-analysis `static-*`,
  // obligations `OBL-N`, traps `TRAP-N`), so an id-less finding on the
  // kept list means a writer broke the invariant. The gate is the one
  // stage every kept finding passes through, so it watches: fail-open
  // (the finding is unstamped and flows exactly as before), logged.
  const ctx = stageCtx();
  const deps = stageDeps();
  const errs: Array<{ stage: string; msg: string }> = [];
  (deps as { errlog: (s: string, m: string, e?: Record<string, unknown>) => void }).errlog = (
    stage,
    msg,
  ) => errs.push({ stage, msg });
  const state = {
    findings: [finding({ id: undefined, path: "src/extract.go", line: 2 })],
    rejectedFindings: [],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.ok(
    errs.some(
      (e) =>
        e.stage === "pre-existing-gate" &&
        /without an id/.test(e.msg) &&
        /did not evaluate it/.test(e.msg),
    ),
    JSON.stringify(errs),
  );
  // Fail-open: the finding flows exactly as before, unstamped.
  assert.equal(state.findings?.length, 1);
  assert.equal(state.findings?.[0]!.preExisting, undefined);
  assert.deepEqual(state.preExistingSummary, { ran: false, checked: 0, demoted: 0 });
});
test("the stage records nothing to check when no finding is checkable (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps();
  const state = { findings: [] } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  assert.deepEqual(state.preExistingSummary, {
    ran: false,
    checked: 0,
    demoted: 0,
  });
  const state2 = {
    findings: [finding({ kind: "non-issue" })],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state2);
  assert.deepEqual(state2.preExistingSummary, {
    ran: false,
    checked: 0,
    demoted: 0,
  });
});

test("a re-run re-stamps the same findings and does not duplicate or drop anything (BOOP-471)", async () => {
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: { "src/extract.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
    workFiles: { "src/extract.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
  });
  const state = {
    findings: [finding({ id: "F-1", line: 2 }), finding({ id: "F-2", line: 4 })],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  const first = state.findings as Finding[];
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  const second = state.findings as Finding[];
  assert.deepEqual(second.map((f) => f.id), ["F-1", "F-2"], "the kept list is untouched by the re-run");
  assert.deepEqual(second.map((f) => f.preExisting), first.map((f) => f.preExisting));
  assert.deepEqual(state.preExistingSummary, { ran: true, checked: 2, demoted: 2 });
});

test("the stage logs one aggregate line plus one line per demote (BOOP-471)", async () => {
  const logs: Array<{ stage: string; msg: string }> = [];
  const ctx = stageCtx();
  const deps = stageDeps({
    baseFiles: { "src/extract.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
    workFiles: { "src/extract.go": "prepare(dataSource)\nflushMetrics(sink)\nauditTrail(log)\ncloseSession(db)\nreleaseLocks(all)" },
  });
  (deps as { log: (s: string, m: string, e?: Record<string, unknown>) => void }).log = (
    stage,
    msg,
  ) => logs.push({ stage, msg });
  const state = {
    findings: [finding({ line: 2 })],
  } as unknown as State;
  await preExistingGateSubStage(ctx, deps, {} as never, state);
  const applied = logs.filter((l) => l.stage === "pre-existing-gate" && l.msg === "applied pre-existing gate");
  assert.equal(applied.length, 1, "one aggregate line, like the kill filter's");
  const demoteLines = logs.filter((l) => l.msg === "demoted: flagged code present at base");
  assert.equal(demoteLines.length, 1);
});
