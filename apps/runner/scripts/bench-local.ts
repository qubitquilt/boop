// `bun run bench` — the local ReviewBench loop (BOOP-384).
//
// Runs the real review pipeline over the ReviewBench corpus the way
// the benchmark's own `scripts/try-agent.sh` does — one checkout per
// pull request, one findings file per PR, the harness's acceptance
// rules checked on every file — without the container. The container
// path (the bench image, `scripts/build-bench-image.sh`) runs the
// same adapter (`src/bench-adapter.ts`) inside linux/amd64; this loop
// runs it in-process against locally cached clones, so a findings/
// directory from either path is judged the same way.
//
//   bun run bench                          # the 25-PR test set
//   bun run bench --set full               # all 219
//   bun run bench --pr 3                   # one entry of the set
//   bun run bench --out ~/runs/a --model vendor/model
//   bun run bench --concurrency 5          # up to 5 pull requests at once
//
// What it does per pull request:
//   1. Reads the corpus entry (repo, pr_number, base, head, nwo,
//      title, body) from the ReviewBench checkout.
//   2. Fetches base + head into a shared per-repo store from the
//      review-bench mirror (the source of truth the judge also
//      uses), falling back to the upstream repository when the
//      mirror lacks the head — try-agent's exact order. This git
//      phase holds the store's keyed lock: fetch and worktree add
//      lock the shared clone, so concurrent pull requests of the
//      same repository queue here and nowhere else.
//   3. Materializes the head as a worktree of that store.
//   4. Runs src/bench-adapter.ts as its own process — the contract's
//      one-container-per-pull-request model: the full pipeline, with
//      GitHub side effects landing on a no-op client and the
//      narrator's inline comments serialized to <out>/<pr key>.json.
//      The isolation is what makes --concurrency safe: a pull
//      request that trips the adapter's hard wall-clock bound exits
//      alone, never its in-flight siblings, and no module state is
//      shared between concurrent runs.
//   5. Re-validates the file against the contract (the validator the
//      adapter self-checks with) AND against the corpus entry's own
//      identity — the judge rejects a file whose pr block disagrees
//      with corpus/manifest.json.
//
// Findings land in --out (default $BOOP_HOME/bench/findings/<run
// stamp>) — a FRESH directory per run, because a reused directory
// can hold stale findings from an earlier set or configuration and
// the judge scores whatever it finds there (OFFLINE_EVAL, "Limits of
// offline results").
//
// Judging happens in a ReviewBench checkout, not here:
//   npm run judge -- --candidate <findings dir> --provider <p> ...
// See benchmark/README.md for the runbook.
//
// Required env: OPENROUTER_API_KEY. Needs git on PATH.

import fs from "node:fs/promises";
import path from "node:path";
import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { findingsKey, validateBenchFindingsFile } from "../src/bench-findings.ts";
import {
  addWorktree,
  ensureSharedRepo,
  gitEnvNoLfs,
  hasSha,
} from "./repo-cache.ts";
import { boopHome } from "./paths.ts";
import { createKeyedLock, runPool } from "./concurrency.ts";

const execFile = promisify(execFileCb);

// --- pure helpers (unit-tested) -----------------------------------------------

export const CORPUS_FILES = {
  test: "corpus/test/test.json",
  full: "corpus/manifest.json",
} as const;

/** Convert an instant to a sortable UTC `YYYYMMDD-HHMMSS` run stamp. */
export function formatUtcRunStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const datePart = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
  const timePart = [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()].map(pad).join("");
  return `${datePart}-${timePart}`;
}

export type CorpusEntry = {
  repo: string;
  pr_number: number;
  base: string;
  head: string;
  title?: string;
  body?: string;
  nwo: string;
};

export type BenchArgs = {
  set: keyof typeof CORPUS_FILES;
  prIndices: number[];
  out: string | null;
  usageOut: string | null;
  model: string | null;
  concurrency: number;
  force: boolean;
  replay: string | null;
  help: boolean;
};

