// BOOP-14: tenant-repo onboarding init mode.
//
// When the runner is invoked with BOOP_INIT_MODE=1, the
// orchestrator (index.ts's main entry point) skips every
// LLM stage and runs the heavy clone + LFS pull into the
// PVC at /work. Once the working tree is ready, the runner
// POSTs the receiver's internal route
//
//   POST /api/internal/onboarding/{tenant}/{owner}/{name}/complete
//
// with the head SHA the init path resolved. The receiver
// flips tenant_repos.onboarding_state from "provisioning"
// to "ready" so the runner (BOOP-15) can mount the PVC
// for subsequent reviews.
//
// The init path deliberately reuses the same runner image
// as a review so a toolchain bump (BOOP-9) rolls the
// init path along with the review path. The differences
// from a review Job are:
//
//   - BOOP_INIT_MODE=1 (early exit at the entry point)
//   - BOOP_TENANT_ID env var carries the tenant slug
//   - PR_BASE_REF is the branch to clone, shared with
//     the review Job's env contract
//   - GITHUB_APP_INSTALLATION_ID identifies the tenant's
//     installation; the orchestrator mints a token from
//     the mounted App key unless a local token override
//     is present
//
// The init mode shares the runner's existing git.ts
// primitives: writeCredentialFile, writeGitconfig, the
// `git clone` + `git lfs install --local` + `git fetch` +
// `git checkout` sequence. The scoped LFS pull
// (BOOP-7) is skipped because the init path has no diff
// to enumerate — it does a full `git lfs fetch && git lfs
// checkout` so the working tree holds every LFS object
// the first review would otherwise pull per-PR.
//
// The init Job's K8s name is
//
//   boop-init-<tenant>-<owner>-<name>
//
// and the receiver's internal route anchors the per-Job
// token (BOOP-13) against that name. A leaked init Job
// token is scoped to one tenant-repo.

import { writeCredentialFile, writeGitconfig, createCleanupRegistry, gitEnvNoPrompt } from "./git.ts";
import { assertSafeRef, assertSafeSha } from "./security.ts";
import { buildCodeGraphIndex } from "./codegraph.ts";
import type { Ctx, CleanupRegistry, Deps, ExecFileLike, FsLike } from "../types.ts";

export interface InitModeOpts {
  ctx: Pick<Ctx, "prOwner" | "prRepo" | "prBaseRef" | "prHeadSha" | "home"> & {
    tenantId?: string | null;
  };
  fs: FsLike;
  execFile: ExecFileLike;
  paths: { repoDir: string; netrc: string; gitconfig: string };
  // GitHub installation token for the credential file. The
  // orchestrator resolves an explicit local override or mints
  // one from the mounted App key before calling runInitMode.
  installationToken: string;
  // Dashboard URL + token for the complete notification.
  dashboardUrl: string | null;
  dashboardToken: string | null;
  tenantId: string;
  // Repo name in K8s. Used only for diagnostic logging
  // (the receiver already knows who we are via the
  // X-BOOP-Runner-Token anchor).
  jobName: string;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
}

// runInitMode is the BOOP-14 init Job entry point. The
// orchestrator (index.ts) calls this when BOOP_INIT_MODE=1
// is set; the function never returns to the LLM path.
//
// The shape mirrors cloneRepo (the review Job's git
// dance) so a future bug fix in either path can be
// ported. The differences are:
//
//   1. The init path writes the credential file with the
//      installation token resolved by the orchestrator.
//   2. The init path does a full `git lfs fetch` (no
//      scope to a diff) because the working tree is
//      shared across all future reviews.
//   3. The init path POSTs the receiver's internal route
//      instead of the runner's dashboard endpoints.
//
// A failure at any step throws — the caller (the
// orchestrator's catch) logs the error and K8s surfaces
// the failed init Job in `kubectl get jobs`.
export async function runInitMode(opts: InitModeOpts): Promise<void> {
  const cleanup = createCleanupRegistry({ errlog: opts.errlog });
  try {
    await runInitModeWithCleanup(opts, cleanup);
  } finally {
    await cleanup.runAll();
  }
}

