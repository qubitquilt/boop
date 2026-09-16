// GC for the BOOP_HOME review tree (`bun run gc`).
//
// Reviews accumulate GB of run dirs:
//
//   $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<sha>/{workdir,output}
//
// The workdir is only resume evidence for a FAILED run; a
// completed run's output/ is the canonical record. `bun run
// review` already deletes the workdir after a successful run —
// this script handles the rest:
//
//   - verified-complete run dirs older than the retention age
//     (the whole <sha>/ dir; the output bundle is the artifact
//     and goes with it)
//   - stale worktree registrations in the shared repo store
//     ($BOOP_HOME/repos/<org>-<repo>), pruned after deletions
//   - orphan repo stores (no remaining run dir under any PR)
//     with --prune-repos
//
// NEVER touched:
//   - <pr#>/meta/ — the grounding narrative + runs index; it
//     lives above the SHA dir and outlives every run
//   - run dirs with an empty/missing output/ (a crashed or
//     interrupted run whose workdir is the resume evidence)
//
// Dry-run by default: prints what would be deleted and the
// reclaim estimate. --apply performs the deletions.

import fs from "node:fs/promises";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

import { boopHome } from "./paths.ts";
import { gitEnvNoLfs } from "./repo-cache.ts";

const execFile = promisify(execFileCb);

const DEFAULT_MAX_AGE_DAYS = 14;

function parseArgs(argv: string[]): {
  maxAgeDays: number;
  apply: boolean;
  pruneRepos: boolean;
  help: boolean;
} {
  const out = {
    maxAgeDays: DEFAULT_MAX_AGE_DAYS,
    apply: false,
    pruneRepos: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--apply") out.apply = true;
    else if (a === "--prune-repos") out.pruneRepos = true;
    else if (a === "--max-age-days") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`[gc] --max-age-days expects a non-negative number, got '${argv[i]}'`);
        process.exit(2);
      }
      out.maxAgeDays = n;
    } else {
      console.error(`[gc] unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

// dirSize is a recursive du. Only called on candidate dirs (dry
// run) — the apply path does not need the number.
async function dirSize(p: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(p, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(p, e.name);
    if (e.isDirectory()) {
      total += await dirSize(full);
    } else {
      try {
        total += (await fs.stat(full)).size;
      } catch {
        // vanished mid-walk; ignore
      }
    }
  }
  return total;
}

function fmtBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(0)} KB`;
  return `${n} B`;
}

// isCompleteRunDir: the output/ bundle exists and is non-empty.
// That is the success signal (a failed run's workdir is the
// resume evidence and is never GC-eligible).
async function isCompleteRunDir(runDir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(path.join(runDir, "output"));
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    process.stdout.write(`Usage: bun run gc [options]

Delete old review run dirs under $BOOP_HOME/reviews.

Eligibility (all required):
  - output/ exists and is non-empty (a complete run; a failed
    run's workdir is resume evidence and is never deleted)
  - the run dir is older than --max-age-days

Options:
  --max-age-days <n>   retention window (default: ${DEFAULT_MAX_AGE_DAYS})
  --apply              actually delete (default is a dry run)
  --prune-repos        also remove shared repo stores with no
                       remaining run dirs
  --help, -h           this help

Never touched: <pr#>/meta/ (grounding narrative + runs index).
`);
    return;
  }
  const home = boopHome(process.env);
  const reviewsDir = path.join(home, "reviews");
  const cutoff = Date.now() - args.maxAgeDays * 24 * 60 * 60 * 1000;
  const mode = args.apply ? "APPLY" : "DRY-RUN";
  console.log(`[gc] home: ${home} (max-age ${args.maxAgeDays}d, ${mode})`);

  let repos: string[] = [];
  try {
    repos = (await fs.readdir(reviewsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    console.log("[gc] no reviews dir; nothing to do");
    return;
  }

  const touchedRepoStores = new Set<string>();
  let candidates = 0;
  let reclaim = 0;
  let deleted = 0;

  for (const repo of repos) {
    const repoDir = path.join(reviewsDir, repo);
    let prs: string[] = [];
    try {
      prs = (await fs.readdir(repoDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const pr of prs) {
      const prDir = path.join(repoDir, pr);
      let shas: string[] = [];
      try {
        shas = (await fs.readdir(prDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && e.name !== "meta")
          .map((e) => e.name);
      } catch {
        continue;
      }
      for (const sha of shas) {
        const runDir = path.join(prDir, sha);
        if (!(await isCompleteRunDir(runDir))) continue;
        let mtime: number;
        try {
          mtime = (await fs.stat(runDir)).mtimeMs;
        } catch {
          continue;
        }
        if (mtime >= cutoff) continue;
        candidates++;
        const size = args.apply ? 0 : await dirSize(runDir);
        reclaim += size;
        const ageDays = ((Date.now() - mtime) / 24 / 60 / 60 / 1000).toFixed(1);
        if (args.apply) {
          await fs.rm(runDir, { recursive: true, force: true });
          deleted++;
          console.log(`[gc] deleted ${path.relative(home, runDir)} (age ${ageDays}d)`);
        } else {
          console.log(`[gc] would delete ${path.relative(home, runDir)} (age ${ageDays}d, ${fmtBytes(size)})`);
        }
        // The shared store's worktree registration points into
        // this run dir; prune it after the deletion.
        touchedRepoStores.add(`${home}/repos/${repo}`);
      }
    }
  }

  // Worktree prune for every repo store that lost a run dir.
  for (const store of touchedRepoStores) {
    if (!args.apply) continue;
    try {
      await execFile("git", ["worktree", "prune"], {
        cwd: store,
        env: gitEnvNoLfs(),
      });
    } catch {
      // Bookkeeping only.
    }
  }

  // Orphan repo stores: no run dir remains under any PR.
  if (args.pruneRepos) {
    const storesDir = path.join(home, "repos");
    let stores: string[] = [];
    try {
      stores = (await fs.readdir(storesDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      stores = [];
    }
    for (const store of stores) {
      const reviewsRepo = path.join(reviewsDir, store);
      let hasRuns = false;
      try {
        const prs = await fs.readdir(reviewsRepo, { withFileTypes: true });
        for (const pr of prs.filter((e) => e.isDirectory())) {
          const shas = await fs.readdir(path.join(reviewsRepo, pr.name));
          if (shas.length > 0) {
            hasRuns = true;
            break;
          }
        }
      } catch {
        hasRuns = false;
      }
      const storePath = path.join(storesDir, store);
      if (hasRuns) continue;
      const size = args.apply ? 0 : await dirSize(storePath);
      reclaim += size;
      if (args.apply) {
        await fs.rm(storePath, { recursive: true, force: true });
        console.log(`[gc] deleted orphan repo store ${store} `);
      } else {
        console.log(`[gc] would delete orphan repo store ${store} (${fmtBytes(size)})`);
      }
    }
  }

  console.log(
    args.apply
      ? `[gc] done: ${deleted} run dir(s) deleted`
      : `[gc] dry run: ${candidates} run dir(s) eligible, ${fmtBytes(reclaim)} reclaimable — rerun with --apply`,
  );
}

main().catch((err) => {
  console.error("[gc] fatal:", err);
  process.exit(1);
});