export function parseBenchArgs(argv: string[]): BenchArgs {
  const args: BenchArgs = {
    set: "test",
    prIndices: [],
    out: null,
    usageOut: null,
    model: null,
    concurrency: 1,
    force: false,
    replay: null,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (a === "--force") {
      args.force = true;
    } else if (a === "--out") {
      args.out = argv[++i] || null;
    } else if (a === "--usage-out") {
      args.usageOut = argv[++i] || null;
    } else if (a === "--model") {
      args.model = argv[++i] || null;
    } else if (a === "--replay") {
      const dir = argv[++i];
      if (dir === undefined || dir.trim() === "") {
        throw new Error("--replay expects a recording root directory");
      }
      args.replay = dir;
    } else if (a === "--concurrency") {
      const raw = argv[++i];
      const v = Number(raw);
      if (raw === undefined || !Number.isInteger(v) || v < 1) {
        throw new Error(`--concurrency expects a positive integer (got '${raw ?? ""}')`);
      }
      args.concurrency = v;
    } else if (a === "--set") {
      const v = argv[++i];
      if (v !== "test" && v !== "full") {
        throw new Error(`unknown --set '${v}'; expected 'test' or 'full'`);
      }
      args.set = v;
    } else if (a === "--pr") {
      const raw = argv[++i];
      const v = Number(raw);
      if (raw === undefined || !Number.isInteger(v) || v < 0) {
        throw new Error(`--pr expects a corpus index (got '${raw ?? ""}')`);
      }
      args.prIndices.push(v);
    } else if (a && a.startsWith("-")) {
      throw new Error(`unknown flag: ${a}`);
    }
  }
  // A repeated index under concurrency means two workers on the same
  // worktree and findings file; sequential it was merely redundant.
  // One entry per index, in first-occurrence order.
  args.prIndices = [...new Set(args.prIndices)];
  return args;
}

/**
 * dedupeEntries drops corpus entries whose findings key was already
 * seen — a manifest that lists the same pull request twice would put
 * two workers on the same worktree and findings file.
 */
export function dedupeEntries(entries: CorpusEntry[]): CorpusEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = findingsKey(entry.nwo, entry.pr_number, entry.head);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function selectEntries(entries: CorpusEntry[], prIndices: number[]): CorpusEntry[] {
  if (prIndices.length === 0) return entries;
  const missing = prIndices.filter((i) => !entries[i]);
  if (missing.length > 0) {
    throw new Error(
      `--pr ${missing.join(", ")} out of range: the set holds ${entries.length} pull request(s) (0-based)`,
    );
  }
  return prIndices.map((i) => entries[i] as CorpusEntry);
}

/** The review-bench mirror's repo URL for one corpus entry. */
export function mirrorRemote(org: string, nwo: string): string {
  return `https://github.com/${org}/${nwo.replace(/\//g, "_")}.git`;
}

export function upstreamRemote(nwo: string): string {
  return `https://github.com/${nwo}.git`;
}

export type BenchLoopPaths = {
  corpusDir: string;
  reposDir: string;
  workDir: string;
  skillsMount: string;
  outDir: string;
  /**
   * Where the run's cost accounting is written: one file per pull
   * request, named after the findings file it belongs to. It is a
   * SIBLING of the findings directory, never a subdirectory of it: the
   * judge reads every `.json` under the candidate directory as a
   * candidate file, so an accounting file inside it would be scored as
   * a malformed candidate.
   */
  usageDir: string;
};

/** The loop's directory layout under $BOOP_HOME (or an explicit --out). */
export function benchLoopPaths(
  env: NodeJS.ProcessEnv,
  out: string | null,
  runStamp: string,
  home: string = boopHome(env),
): BenchLoopPaths {
  const bench = path.join(home, "bench");
  const outDir = out
    ? out.startsWith("~/")
      ? path.join(home, out.slice(2))
      : out
    : path.join(bench, "findings", runStamp);
  return {
    corpusDir: path.join(bench, "corpus"),
    reposDir: path.join(bench, "repos"),
    workDir: path.join(bench, "work"),
    skillsMount: path.join(bench, "skills-mnt"),
    outDir,
    usageDir: `${outDir}-usage`,
  };
}

/**
 * buildBenchEnvForEntry synthesizes the adapter's RB_* env for one
 * corpus entry — the same env the container path receives from the
 * harness, with RB_REPO pointed at the local worktree and
 * BOOP_CONFIG_SRC at the run's staged skill mount.
 */
