// BOOP-161: fix commit + push + fix-summary comment tests.
//
// Two layers, per the ticket's acceptance:
//   - fake-execFile unit tests pin the skip table (race / over-
//     bounds / permission), the zero-diff silence, the unverified
//     silence + tree discard, and the commit argv (identity, subject,
//     trailers) — the machine-readable contract.
//   - one real-git integration against a local bare remote proves
//     the plumbing end to end: exactly one commit, the committer,
//     the trailers, the push, and a fix summary that carries no
//     head-sha or checkpoint marker (the review-id marker is allowed).
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as realExecFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFixCommitMessage,
  fixPushRefspec,
  isSafeFixBranch,
  renderSkipReason,
  shipAutoFix,
} from "./autofix_ship.ts";
import { AUTOFIX_TRAILER, type AutofixReport } from "./autofix.ts";
import type { Ctx, Deps, OctokitLike, State } from "../types.ts";

const execAsync = promisify(realExecFile);

function fakeOctokit(args: { headRef?: string; headRepo?: string | null; omitRepo?: boolean; pushFails?: never } = {}): {
  octokit: OctokitLike;
  calls: { createComment: Array<{ body: string }>; pullsGet: number };
} {
  const calls = { createComment: [] as Array<{ body: string }>, pullsGet: 0 };
  const octokit = {
    rest: {
      issues: {
        createComment: async (a: { body: string }) => {
          calls.createComment.push({ body: a.body });
          return { data: { id: 1, body: a.body } };
        },
      },
      pulls: {
        get: async () => {
          calls.pullsGet++;
          // Three distinct wire shapes: a valid head repo, an
          // explicit null (deleted source repo — GitHub's actual
          // payload), and an absent property. The resolver must fail
          // closed for both of the latter; only a named, same-repo
          // head may ship.
          const repoField = args.omitRepo
            ? {}
            : { repo: args.headRepo === null ? null : { full_name: args.headRepo ?? "o/r" } };
          return { data: { head: { ref: args.headRef ?? "patch-1", ...repoField } } };
        },
      },
    },
  } as unknown as OctokitLike;
  return { octokit, calls };
}