async function runInitModeWithCleanup(opts: InitModeOpts, cleanup: CleanupRegistry): Promise<void> {
  const { ctx, fs, execFile, paths, installationToken, dashboardUrl, dashboardToken, tenantId, jobName, log } = opts;
  if (!tenantId) {
    throw new Error("init mode: BOOP_TENANT_ID is required");
  }

  await fs.rm(paths.repoDir, { recursive: true, force: true });
  await fs.mkdir(paths.repoDir, { recursive: true });
  await writeCredentialFile(installationToken, fs, cleanup, paths);
  await writeGitconfig(fs, cleanup, paths);

  const gitEnv: NodeJS.ProcessEnv = {
    ...gitEnvNoPrompt(),
    GIT_CONFIG_GLOBAL: paths.gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: ctx.home,
  };

  const baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);

  log("init", "cloning repo for tenant-repo onboarding", {
    tenant: tenantId,
    repo: `${ctx.prOwner}/${ctx.prRepo}`,
    dir: paths.repoDir,
    branch: baseRef,
  });

  // Bare clone — `--no-checkout` so the LFS smudge filter
  // has a chance to fire on the subsequent checkout. The
  // ticket (214c) prescribes:
  //   1. git clone --no-checkout
  //   2. git lfs install --local
  //   3. git checkout <default_branch>
  //   4. git lfs pull (full pull)
  //   5. POST /api/internal/onboarding/.../complete
  await execFile(
    "git",
    [
      "-c", "protocol.version=2",
      "clone",
      "--no-checkout",
      `https://github.com/${ctx.prOwner}/${ctx.prRepo}.git`,
      paths.repoDir,
    ],
    { env: gitEnv, timeout: 5 * 60 * 1000 },
  );

  // BOOP-6: register LFS smudge / clean filters scoped
  // to this clone. `--local` writes to .git/config so the
  // filters cannot leak into the next Job's clone. The
  // B-1 fallback (BOOP-6 review feedback) catches the
  // "git-lfs not installed" failure and proceeds without
  // LFS filters — the init path can still complete
  // (non-LFS repos) and the receiver's /complete endpoint
  // flips state regardless.
  log("init", "registering LFS filters (--local)", { dir: paths.repoDir });
  try {
    await execFile(
      "git",
      ["lfs", "install", "--local"],
      { env: gitEnv, cwd: paths.repoDir, timeout: 60_000 },
    );
  } catch (err) {
    log("init", "git lfs install --local failed (git-lfs likely missing); proceeding without LFS filters", {
      dir: paths.repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }

  // Fetch the default branch (depth=50 mirrors the
  // review path so a future patch-set diff has history
  // to walk).
  await execFile(
    "git",
    [
      "-c", "protocol.version=2",
      "fetch",
      "origin",
      baseRef,
    ],
    { env: gitEnv, cwd: paths.repoDir, timeout: 5 * 60 * 1000 },
  );

  log("init", "checking out default branch", { branch: baseRef });
  await execFile(
    "git",
    [
      "checkout",
      "-B",
      baseRef,
      `origin/${baseRef}`,
    ],
    { env: gitEnv, cwd: paths.repoDir, timeout: 60_000 },
  );

  // Full LFS pull: every LFS object lives in the PVC so
  // future review Jobs do not pay the LFS fetch cost
  // again. The review path's scoped pull (BOOP-7) is
  // per-PR and only fetches objects in the diff range;
  // the init path has no diff range, so the full pull is
  // the right shape.
  log("init", "full LFS pull", { dir: paths.repoDir });
  try {
    await execFile(
      "git",
      ["lfs", "fetch", "--all"],
      { env: gitEnv, cwd: paths.repoDir, timeout: 30 * 60 * 1000 },
    );
    await execFile(
      "git",
      ["lfs", "checkout"],
      { env: gitEnv, cwd: paths.repoDir, timeout: 30 * 60 * 1000 },
    );
  } catch (err) {
    // Same fallback shape as cloneRepo: a missing
    // git-lfs binary should not abort the init path.
    // The receiver's complete endpoint will still
    // flip state and future review Jobs that need LFS
    // objects will pay the fetch cost themselves
    // (matching the BOOP-6 B-1 fallback).
    log("init", "git lfs fetch/checkout failed; proceeding without LFS objects", {
      dir: paths.repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }

  // BOOP-107: build the CodeGraph index against the checked-out
  // default branch, so every later review of this repo finds a
  // graph instead of building one.
  //
  // Why here and not per-review: the review Job is a single-shot
  // process with a hard 30-minute budget and backoffLimit=0. The
  // index is per-repo, identical for every PR until the base
  // moves, and this Job is already sitting on a working tree with
  // nothing to review and no deadline pressure — the cheapest
  // possible place to pay for it once.
  //
  // Why the BASE ref and not a PR head: the graph then describes
  // the code as it existed before any PR, so a PR cannot ship a
  // codegraph.json that excludes its own files from the graph used
  // to decide what to review.
  //
  // Fail-forward, like the `git lfs install --local` fallback
  // above: a repo with no graph still reviews fine, so a failure
  // here must not abort onboarding. The complete POST runs either
  // way.
  //
  // The logged stats are the first real measurement of index
  // size and build cost on a tenant PVC — both were unknown, and
  // BOOP-106's WAL valve and BOOP-111's depth choice are sized
  // against them.
  const graph = await buildCodeGraphIndex(execFile, paths.repoDir);
  if (!graph.built) {
    log("init", "codegraph index unavailable; reviews will run without a graph", {
      dir: paths.repoDir,
      elapsed_ms: graph.elapsedMs,
      err: graph.error,
    });
  } else {
    log("init", "codegraph index built", {
      dir: paths.repoDir,
      files: graph.status.fileCount,
      symbols: graph.status.nodeCount,
      edges: graph.status.edgeCount,
      elapsed_ms: graph.elapsedMs,
      db_bytes: graph.status.dbSizeBytes,
      wal_bytes: graph.status.walSizeBytes,
    });
  }

  // Resolve the head SHA so the receiver can stamp
  // last_synced_sha on the tenant_repos row. We use
  // `git rev-parse HEAD` rather than relying on the
  // checked-out branch tip because a future init path
  // might check out a specific tag (not implemented
  // today; the receiver-side helper hardcodes "main").
  const { stdout: headShaRaw } = await execFile(
    "git",
    ["rev-parse", "HEAD"],
    { env: gitEnv, cwd: paths.repoDir, timeout: 30_000 },
  );
  const headSha = assertSafeSha("HEAD", headShaRaw.trim());

  // POST the receiver's complete route. The token is
  // the per-Job token minted for this init Job's name
  // (BOOP-13), so the receiver's checkJobToken anchor
  // matches.
  if (!dashboardUrl || !dashboardToken) {
    throw new Error(
      "init mode: BOOP_DASHBOARD_URL and BOOP_DASHBOARD_TOKEN are required (the init path needs them to POST /api/internal/onboarding/.../complete)",
    );
  }
  log("init", "notifying receiver of completed onboarding", {
    tenant: tenantId,
    repo: `${ctx.prOwner}/${ctx.prRepo}`,
    head_sha: headSha,
  });
  const url = `${dashboardUrl.replace(/\/$/, "")}/api/internal/onboarding/${encodeURIComponent(tenantId)}/${encodeURIComponent(ctx.prOwner)}/${encodeURIComponent(ctx.prRepo)}/complete`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-BOOP-Runner-Token": dashboardToken,
    },
    body: JSON.stringify({ head_sha: headSha }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`init mode: complete POST returned ${resp.status}: ${text}`);
  }

  log("init", "tenant-repo onboarding complete", {
    tenant: tenantId,
    repo: `${ctx.prOwner}/${ctx.prRepo}`,
    job: jobName,
    head_sha: headSha,
  });
}