export function buildBenchEnvForEntry(args: {
  entry: CorpusEntry;
  worktreeDir: string;
  prJsonPath: string;
  outPath: string;
  skillsMount: string;
  model: string | null;
  baseEnv: NodeJS.ProcessEnv;
  usageDir?: string | null;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...args.baseEnv };
  env.RB_NWO = args.entry.nwo;
  env.RB_PR_NUMBER = String(args.entry.pr_number);
  env.RB_BASE = args.entry.base;
  env.RB_HEAD = args.entry.head;
  env.RB_AGENT = "boop";
  env.RB_OUT = args.outPath;
  env.RB_REPO = args.worktreeDir;
  env.RB_PR_JSON = args.prJsonPath;
  env.BOOP_CONFIG_SRC = args.skillsMount;
  // The run's cost accounting: the model calls and the tokens, one
  // file per pull request beside the findings directory.
  if (args.usageDir) env.BOOP_BENCH_USAGE_DIR = args.usageDir;
  // The adapter's default key path is one fixed file in the OS temp
  // dir; concurrent runs staging the same file would race a 0400
  // rewrite against a reader. One file per pull request removes the
  // sharing — it sits beside pr.json in the run's own work dir.
  env.BOOP_BENCH_KEY_PATH = path.join(path.dirname(args.prJsonPath), "openrouter-key");
  if (args.model) env.RB_CONFIG_MODEL = args.model;
  return env;
}

// --- git orchestration ---------------------------------------------------------

const MIRROR_ORG = process.env.MIRROR_ORG || "review-bench";
const CORPUS_CLONE_URL = "https://github.com/review-bench/ReviewBench.git";
// The skill catalog, staged once per run and read by every review.
const SKILL_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../k8s/base/runner-config/skills",
);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, maxBuffer: 1 << 22, env: gitEnvNoLfs() });
  return stdout;
}

/**
 * ensureCorpus returns the ReviewBench checkout, cloning it on first
 * use. The corpus commit is logged per run — the judge scores
 * against a golden set that moves with this checkout.
 */
async function ensureCorpus(corpusDir: string): Promise<string> {
  try {
    await fs.access(path.join(corpusDir, "corpus", "manifest.json"));
  } catch {
    console.log(`[bench] cloning the ReviewBench corpus into ${corpusDir}`);
    await fs.mkdir(path.dirname(corpusDir), { recursive: true });
    await git(process.cwd(), ["clone", "--depth=1", CORPUS_CLONE_URL, corpusDir]);
  }
  return (await git(corpusDir, ["rev-parse", "HEAD"])).trim();
}

/**
 * ensureCommits fetches base + head into the store, mirror first,
 * upstream second — try-agent's order and fallback (the mirror is
 * the source of truth; upstream repos can be deleted or
 * force-pushed). Unlike the review cache's fetches these carry no
 * depth: the merge base between base and head must be reachable for
 * the pipeline's diff to be the PR's diff.
 */
async function ensureCommits(storeDir: string, entry: CorpusEntry): Promise<void> {
  const mirror = mirrorRemote(MIRROR_ORG, entry.nwo);
  const upstream = upstreamRemote(entry.nwo);
  if (!(await hasSha(storeDir, entry.base))) {
    await git(storeDir, ["fetch", "--filter=blob:none", mirror, entry.base]);
  }
  if (!(await hasSha(storeDir, entry.head))) {
    await git(storeDir, ["fetch", "--filter=blob:none", mirror, entry.head]).catch(() => {});
  }
  if (await hasSha(storeDir, entry.head)) return;
  // Fork PR or a mirror gap: the head may exist only upstream,
  // reachable through the PR ref. Same two attempts try-agent makes.
  console.log(`[bench] mirror lacks ${entry.head.slice(0, 12)}; trying upstream`);
  await git(storeDir, ["fetch", "--filter=blob:none", upstream, entry.base, `pull/${entry.pr_number}/head`]).catch(() => {});
  if (!(await hasSha(storeDir, entry.head))) {
    await git(storeDir, ["fetch", "--filter=blob:none", upstream, entry.base, entry.head]).catch(() => {});
  }
  if (!(await hasSha(storeDir, entry.head)) || !(await hasSha(storeDir, entry.base))) {
    throw new Error(
      `could not fetch base ${entry.base.slice(0, 12)} / head ${entry.head.slice(0, 12)} for ${entry.nwo}#${entry.pr_number}`,
    );
  }
}