// The fake git: dispatch on the subcommand, canned numstat / push
// behavior. Everything the ship step runs goes through here.
function fakeGit(opts: {
  stagedNumstat?: string;
  push?: { stderr?: string; exitCode?: number } | null;
}) {
  const calls: Array<string> = [];
  const fn = async (bin: string, args: string[], opts2?: { env?: unknown }) => {
    void opts2;
    if (bin !== "git") return { stdout: "", stderr: "", exitCode: 0 };
    calls.push(args.join(" "));
    const sub = args[0] === "-c" ? args[4] : args[0];
    if (sub === "diff" && args.includes("--numstat")) {
      return { stdout: opts.stagedNumstat ?? "", stderr: "", exitCode: 0 };
    }
    if (sub === "rev-parse") return { stdout: "abcdef1234567890abcdef1234567890abcdef12\n", stderr: "", exitCode: 0 };
    if (sub === "push") {
      if (opts.push && opts.push.exitCode) {
        const err = new Error(`push failed: ${opts.push.stderr}`) as Error & { stderr?: string; code?: unknown };
        err.stderr = opts.push.stderr;
        err.code = opts.push.exitCode;
        throw err;
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  return { fn, calls };
}

function makeDeps(execFile: Deps["execFile"]): Deps {
  return {
    fs: { readFile: async () => "", writeFile: async () => {}, unlink: async () => {}, rm: async () => {}, mkdir: async () => {} },
    execFile,
    jwt: { sign: () => "x" },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
    fetch: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
    env: { OPENROUTER_API_KEY: "k" },
    paths: { repoDir: "/work/repo", configSrc: "/cfg", netrc: "/tmp/netrc", gitconfig: "/tmp/gitconfig" },
    cleanup: { register: () => {}, runAll: async () => {} },
    log: () => {},
    errlog: () => {},
    setOctokit: () => {},
    getOctokit: () => null,
    currentCtx: () => ({}) as Ctx,
    postStatus: async () => {},
  } as unknown as Deps;
}

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "o",
    prRepo: "r",
    prNumber: 1,
    prHeadSha: "87bcc09abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    previousHeadSha: null,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    openrouterKeyPath: "/ok",
    statusCommentId: null,
    reactionCommentId: null,
    reviewId: "test-run-id",
    reviewNumber: 1,
    botLogin: null,
    triggeredBy: null,
    skipSkill: false,
    debug: false,
    home: "/home/runner",
    cwd: "/app",
    dashboardUrl: null,
    dashboardToken: null,
    runUrl: null,
    jobName: null,
    parentRunId: null,
    openrouterModel: "m",
    toolsEnabled: true,
    runnerCallTimeoutMs: 25 * 60 * 1000,
    expertTimeoutMs: 15 * 60 * 1000,
    walkthroughTimeoutMs: 10 * 60 * 1000,
    stepCap: 25,
    steLintEnabled: false,
    steMaxDrift: 0,
    steMaxIterations: 5,
    autofixDeadlineMs: 1_200_000,
    autofixMaxIterations: 4,
    autofixMaxFiles: 10,
    autofixMaxLines: 200,
    ...overrides,
  } as Ctx;
}

function verifiedReport(overrides: Partial<AutofixReport> = {}): AutofixReport {
  return {
    ran: true,
    fixed: [{ id: "O1", path: "src/util.ts", line: 12, note: "use the helper" }],
    skipped: [],
    iterations: 1,
    testFailed: false,
    verified: true,
    testCommand: "npm test",
    bounds: { ok: true, files: 1, changedLines: 4 },
    ...overrides,
  };
}

test("buildFixCommitMessage: subject carries the applied ids; both trailers present", () => {
  const msg = buildFixCommitMessage(verifiedReport({
    fixed: [
      { id: "O1", path: "src/util.ts", line: 12, note: "use the helper" },
      { id: "O2", path: "src/other.ts", line: 3, note: "guard added" },
    ],
  }));
  const lines = msg.split("\n");
  assert.equal(lines[0], "fix: apply Boop review fixes (O1, O2)");
  assert.match(msg, /- O1 \(src\/util\.ts:12\): use the helper/);
  assert.match(msg, /- O2 \(src\/other\.ts:3\): guard added/);
  // The trailer is the wire format BOOP-162 matches on synchronize.
  assert.ok(lines.includes(AUTOFIX_TRAILER));
  assert.ok(lines.includes("Generated with BoopPr"));
  // Trailers come last (git reads the final block).
  assert.equal(lines[lines.length - 1], "Generated with BoopPr");
});

test("ship: commits with the bot identity and pushes; the fix summary posts without a marker", async () => {
  const git = fakeGit({ stagedNumstat: "3\t1\tsrc/util.ts\n" });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport();
  await shipAutoFix(makeCtx(), makeDeps(git.fn), state, report);
  assert.equal(report.pushed, true);
  assert.equal(report.commitSha, "abcdef1234567890abcdef1234567890abcdef12");
  assert.equal(report.headRef, "patch-1");
  // The commit argv carries the -c identity pairs and the message.
  const commitCall = git.calls.find((c) => c.includes("commit"));
  assert.ok(commitCall, "expected a commit call");
  // rev-parse + push happened; exactly one commit.
  assert.equal(git.calls.filter((c) => c.includes("commit")).length, 1);
  const pushCall = git.calls.find((c) => c.startsWith("push"));
  assert.match(pushCall ?? "", /push origin HEAD:refs\/heads\/patch-1/);
  // The fix summary posted once, with the header + table. It carries
  // this run's review-id marker (cleanup identity on a resumed pod)
  // and none of the summary markers that would move the delta.
  assert.equal(calls.createComment.length, 1);
  assert.match(calls.createComment[0]!.body, /## 🐾 Boop applied 1 fix\n/);
  assert.match(calls.createComment[0]!.body, /\| O1 \| src\/util\.ts:12 \| use the helper \|/);
  assert.ok(calls.createComment[0]!.body.includes("<!-- boop-review-id: test-run-id -->"));
  assert.ok(!calls.createComment[0]!.body.includes("<!-- boop-head-sha:"));
  assert.ok(!calls.createComment[0]!.body.includes("<!-- boop-checkpoint:"));
});

test("ship: race — the push rejects non-fast-forward; skip comment, tree undone", async () => {
  const git = fakeGit({
    stagedNumstat: "3\t1\tsrc/util.ts\n",
    push: { stderr: "! [rejected] HEAD -> patch-1 (fetch first)", exitCode: 1 },
  });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport();
  await shipAutoFix(makeCtx(), makeDeps(git.fn), state, report);
  assert.equal(report.pushed, undefined);
  assert.equal(report.skip!.kind, "race");
  // Exit stays clean: no throw, one skip comment.
  assert.equal(calls.createComment.length, 1);
  assert.match(calls.createComment[0]!.body, /Boop skipped the auto-fix/);
  assert.match(calls.createComment[0]!.body, /branch moved while the fixer worked/);
  // The local fix commit was undone (reset --hard HEAD~1, then clean).
  assert.ok(git.calls.some((c) => c.includes("reset --hard HEAD~1")));
  assert.ok(git.calls.some((c) => c.includes("clean -fd")));
});

test("ship: permission — push 414; skip comment names the missing permission", async () => {
  const git = fakeGit({
    stagedNumstat: "3\t1\tsrc/util.ts\n",
    push: { stderr: "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 414", exitCode: 128 },
  });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport();
  await shipAutoFix(makeCtx(), makeDeps(git.fn), state, report);
  assert.equal(report.skip!.kind, "permission");
  assert.equal(calls.createComment.length, 1);
  assert.match(calls.createComment[0]!.body, /Contents write is not enabled/);
});

test("ship: over-bounds — the structured cap reason is quoted verbatim, no commit", async () => {
  const git = fakeGit({ stagedNumstat: "5\t2\ta.ts\n5\t2\tb.ts\n5\t2\tc.ts\n5\t2\td.ts\n" });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport({
    bounds: { ok: false, violations: [{ cap: "max_files", limit: 3, actual: 4 }], files: 4, changedLines: 28 },
  });
  await shipAutoFix(makeCtx({ autofixMaxFiles: 3, autofixMaxLines: 20 }), makeDeps(git.fn), state, report);
  assert.equal(report.skip!.kind, "bounds");
  assert.match(
    calls.createComment[0]!.body,
    /\{"cap":"max_files","limit":3,"actual":4\}/,
    "the structured reason must be quoted verbatim",
  );
  assert.equal(git.calls.some((c) => c.includes("commit")), false);
});

test("ship: zero diff after staging — no commit, no comment, silence", async () => {
  const git = fakeGit({ stagedNumstat: "" });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport();
  await shipAutoFix(makeCtx(), makeDeps(git.fn), state, report);
  assert.equal(report.pushed, undefined);
  assert.equal(calls.createComment.length, 0);
  assert.equal(git.calls.some((c) => c.includes("commit")), false);
  assert.match(report.skip!.reason, /zero diff/);
});

test("ship: unverified tree — silence + discard, no comment", async () => {
  const git = fakeGit({ stagedNumstat: "3\t1\ta.ts\n" });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport({ verified: false, testFailed: true });
  await shipAutoFix(makeCtx(), makeDeps(git.fn), state, report);
  assert.equal(report.skip!.kind, "unverified");
  assert.equal(calls.createComment.length, 0);
  assert.equal(git.calls.some((c) => c.includes("commit")), false);
  // Plain discard (nothing committed locally): reset --hard, not HEAD~1.
  assert.ok(git.calls.some((c) => c.trim() === "reset --hard"));
});

test("ship: local review mode ships nothing", async () => {
  const git = fakeGit({ stagedNumstat: "3\t1\ta.ts\n" });
  const { octokit, calls } = fakeOctokit();
  const state: State = { octokit };
  const report = verifiedReport();
  await shipAutoFix(makeCtx({ localReview: true }), makeDeps(git.fn), state, report);
  assert.equal(report.skip!.kind, "local");
  assert.equal(calls.createComment.length, 0);
  assert.equal(git.calls.length, 2); // reset + clean only
});

test("renderSkipReason: the three reasons are prose the author can act on", () => {
  assert.match(renderSkipReason("race", ""), /@BoopPr review/);
  assert.match(renderSkipReason("permission", ""), /Contents write/);
  assert.match(renderSkipReason("bounds", '{"cap":"max_lines","limit":200,"actual":220}'), /max_lines/);
});

// --- the real-git integration -------------------------------------------

test("ship integration: a bare remote receives exactly one commit with the right identity and trailers", { skip: process.env.BOOP_SKIP_GIT_IT === "1" }, async (t) => {
  // The acceptance's "fake bare remote": a real local bare repo as
  // origin, a real clone as the runner's repoDir, real git for every
  // call. Skipped automatically when no git binary exists.
  try {
    await execAsync("git", ["--version"]);
  } catch {
    t.skip("no git binary");
    return;
  }
  const base = await mkdtemp(join(tmpdir(), "boop390-"));
  try {
    const originPath = join(base, "origin.git");
    const seedPath = join(base, "seed");
    const repoDir = join(base, "work");
    const run = async (cwd: string, ...args: string[]) =>
      (await execAsync("git", args, { cwd })).stdout as string;

    await execAsync("git", ["init", "--bare", "--initial-branch=main", originPath]);
    await execAsync("git", ["init", seedPath]);
    await run(seedPath, "config", "user.email", "seed@example.com");
    await run(seedPath, "config", "user.name", "Seed");
    await writeFile(join(seedPath, "src-stand-in.txt"), "original\n");
    await run(seedPath, "add", "-A");
    await run(seedPath, "commit", "-m", "initial");
    await run(seedPath, "push", originPath, "HEAD:refs/heads/patch-1");
    // Point the bare repo's HEAD at the branch that exists, so the
    // clone is not an empty checkout of an unborn default branch.
    await execAsync("git", ["--git-dir", originPath, "symbolic-ref", "HEAD", "refs/heads/patch-1"]);
    await execAsync("git", ["clone", originPath, repoDir]);
    // The seed clone's HEAD is a detached sha? No — clone of the
    // default branch; the ship commits on top of HEAD either way.

    // The runner-config gitconfig the ship env points at.
    const gitconfig = join(base, "gitconfig");
    await writeFile(gitconfig, "[safe]\n\tdirectory = *\n");

    let gitCalls = 0;
    const deps = {
      fs: {
        readFile: realFsRead,
        writeFile: (p: string, b: string) => writeFile(p, b),
        unlink: async () => {},
        rm: async () => {},
        mkdir: async () => {},
      },
      execFile: async (bin: string, args: string[], o?: Record<string, unknown>) => {
        gitCalls++;
        return execAsync(bin, args, o as never);
      },
      jwt: { sign: () => "x" },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
      fetch: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
      env: { OPENROUTER_API_KEY: "k" },
      paths: { repoDir, configSrc: "/cfg", netrc: join(base, "netrc"), gitconfig },
      cleanup: { register: () => {}, runAll: async () => {} },
      log: () => {},
      errlog: (s: string, m: string, e?: unknown) => console.log("IT-ERR", s, m, JSON.stringify(e)),
      setOctokit: () => {},
      getOctokit: () => null,
      currentCtx: () => ({}) as Ctx,
      postStatus: async () => {},
    } as unknown as Deps;

    const { octokit, calls } = fakeOctokit({ headRef: "patch-1" });
    const state: State = { octokit };
    const report = verifiedReport({
      fixed: [{ id: "O1", path: "src-stand-in.txt", line: 1, note: "replace the stub" }],
      bounds: { ok: true, files: 1, changedLines: 1 },
    });
    const ctx = makeCtx({ repoDir, home: base });
    // The agent's edit, applied to the working tree the same way
    // edit_file would leave it.
    await writeFile(join(repoDir, "src-stand-in.txt"), "fixed contents\n");
    await shipAutoFix(ctx, deps, state, report);

    assert.equal(report.pushed, true, "the push must land");
    const pushedTip = (await run(originPath, "rev-parse", "refs/heads/patch-1")).trim();
    const seedSha = (await run(seedPath, "rev-parse", "HEAD")).trim();
    assert.notEqual(pushedTip, seedSha, "the fix commit must be on the remote");

    // Exactly one commit between seed and tip, with the right
    // committer, subject, body and both trailers.
    const count = Number((await run(originPath, "rev-list", "--count", `${seedSha}..${pushedTip}`)).trim());
    assert.equal(count, 1);
    const log = await run(originPath, "log", "-1", "--format=%an%n%ae%n%B", pushedTip);
    const [name, email, ...bodyLines] = log.split("\n");
    assert.equal(name, "BoopPr[bot]");
    assert.equal(email, "BoopPr[bot]@users.noreply.github.com");
    assert.equal(bodyLines[0], "fix: apply Boop review fixes (O1)");
    assert.match(log, /- O1 \(src-stand-in\.txt:1\): replace the stub/);
    assert.ok(log.split("\n").includes(AUTOFIX_TRAILER));
    assert.ok(log.split("\n").includes("Generated with BoopPr"));

    // The fix summary posted once, carries the review-id marker, and
    // none of the summary markers (the delta contract).
    assert.equal(calls.createComment.length, 1);
    assert.match(calls.createComment[0]!.body, /## 🐾 Boop applied 1 fix/);
    assert.ok(calls.createComment[0]!.body.includes("<!-- boop-review-id: test-run-id -->"));
    assert.ok(!calls.createComment[0]!.body.includes("<!-- boop-head-sha:"));
    assert.ok(!calls.createComment[0]!.body.includes("<!-- boop-checkpoint:"));

    // The local tree is clean after the push (the committed change
    // is IN the commit).
    const status = (await run(repoDir, "status", "--porcelain")).trim();
    assert.equal(status, "");
    void gitCalls;
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

async function realFsRead(p: string): Promise<string> {
  return readFile(p, "utf8");
}
// --- BOOP-565: the push target is the branch the run declares ----------

test("fixPushRefspec builds HEAD:refs/heads/<branch> and nothing else", () => {
  assert.equal(fixPushRefspec("patch-1"), "HEAD:refs/heads/patch-1");
  assert.equal(fixPushRefspec("fix/agent-fix-1"), "HEAD:refs/heads/fix/agent-fix-1");
  for (const bad of [
    "",
    " ",
    "main --force",
    "-x",
    "--upload-pack=evil",
    "../main",
    "a..b",
    "a//b",
    "x.lock",
    ".hidden",
    "trailing.",
    "with space",
  ]) {
    assert.throws(() => fixPushRefspec(bad), /refusing to push/);
    assert.equal(isSafeFixBranch(bad), false, `${JSON.stringify(bad)} must not be a safe branch name`);
  }
  assert.equal(isSafeFixBranch("patch-1"), true);
  assert.equal(isSafeFixBranch("fix/agent-fix-1"), true);
});

test("ship refuses to push when the declared branch is not a safe ref", async () => {
  // The PR author names their own branch, so resolveHeadRef + the
  // refspec guard are what stand between an arbitrary branch name
  // and the push argv. An unsafe name resolves to null upstream,
  // the ship path takes the unverified skip, and git is never
  // invoked with a push.
  for (const bad of ["a..b", "main --force", "refs/heads/main", "x.lock", "-d"]) {
    const git = fakeGit({});
    const { octokit, calls } = fakeOctokit({ headRef: bad });
    const state = { findings: [], octokit };
    await shipAutoFix(
      makeCtx({}),
      makeDeps(git.fn),
      state as never,
      verifiedReport(),
    );
    assert.equal(
      git.calls.filter((c) => c.startsWith("push")).length,
      0,
      `no push argv for branch ${JSON.stringify(bad)}`,
    );
    assert.equal(calls.createComment.length, 0, "no skip comment for an unverifiable branch ref");
    assert.equal((state as { autofixReport?: unknown }).autofixReport, undefined, "nothing shipped");
  }
});

// BOOP-565: a fork PR's head branch lives in the fork, not the base
// repository the Job cloned. The fix push must never land on the
// base repository's same-named branch — and the per-Job token
// cannot reach the fork anyway. Refuse before git runs.
test("ship: a fork PR is refused; no push, no comment, fork_pr reason", async () => {
  const git = fakeGit({});
  const { octokit, calls } = fakeOctokit({ headRef: "patch-1", headRepo: "octocat/boop" });
  const state = { findings: [], octokit };
  const report = verifiedReport();
  await shipAutoFix(
    makeCtx({}),
    makeDeps(git.fn),
    state as never,
    report,
  );
  assert.equal(
    git.calls.filter((c) => c.startsWith("push")).length,
    0,
    "no push argv for a fork PR",
  );
  assert.equal(calls.createComment.length, 0, "forks are a normal outcome; no comment");
  assert.match(report.skip?.reason ?? "", /^fork_pr:/);
  assert.equal(report.pushed, undefined);
});

test("ship: an unresolvable head repository is refused; no push, no comment, unresolvable reason", async () => {
  // GitHub returns head.repo: null when a PR's source repository is
  // deleted. Both that exact payload and an absent repo property
  // leave the push target unknown, so the ship step refuses rather
  // than assuming the base repository.
  for (const shape of [
    { name: "explicit null (deleted source repo)", args: { headRef: "patch-1", headRepo: null } },
    { name: "absent repo property", args: { headRef: "patch-1", omitRepo: true } },
  ]) {
    const git = fakeGit({});
    const { octokit, calls } = fakeOctokit(shape.args);
    const state = { findings: [], octokit };
    const report = verifiedReport();
    await shipAutoFix(
      makeCtx({}),
      makeDeps(git.fn),
      state as never,
      report,
    );
    assert.equal(
      git.calls.filter((c) => c.startsWith("push")).length,
      0,
      `${shape.name}: no push argv when the head repository cannot be determined`,
    );
    assert.equal(calls.createComment.length, 0, `${shape.name}: no comment`);
    assert.match(report.skip?.reason ?? "", /^head_repository_unresolvable:/, shape.name);
    assert.equal(report.pushed, undefined);
  }
});
