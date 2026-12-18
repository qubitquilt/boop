// Writable per-language toolchain caches (BOOP-156).
//
// BOOP-9 put go / python / jdk / rust on the review pod's PATH for
// run_command, but pinned every per-language cache home inside the
// toolchain tree — /opt/toolchains/*/cache — which sits on the
// container's read-only rootfs at runtime (ReadOnlyRootFilesystem,
// containerSecurityContext in the receiver's jobbuilder). The first
// `go test` died initializing its build cache; `cargo test` died on
// the crate cache; pip and npm defaulted under $HOME/.cache, also
// read-only. BOOP-9's acceptance ran --version smoke checks, which
// write nothing, so the gap was never exercised.
//
// The Dockerfile now points the five cache homes at the tenant PVC's
// cache root (/work/.boop-cache/...), and this module is the runtime
// half of that repair:
//
//   - mkdir each cache dir the env names. A missing dir fails some
//     tools (cargo in particular); the runner creates the dirs
//     instead of hoping the tool does.
//   - prune each dir to its cap, oldest file first. A Solo PVC is
//     1 GiB shared with the working tree, the LFS cache and the
//     structural index, so unbounded caches are not ours to risk.
//
// Plain fs work, no exec — a stat walk, not a scan. Fails soft per
// directory: a cache that cannot be prepared logs and continues,
// because the review must never fail over a bonus cache.
//
// The legacy single-tenant path mounts a writable EmptyDir at /work,
// so the same env values work there — the caches are simply per-Job.
// Local workstation runs leave the cache env unset and skip the prep
// entirely: the tool's own default cache home is writable there.

import path from "node:path";
import type { LogFn } from "../types.ts";

/**
 * Default per-directory cap. Tuned so working tree + LFS cache +
 * structural index + the caches a repo actually uses fit a 1 GiB Solo
 * PVC (`storageQuotaGi`, onboarding.go). A repo rarely touches more
 * than two toolchains, so the worst realistic case is ~512 MB of
 * caches against the 1 GiB budget.
 */
export const DEFAULT_CACHE_CAP_MB = 256;

/**
 * The env vars whose values name a cache home. Read env-as-arg (the
 * loadConfig convention): production gets them from the image ENV
 * block; a var that is unset means that toolchain has no managed
 * cache and is skipped.
 */
const CACHE_ENV_VARS = [
  "GOCACHE",
  "GOPATH",
  "CARGO_HOME",
  "PIP_CACHE_HOME",
  "npm_config_cache",
] as const;

/**
 * The fs seam this module needs. Narrower than node:fs/promises so a
 * test can inject a fake; the production wiring passes the real
 * fs.promises, which satisfies the shape naturally.
 */
export type CacheFs = {
  mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
  readdir: (path: string) => Promise<string[]>;
  stat: (path: string) => Promise<{
    size: number;
    mtimeMs: number;
    isDirectory: () => boolean;
  }>;
  rm: (path: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
};

export type CachePrepDeps = {
  fs: CacheFs;
  env: Record<string, string | undefined>;
  /** Test override for the cap; otherwise BOOP_CACHE_CAP_MB / default. */
  capMb?: number;
  log?: LogFn;
  errlog?: LogFn;
};

export type CachePrepResult = {
  /** The cache dir this row describes. */
  dir: string;
  /** Files remaining after the prune. */
  files: number;
  /** Bytes remaining after the prune. */
  bytes: number;
  /** Files evicted to get under the cap. */
  evicted: number;
};

/**
 * Prepare every toolchain cache home the env names: mkdir it, then
 * prune it oldest-first to BOOP_CACHE_CAP_MB. Returns one row per
 * prepared dir (deduped — two vars may name the same dir). A
 * per-directory failure logs and is omitted from the result; the
 * caller decides whether that matters (the pipeline does not).
 */
export async function prepareToolchainCaches(
  deps: CachePrepDeps,
): Promise<CachePrepResult[]> {
  const capBytes =
    (deps.capMb ?? parseCacheCapMb(deps.env)) * 1024 * 1024;
  const dirs = [...new Set(
    CACHE_ENV_VARS
      .map((name) => deps.env[name])
      .filter((d): d is string => typeof d === "string" && d.trim() !== ""),
  )];
  const out: CachePrepResult[] = [];
  for (const dir of dirs) {
    try {
      await deps.fs.mkdir(dir, { recursive: true });
      const row = await pruneCacheDir(dir, deps.fs, capBytes);
      out.push({ dir, ...row });
      deps.log?.("cache-prep", "toolchain cache ready", {
        dir,
        files: row.files,
        mb: Math.round(row.bytes / (1024 * 1024)),
        evicted: row.evicted,
        capMb: Math.round(capBytes / (1024 * 1024)),
      });
    } catch (err) {
      deps.errlog?.("cache-prep", "cache prep failed; continuing", {
        dir,
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }
  return out;
}

/** BOOP_CACHE_CAP_MB with the repo's non-negative-int-with-default semantics. */
export function parseCacheCapMb(env: Record<string, string | undefined>): number {
  const raw = env.BOOP_CACHE_CAP_MB;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_CACHE_CAP_MB;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_CACHE_CAP_MB;
  return n;
}

type FileEntry = { path: string; size: number; mtimeMs: number };

/**
 * BOOP-551: how recent an entry has to be for the prune to leave it
 * alone.
 *
 * The toolchain caches are shared: every review of a repository
 * mounts the same volume and writes the same cache homes. A prune
 * that removed an entry another review had just written would pull
 * the ground out from under that review's build — Go's build cache
 * would recompute it, but npm, pip and cargo would re-download.
 *
 * Ten minutes is longer than a toolchain build takes and shorter
 * than the interval between reviews, so the cap still comes back
 * into range. The cap is a target, not a quota: a cache that stays
 * over it because every entry is young is the correct outcome.
 */
const PRUNE_GRACE_MS = 10 * 60 * 1000;

async function walkFiles(dir: string, fs: CacheFs, out: FileEntry[]): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try {
      st = await fs.stat(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      await walkFiles(p, fs, out);
    } else {
      out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

async function pruneCacheDir(
  dir: string,
  fs: CacheFs,
  capBytes: number,
): Promise<{ files: number; bytes: number; evicted: number }> {
  const entries: FileEntry[] = [];
  await walkFiles(dir, fs, entries);
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  const oldestFirst = [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs);
  const graceCutoff = Date.now() - PRUNE_GRACE_MS;
  let evicted = 0;
  for (const entry of oldestFirst) {
    if (total <= capBytes) break;
    if (entry.mtimeMs > graceCutoff) {
      // Another review wrote this recently; it may be reading it.
      // The entries are sorted oldest-first, so every entry after
      // this one is younger still — nothing further is eligible,
      // and the walk stops here rather than testing each one.
      break;
    }
    try {
      await fs.rm(entry.path, { force: true });
    } catch {
      // Unreadable or vanished mid-prune: leave it for the next Job.
      continue;
    }
    total -= entry.size;
    evicted++;
  }
  return { files: entries.length - evicted, bytes: total, evicted };
}