// --- the adapter subprocess ------------------------------------------------------

// The adapter's entry point, spawned once per pull request.
const ADAPTER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/bench-adapter.ts",
);

// #1004: the replay entry point. It takes the same RB_* contract env and
// reads RB_REPLAY_DIR for the pull request's recording.
const REPLAY_ADAPTER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/replay-adapter.ts",
);

// The adapter's default wall-clock budget lives in src/bench-adapter.ts.
// This script does not import that module (it pulls the whole pipeline
// into the parent process), so the value is repeated here; keep it in
// step with BENCH_DEFAULT_WALL_CLOCK_MS. The extra minute lets the
// child's own deadline fire, log, and exit before the parent's kill.
const DEFAULT_ADAPTER_WALL_CLOCK_MS = 25 * 60 * 1000;
const ADAPTER_KILL_MARGIN_MS = 60 * 1000;
// Node fires a setTimeout above this delay at ~1 ms instead of waiting.
// Long deadlines are re-armed in capped slices so a valid multi-day
// budget never collapses into an immediate kill.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * adapterKillDeadlineMs is the parent-side backstop for one adapter
 * child: the child's wall-clock budget plus a margin. The child's own
 * timer cannot fire if its event loop is wedged, so the parent kills
 * it shortly after the bound it was given.
 */
export function adapterKillDeadlineMs(env: NodeJS.ProcessEnv): number {
  const raw = env.BOOP_BENCH_WALL_CLOCK_MS;
  const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  const budget =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ADAPTER_WALL_CLOCK_MS;
  return budget + ADAPTER_KILL_MARGIN_MS;
}

/**
 * armAdapterDeadline schedules onDeadline after killAfterMs, re-arming
 * in slices no longer than maxDelayMs so Node's timer cap cannot turn
 * a long budget into an immediate fire. Returns a cancel function.
 */
export function armAdapterDeadline(
  killAfterMs: number,
  onDeadline: () => void,
  maxDelayMs: number = MAX_TIMER_DELAY_MS,
): () => void {
  if (
    !Number.isFinite(maxDelayMs) ||
    maxDelayMs <= 0 ||
    maxDelayMs > MAX_TIMER_DELAY_MS
  ) {
    throw new RangeError(
      `maxDelayMs must be positive and no greater than ${MAX_TIMER_DELAY_MS}`,
    );
  }

  const deadlineAt = Date.now() + killAfterMs;
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;
  const arm = (): void => {
    if (cancelled) return;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      onDeadline();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, maxDelayMs));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

// Adapter children still running. A programmatic parent exit
// (process.exit) or a termination signal reaps them, so a stuck review
// cannot keep burning model budget after its parent is gone.
const inFlightAdapters = new Set<ChildProcess>();
let reaperInstalled = false;

function reapAdapters(): void {
  for (const child of inFlightAdapters) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  inFlightAdapters.clear();
}

function installReaper(): void {
  if (reaperInstalled) return;
  reaperInstalled = true;
  process.once("exit", reapAdapters);
  const exitOn = (code: number) => (): void => {
    reapAdapters();
    process.exit(code);
  };
  process.once("SIGINT", exitOn(130));
  process.once("SIGTERM", exitOn(143));
}

/**
 * spawnAdapter runs src/bench-adapter.ts as its own process — the
 * contract's one-container-per-pull-request model, minus the
 * container. The child's logs stream through (the adapter stamps its
 * own lines with `[bench]`, and pipeline lines carry the pull request
 * field, so interleaved output stays attributable), and a non-zero
 * exit — including the adapter's hard wall-clock bound, which exits
 * cleanly — fails exactly this pull request and never its in-flight
 * siblings. The parent kills a child that outlives that bound by a
 * margin, because a wedged event loop cannot run the child's timer.
 * In-process concurrency would give a wall-clock trip no smaller blast
 * radius than `process.exit` and shared module state besides.
 */
