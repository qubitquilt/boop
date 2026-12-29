// Local git working-tree and branch review preparation.
//
// Lets `boop review` (without a GitHub PR ref) review local commits or
// uncommitted working-tree changes using the exact same runner pipeline.
// Never mutates the user's working tree: when uncommitted changes exist,
// they are snapshotted into an isolated worktree under $BOOP_HOME.

import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { reviewRunDirs, ensureReviewDirs } from "../../scripts/paths.ts";

const execFile = promisify(execFileCb);

export interface LocalGitTarget {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  dirty: boolean;
  changedFiles: string[];
  worktreeDir: string;
  outDir: string;
  workdir: string;
}

export function parseGitHubRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch && httpsMatch[1] && httpsMatch[2]) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  const sshMatch = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (sshMatch && sshMatch[1] && sshMatch[2]) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  return null;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function gitTry(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

async function detectBaseRef(repoRoot: string, explicitBase?: string | null): Promise<string> {
  if (explicitBase) return explicitBase;
  const originHead = await gitTry(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead) {
    return originHead.replace(/^origin\//, "");
  }
  for (const candidate of ["main", "master", "develop"]) {
    if (await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", candidate])) {
      return candidate;
    }
    if (await gitTry(repoRoot, ["rev-parse", "--verify", "--quiet", `origin/${candidate}`])) {
      return candidate;
    }
  }
  return "HEAD";
}

function sanitizeBranch(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "detached";
}

async function resolveCommitish(repoRoot: string, ref: string): Promise<string> {
  const direct = await gitTry(repoRoot, ["rev-parse", "--verify", ref]);
  if (direct) return direct;
  const remote = await gitTry(repoRoot, ["rev-parse", "--verify", `origin/${ref}`]);
  if (remote) return remote;
  throw new Error(`boop review: cannot resolve git ref '${ref}'`);
}

export async function prepareLocalGitReview(opts: {
  cwd?: string;
  baseRef?: string | null;
  outDirOverride?: string | null;
  workdirOverride?: string | null;
}): Promise<LocalGitTarget> {
  const cwd = opts.cwd ?? process.cwd();
  const repoRoot = await gitTry(cwd, ["rev-parse", "--show-toplevel"]);
  if (!repoRoot) {
    throw new Error(
      "boop review: not inside a git repository (pass <owner/repo#N> or a PR URL to review a GitHub PR)",
    );
  }

  const remoteUrl = await gitTry(repoRoot, ["remote", "get-url", "origin"]);
  const parsedRemote = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
  const owner = parsedRemote?.owner ?? "local";
  const repo = parsedRemote?.repo ?? path.basename(repoRoot);

  const branchRaw = await gitTry(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRaw && branchRaw !== "HEAD" ? branchRaw : "detached";
  const baseRef = await detectBaseRef(repoRoot, opts.baseRef);
  const baseSha = await resolveCommitish(repoRoot, baseRef);
  const headCommit = await git(repoRoot, ["rev-parse", "HEAD"]);

  const statusPorcelain = await git(repoRoot, ["status", "--porcelain"]);
  const dirty = statusPorcelain.length > 0;

  const branchTag = `local-${sanitizeBranch(branch)}`;
  const dirs = reviewRunDirs({
    owner,
    repo,
    number: 0,
    headSha: headCommit,
  });
  const baseWorkdir = opts.workdirOverride
    ? path.resolve(opts.workdirOverride)
    : path.join(path.dirname(dirs.workdir), branchTag, "workdir");
  const outDir = opts.outDirOverride
    ? path.resolve(opts.outDirOverride)
    : path.join(path.dirname(dirs.output), branchTag, "output");

  await ensureReviewDirs({ home: dirs.home, runDir: dirs.runDir, workdir: baseWorkdir, output: outDir });
  const worktreeDir = path.join(baseWorkdir, "repo");

  // Always recreate the snapshot worktree cleanly so it mirrors the
  // user's current branch/working-tree without mutating their repo.
  await gitTry(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
  await fs.rm(worktreeDir, { recursive: true, force: true });
  await execFile("git", ["worktree", "add", "--detach", "--force", worktreeDir, headCommit], {
    cwd: repoRoot,
  });

  // Ensure baseRef exists locally inside the worktree's shared object store
  // so `git diff <baseRef>...<headSha>` resolves cleanly.
  if (!(await gitTry(worktreeDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}`]))) {
    await gitTry(worktreeDir, ["branch", "-f", baseRef, baseSha]);
  }

  let headSha = headCommit;
  if (dirty) {
    // Apply tracked diff (staged + unstaged) into the isolated worktree
    const diffRes = await execFile("git", ["diff", "HEAD"], {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (diffRes.stdout) {
      await new Promise<void>((resolve, reject) => {
        const proc = execFileCb("git", ["apply", "--allow-empty"], { cwd: worktreeDir }, (err) => {
          if (err) reject(err);
          else resolve();
        });
        proc.stdin?.end(diffRes.stdout);
      });
    }
    // Copy untracked (non-ignored) files into the isolated worktree
    const untrackedRaw = await git(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
    if (untrackedRaw) {
      for (const rel of untrackedRaw.split("\n").filter(Boolean)) {
        const src = path.join(repoRoot, rel);
        const dst = path.join(worktreeDir, rel);
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.copyFile(src, dst);
      }
    }
    // Commit snapshot in the detached worktree ONLY so the runner's
    // git diff/log tools see one clean commit SHA.
    await execFile("git", ["add", "-A"], { cwd: worktreeDir });
    const stagedCheck = await gitTry(worktreeDir, ["diff", "--cached", "--name-only"]);
    if (stagedCheck) {
      await execFile(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.name=boop-local",
          "-c",
          "user.email=boop-local@local",
          "commit",
          "--no-verify",
          "-m",
          "boop local snapshot",
        ],
        { cwd: worktreeDir },
      );
      headSha = await git(worktreeDir, ["rev-parse", "HEAD"]);
    }
  }

  const diffRange = baseSha === headSha ? `${baseSha}..${headSha}` : `${baseSha}...${headSha}`;
  const filesOut = await gitTry(worktreeDir, ["diff", "--name-only", diffRange]);
  const changedFiles = filesOut ? filesOut.split("\n").filter(Boolean) : [];

  return {
    repoRoot,
    owner,
    repo,
    branch,
    baseRef,
    baseSha,
    headSha,
    dirty,
    changedFiles,
    worktreeDir,
    outDir,
    workdir: baseWorkdir,
  };
}
