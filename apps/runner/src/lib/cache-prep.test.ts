// BOOP-156: lib/cache-prep.ts tests. The contract: an over-cap
// cache dir evicts oldest-first and lands under the cap; a fresh
// cache is created, not skipped; unset cache env means nothing to
// prepare; a per-dir failure logs and does not throw.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CACHE_CAP_MB,
  parseCacheCapMb,
  prepareToolchainCaches,
  type CacheFs,
} from "./cache-prep.ts";

// Fake fs: an in-memory tree of files. `stat` is Directory-aware,
// `rm` deletes, `mkdir` records creation. Walk order is the Map's
// insertion order; the eviction assertions sort by mtime
// explicitly, so ordering here is only realistic, not load-bearing.
function fakeFs(files: Map<string, { size: number; mtimeMs: number }>) {
  const createdDirs: string[] = [];
  const fs: CacheFs = {
    async mkdir(p, opts) {
      if (opts?.recursive) createdDirs.push(p);
    },
    async readdir(dir) {
      const names = new Set<string>();
      for (const path of files.keys()) {
        const rel = path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null;
        if (rel != null) names.add(rel.split("/")[0]!);
      }
      return [...names];
    },
    async stat(p) {
      const f = files.get(p);
      if (!f) {
        const isDir = [...files.keys()].some((k) => k.startsWith(`${p}/`));
        if (isDir) {
          return { size: 0, mtimeMs: 0, isDirectory: () => true };
        }
        throw new Error(`ENOENT: ${p}`);
      }
      return { size: f.size, mtimeMs: f.mtimeMs, isDirectory: () => false };
    },
    async rm(p) {
      files.delete(p);
    },
  };
  return { fs, createdDirs };
}

const MB = 1024 * 1024;

describe("parseCacheCapMb", () => {
  it("unset / garbage → the default", () => {
    assert.equal(parseCacheCapMb({}), DEFAULT_CACHE_CAP_MB);
    assert.equal(parseCacheCapMb({ BOOP_CACHE_CAP_MB: "" }), DEFAULT_CACHE_CAP_MB);
    assert.equal(parseCacheCapMb({ BOOP_CACHE_CAP_MB: "big" }), DEFAULT_CACHE_CAP_MB);
    assert.equal(parseCacheCapMb({ BOOP_CACHE_CAP_MB: "-4" }), DEFAULT_CACHE_CAP_MB);
  });

  it("a valid integer wins", () => {
    assert.equal(parseCacheCapMb({ BOOP_CACHE_CAP_MB: "64" }), 64);
    assert.equal(parseCacheCapMb({ BOOP_CACHE_CAP_MB: "0" }), 0);
  });
});

describe("prepareToolchainCaches", () => {
  it("an over-cap dir evicts oldest-first and lands under the cap", async () => {
    const files = new Map<string, { size: number; mtimeMs: number }>([
      ["/cache/old.obj", { size: 6 * MB, mtimeMs: 100 }],
      ["/cache/mid.obj", { size: 6 * MB, mtimeMs: 200 }],
      ["/cache/new.obj", { size: 6 * MB, mtimeMs: 300 }],
    ]);
    const { fs } = fakeFs(files);
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/cache" },
      capMb: 10,
    });
    assert.equal(rows.length, 1);
    // 18 MB total against a 10 MB cap: the two oldest evict, the
    // newest survives.
    assert.equal(rows[0]!.evicted, 2);
    assert.equal(rows[0]!.bytes, 6 * MB);
    assert.ok(files.has("/cache/new.obj"));
    assert.ok(!files.has("/cache/old.obj"));
    assert.ok(!files.has("/cache/mid.obj"));
  });

  // BOOP-551: the cache is shared, so a concurrent review may be
  // reading an entry another review just wrote. The prune leaves
  // recent entries alone.
  it("the prune leaves an entry another review just wrote", async () => {
    const now = Date.now();
    const files = new Map<string, { size: number; mtimeMs: number }>([
      ["/cache/old.obj", { size: 6 * MB, mtimeMs: now - 60 * 60 * 1000 }],
      ["/cache/fresh.obj", { size: 6 * MB, mtimeMs: now - 60 * 1000 }],
      ["/cache/newer.obj", { size: 6 * MB, mtimeMs: now - 30 * 1000 }],
    ]);
    const { fs } = fakeFs(files);
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/cache" },
      capMb: 10,
    });
    // The old entry goes; the two written in the last ten minutes
    // stay, because a concurrent review may be reading them.
    assert.equal(rows[0]!.evicted, 1);
    assert.ok(files.has("/cache/fresh.obj"));
    assert.ok(files.has("/cache/newer.obj"));
    assert.ok(!files.has("/cache/old.obj"));
  });

  it("an under-cap dir is untouched (no evictions)", async () => {    const files = new Map<string, { size: number; mtimeMs: number }>([
      ["/cache/a", { size: 1 * MB, mtimeMs: 100 }],
    ]);
    const { fs } = fakeFs(files);
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/cache" },
      capMb: 256,
    });
    assert.equal(rows[0]!.evicted, 0);
    assert.equal(rows[0]!.bytes, 1 * MB);
    assert.ok(files.has("/cache/a"));
  });

  it("a fresh cache dir is created, not skipped", async () => {
    const { fs, createdDirs } = fakeFs(new Map());
    const rows = await prepareToolchainCaches({
      fs,
      env: { CARGO_HOME: "/work/.boop-cache/cargo" },
      capMb: 256,
    });
    assert.deepEqual(createdDirs, ["/work/.boop-cache/cargo"]);
    assert.deepEqual(rows, [{ dir: "/work/.boop-cache/cargo", files: 0, bytes: 0, evicted: 0 }]);
  });

  it("unset cache env prepares nothing", async () => {
    const { fs } = fakeFs(new Map());
    const rows = await prepareToolchainCaches({ fs, env: {} });
    assert.deepEqual(rows, []);
  });

  it("nested cache trees are walked (go/build + go/path shape)", async () => {
    const files = new Map<string, { size: number; mtimeMs: number }>([
      ["/c/go/build/old.o", { size: 9 * MB, mtimeMs: 100 }],
      ["/c/go/build/new.o", { size: 9 * MB, mtimeMs: 300 }],
      ["/c/go/path/pkg.mod", { size: 2 * MB, mtimeMs: 200 }],
    ]);
    const { fs } = fakeFs(files);
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/c/go/build", GOPATH: "/c/go/path" },
      capMb: 10,
    });
    assert.equal(rows.length, 2);
    const build = rows.find((r) => r.dir === "/c/go/build");
    assert.equal(build!.evicted, 1);
    assert.ok(files.has("/c/go/build/new.o"));
    assert.ok(files.has("/c/go/path/pkg.mod"));
  });

  it("two vars naming the same dir prepare it once", async () => {
    const { fs } = fakeFs(new Map());
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/c", GOPATH: "/c" },
    });
    assert.equal(rows.length, 1);
  });

  it("a per-dir failure logs and does not throw", async () => {
    const errors: unknown[] = [];
    const fs: CacheFs = {
      async mkdir() {
        throw new Error("EACCES");
      },
      async readdir() {
        return [];
      },
      async stat() {
        throw new Error("ENOENT");
      },
      async rm() {},
    };
    const rows = await prepareToolchainCaches({
      fs,
      env: { GOCACHE: "/cache" },
      errlog: (_stage, _msg, extra) => errors.push(extra),
    });
    assert.deepEqual(rows, []);
    assert.equal(errors.length, 1);
  });
});