export async function spawnAdapter(
  env: NodeJS.ProcessEnv,
  scriptPath: string = ADAPTER_SCRIPT,
  killAfterMs: number = adapterKillDeadlineMs(env),
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    inFlightAdapters.add(child);
    installReaper();

    let settled = false;
    let cancelDeadline = (): void => {};
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      cancelDeadline();
      inFlightAdapters.delete(child);
      settle();
    };

    cancelDeadline = armAdapterDeadline(killAfterMs, () => {
      console.error(`[bench] adapter exceeded its ${killAfterMs}ms deadline; killing it`);
      // SIGKILL, not SIGTERM: a wedged event loop may never handle a
      // term signal, and the parent has already waited past the budget.
      child.kill("SIGKILL");
      finish(() =>
        reject(new Error(`bench-adapter exceeded its ${killAfterMs}ms deadline; killed`)),
      );
    });

    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(resolve);
        return;
      }
      finish(() => reject(new Error(`bench-adapter exited ${code ?? `on ${signal}`}`)));
    });
  });
}

// --- the pool over corpus entries ------------------------------------------------

export type BenchRunPaths = Pick<
  BenchLoopPaths,
  "reposDir" | "workDir" | "outDir" | "skillsMount" | "usageDir"
>;

/** The store-mutating git steps, injectable so the composition is testable. */
export type BenchGitDeps = {
  ensureSharedRepo: (remote: string, storeDir: string) => Promise<unknown>;
  ensureCommits: (storeDir: string, entry: CorpusEntry) => Promise<void>;
  addWorktree: (storeDir: string, head: string, worktreeDir: string) => Promise<unknown>;
  headOf: (worktreeDir: string) => Promise<string>;
};

const REAL_GIT_DEPS: BenchGitDeps = {
  ensureSharedRepo,
  ensureCommits,
  addWorktree,
  headOf: async (worktreeDir) => (await git(worktreeDir, ["rev-parse", "HEAD"])).trim(),
};

export type BenchRunOptions = {
  entries: readonly CorpusEntry[];
  paths: BenchRunPaths;
  concurrency: number;
  force: boolean;
  model: string | null;
  baseEnv: NodeJS.ProcessEnv;
  /** #1004: replay root; each pull request loads `<root>/<findings key>`. */
  replayDir?: string | null;
  git?: BenchGitDeps;
  adapterScriptPath?: string;
  /** #1004: test seam for the replay adapter entry point. */
  replayAdapterScriptPath?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
};

export type BenchRunSummary = {
  passed: number;
  failed: number;
  skipped: number;
};

/**
 * runBenchEntries drains the corpus through the bounded pool and
 * holds each store's keyed lock around that store's git phase. It is
 * the composition the loop's concurrency claim rests on, so it is
 * separate from main and takes its git steps and adapter script as
 * parameters — a test can drive the real pool and lock without a
 * network, a model key, or a second checkout layout.
 */
export async function runBenchEntries(options: BenchRunOptions): Promise<BenchRunSummary> {
  const { entries, paths } = options;
  const gitDeps = options.git ?? REAL_GIT_DEPS;
  const log = options.log ?? ((line: string): void => console.log(line));
  const errorLog = options.errorLog ?? ((line: string): void => console.error(line));

  // The lock is keyed on the resolved store path, the resource every
  // git step below touches. Entries of the same repo queue there;
  // different stores never wait. A slug collision would still serialize
  // under one key, but it would put two repos in one object store, so
  // reject it before any worker runs.
  const storeOwner = new Map<string, string>();
  for (const entry of entries) {
    const storeDir = path.join(paths.reposDir, entry.nwo.replace(/\//g, "_"));
    const owner = storeOwner.get(storeDir);
    if (owner !== undefined && owner !== entry.nwo) {
      throw new Error(`repo cache collision: ${owner} and ${entry.nwo} both map to ${storeDir}`);
    }
    storeOwner.set(storeDir, entry.nwo);
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const lockStore = createKeyedLock();

  await runPool(entries, options.concurrency, async (entry, index) => {
    const key = findingsKey(entry.nwo, entry.pr_number, entry.head);
    const outPath = path.join(paths.outDir, `${key}.json`);
    const label = `[${index}] ${entry.nwo}#${entry.pr_number}`;
    log(`== ${label} (${key})`);
    try {
      const exists = await fs
        .access(outPath)
        .then(() => true, () => false);
      if (!options.force && exists) {
        log(`   ${label}: skip — findings file already exists (--force re-runs)`);
        skipped += 1;
        return;
      }
      const storeDir = path.join(paths.reposDir, entry.nwo.replace(/\//g, "_"));
      const worktreeDir = path.join(paths.workDir, key, "repo");
      await lockStore(storeDir, async () => {
        await gitDeps.ensureSharedRepo(mirrorRemote(MIRROR_ORG, entry.nwo), storeDir);
        await gitDeps.ensureCommits(storeDir, entry);
        await gitDeps.addWorktree(storeDir, entry.head, worktreeDir);
        const headOut = await gitDeps.headOf(worktreeDir);
        if (headOut !== entry.head) {
          throw new Error(`worktree HEAD ${headOut.slice(0, 12)} is not the entry head ${entry.head.slice(0, 12)}`);
        }
      });
      // The PR metadata, the same shape the container path mounts.
      const prJsonPath = path.join(paths.workDir, key, "pr.json");
      await fs.writeFile(
        prJsonPath,
        JSON.stringify({
          repo: entry.repo,
          pr_number: entry.pr_number,
          base: entry.base,
          head: entry.head,
          nwo: entry.nwo,
          title: entry.title ?? "",
          body: entry.body ?? "",
        }),
      );

      const adapterEnv = buildBenchEnvForEntry({
        entry,
        worktreeDir,
        prJsonPath,
        outPath,
        skillsMount: paths.skillsMount,
        model: options.model,
        baseEnv: options.baseEnv,
        usageDir: paths.usageDir,
      });
      let adapterScript = options.adapterScriptPath;
      if (options.replayDir) {
        // #1004: the recording is per pull request, named by the same
        // findings key the findings file uses. A missing recording is
        // this pull request's failure — never a live run.
        const recording = path.join(options.replayDir, key);
        try {
          await fs.access(recording);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(
              `replay recording missing: ${recording} (no live fallback)`,
            );
          }
          throw err;
        }
        adapterEnv.RB_REPLAY_DIR = recording;
        adapterScript = options.replayAdapterScriptPath ?? REPLAY_ADAPTER_SCRIPT;
      }
      await spawnAdapter(adapterEnv, adapterScript);

      // Acceptance: the file the adapter just wrote must satisfy the
      // contract AND name the corpus entry's own PR and commits —
      // the judge rejects a file whose identity disagrees with
      // corpus/manifest.json.
      const written = JSON.parse(await fs.readFile(outPath, "utf8")) as {
        pr?: { head?: string; pr_number?: number; base?: string };
        findings?: unknown[];
      };
      const violations = validateBenchFindingsFile(written);
      const identityOk =
        written?.pr?.head === entry.head &&
        Number(written?.pr?.pr_number) === entry.pr_number &&
        written?.pr?.base === entry.base;
      if (violations.length > 0 || !identityOk) {
        throw new Error(
          `findings file failed the contract check${violations.length > 0 ? `: ${violations.join("; ")}` : ": identity does not match the corpus entry"}`,
        );
      }
      passed += 1;
      log(`   ${label}: ok — ${written.findings?.length ?? 0} finding(s)`);
    } catch (err) {
      failed += 1;
      errorLog(`   ${label}: FAIL — ${err instanceof Error ? err.message : err}`);
    }
  });

  return { passed, failed, skipped };
}

// --- main ------------------------------------------------------------------------

const HELP = `Usage: bun run bench [options]

Options:
  --set <test|full>  which corpus set to run (default: test — the 25-PR set;
                     full is the 219-PR manifest)
  --pr <index>       run one 0-based entry of the set (repeatable)
  --out <dir>        findings directory (default:
                     $BOOP_HOME/bench/findings/<run stamp> — fresh per run)
  --usage-out <dir>  the run's cost accounting: one file per pull
                     request (model calls, tokens, cost). Default:
                     <out>-usage, a sibling of the findings directory —
                     never inside it, because the judge reads every
                     .json under the candidate directory as a candidate
                     file
  --model <id>       OpenRouter model for this run (becomes RB_CONFIG_MODEL)
  --concurrency <n>  run up to <n> pull requests at once (default: 1). Each
                     runs in its own process; git against a repository's
                     shared clone is serialized behind a per-repo lock
  --replay <dir>     replay recorded calls instead of the provider. <dir>
                     holds one recording per findings key; no
                     OPENROUTER_API_KEY is read and any lookup miss fails
                     the pull request (#1004)
  --force            re-run PRs whose findings file already exists
  --help, -h         show this help

Emission profile (BOOP-465):
  BOOP_BENCH_EMISSION  "full" (the default) emits every kept finding: the
                       narrator drops its 3-8 cap and the serializer merges
                       the post-kill-filter pool with the narrator's inlines.
                       Set "github" explicitly to reproduce the pre-BOOP-465
                       inline-only shape for a comparison run.

Prerequisites:
  OPENROUTER_API_KEY in the environment; git on PATH; the review-bench
  mirror reachable (it is public).

Afterwards:
  Judge the findings in a ReviewBench checkout — see benchmark/README.md.
`;

async function main() {
  let args: BenchArgs;
  try {
    args = parseBenchArgs(process.argv);
  } catch (err) {
    console.error(`[bench] ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (!args.replay && !process.env.OPENROUTER_API_KEY) {
    console.error("[bench] OPENROUTER_API_KEY is not set.");
    process.exit(2);
  }
  if (args.replay) {
    console.log(`[bench] replay: ${path.resolve(args.replay)} (no provider traffic; misses fail closed)`);
  }

  const now = new Date();
  const runStamp = formatUtcRunStamp(now);
  const paths = benchLoopPaths(process.env, args.out, runStamp);
  if (args.usageOut) paths.usageDir = args.usageOut;
  const corpusHead = await ensureCorpus(paths.corpusDir);
  const corpusFile = path.join(paths.corpusDir, CORPUS_FILES[args.set]);
  const entries = dedupeEntries(
    selectEntries(
      JSON.parse(await fs.readFile(corpusFile, "utf8")) as CorpusEntry[],
      args.prIndices,
    ),
  );

  console.log(`[bench] corpus:   ${corpusFile} @ ${corpusHead.slice(0, 12)}`);
  console.log(`[bench] set:      ${args.set} (${entries.length} pull request(s))`);
  console.log(`[bench] model:    ${args.model || process.env.OPENROUTER_MODEL || "(runner default)"}`);
  // BOOP-465: record the run's emission profile. Unset means the
  // adapter's default ("full" — every kept finding); a comparison run
  // sets BOOP_BENCH_EMISSION=github explicitly.
  console.log(`[bench] emission: ${process.env.BOOP_BENCH_EMISSION || "full (adapter default)"}`);
  console.log(`[bench] workers:  ${args.concurrency}`);
  console.log(`[bench] findings: ${paths.outDir}`);
  console.log(`[bench] usage:    ${paths.usageDir}`);
  console.log("");

  // One staged skill mount for the whole run; the adapter points
  // BOOP_CONFIG_SRC at it. A re-run refreshes it in place.
  const skillDst = path.join(paths.skillsMount, "skills");
  await fs.mkdir(skillDst, { recursive: true });
  await fs.cp(SKILL_SOURCE, skillDst, { recursive: true });

  await fs.mkdir(paths.reposDir, { recursive: true });
  await fs.mkdir(paths.workDir, { recursive: true });
  await fs.mkdir(paths.outDir, { recursive: true });
  await fs.mkdir(paths.usageDir, { recursive: true });

  const startedAll = Date.now();
  const summary = await runBenchEntries({
    entries,
    paths,
    concurrency: args.concurrency,
    force: args.force,
    model: args.model,
    baseEnv: process.env,
    replayDir: args.replay ? path.resolve(args.replay) : null,
  });

  console.log("");
  console.log(
    `[bench] passed ${summary.passed}, failed ${summary.failed}${summary.skipped > 0 ? `, skipped ${summary.skipped}` : ""}; findings in ${paths.outDir}` +
      ` (${((Date.now() - startedAll) / 1000).toFixed(0)}s${args.concurrency > 1 ? `, ${args.concurrency} workers` : ""})`,
  );
  if (summary.failed > 0) {
    // try-agent's contract: the loop exits non-zero when any pull
    // request failed, because the judge scores only what landed.
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
