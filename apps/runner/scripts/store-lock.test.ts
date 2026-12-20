// Tests for the shared store's cross-process lock.
//
// The lock is a file beside the store, so two `boop-local review`
// invocations - two processes - queue on it instead of racing git's
// locks inside the store. These tests pin the three properties the
// local path depends on: one holder at a time, an abandoned lock
// taken over, and the lock released when the work throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { lockPathFor, withStoreLock } from "./store-lock.ts";

async function tmp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-lock-${prefix}-`));
}

// The lock serialises: the two holders never overlap.
//
// Which of them goes first is NOT the lock's promise - it is a race
// between two calls - so the test counts the holders inside the
// critical section rather than recording an order.
test("withStoreLock: one holder at a time", async () => {
  const dir = await tmp("exclusive");
  const store = path.join(dir, "acme-demo");
  let inside = 0;
  let overlapped = false;

  const hold = async () => {
    inside += 1;
    if (inside > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
    inside -= 1;
  };

  await Promise.all([withStoreLock(store, hold), withStoreLock(store, hold)]);
  assert.equal(overlapped, false, "the two holders overlapped");

  await fs.rm(dir, { recursive: true, force: true });
});

// The lock file is gone when the work is done, so the next review
// does not wait for a lock nobody holds.
test("withStoreLock: the lock is released when the work ends", async () => {
  const dir = await tmp("release");
  const store = path.join(dir, "acme-demo");
  await withStoreLock(store, async () => {});
  await assert.rejects(() => fs.stat(lockPathFor(store)));
  await fs.rm(dir, { recursive: true, force: true });
});

// A work that throws still releases the lock: the next review must
// not queue behind a failure.
test("withStoreLock: a throwing work still releases the lock", async () => {
  const dir = await tmp("throw");
  const store = path.join(dir, "acme-demo");
  await assert.rejects(
    () =>
      withStoreLock(store, async () => {
        throw new Error("the work failed");
      }),
    /the work failed/,
  );
  await assert.rejects(() => fs.stat(lockPathFor(store)));
  await fs.rm(dir, { recursive: true, force: true });
});

// Two concurrent callers in ONE process are two callers.
//
// The re-entrancy check keys on the call chain, not the process: a
// second call that starts while the first holds the lock must queue
// for the file lock like any other waiter, not walk past it.
test("withStoreLock: a concurrent caller in this process queues for the lock", async () => {
  const dir = await tmp("concurrent");
  const store = path.join(dir, "acme-demo");
  const order: string[] = [];
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const first = withStoreLock(store, async () => {
    order.push("first in");
    entered();
    await gate;
    order.push("first out");
  });
  // The second call starts while the first HOLDS the lock.
  await inside;
  const second = withStoreLock(store, async () => {
    order.push("second in");
    order.push("second out");
  });

  release();
  await Promise.all([first, second]);
  assert.deepEqual(
    order,
    ["first in", "first out", "second in", "second out"],
    "the second caller walked past the lock the first one held",
  );

  await fs.rm(dir, { recursive: true, force: true });
});

// A child process holds the lock against this one.
//
// This is the story the docs tell: two `boop-local review`
// processes, one store. The pid liveness and the takeover are the
// mechanisms, and only a real second process drives them - a
// synthetic pid in a file says nothing about what a live holder does.
test("withStoreLock: a child process holds the lock against this one", async () => {
  const dir = await tmp("child");
  const store = path.join(dir, "acme-demo");
  const heldFile = path.join(dir, "held");
  const releaseFile = path.join(dir, "release");
  const lockModule = new URL("./store-lock.ts", import.meta.url).href;
  const childScript = path.join(dir, "child.mjs");
  await fs.writeFile(
    childScript,
    `import fs from "node:fs";
import { withStoreLock } from ${JSON.stringify(lockModule)};
await withStoreLock(process.argv[2], async () => {
  fs.writeFileSync(process.argv[3], "held");
  for (;;) {
    if (fs.existsSync(process.argv[4])) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});
`,
  );
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", childScript, store, heldFile, releaseFile],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  // The child's stderr is kept: a child that crashes must leave a
  // clue, not just an assertion message.
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on("error", (err) => {
    stderr += err.message;
  });
  try {
    // Wait for the child to take the lock.
    for (let i = 0; i < 200 && !existsSync(heldFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(
      existsSync(heldFile),
      `the child never took the lock; its stderr: ${stderr}`,
    );

    // This process must NOT get the lock while the child holds it.
    // The rejection's REASON is the assertion: it says the lock was
    // held by another review, which is what happened.
    await assert.rejects(
      () =>
        withStoreLock(
          store,
          async () => {
            throw new Error("the lock was taken from a live holder in another process");
          },
          { timeoutMs: 400, pollMs: 20 },
        ),
      /held by another review/,
      `expected live-holder rejection; child stderr: ${stderr}`,
    );

    // Once the child lets go, the lock is free again.
    await fs.writeFile(releaseFile, "go");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    await withStoreLock(store, async () => {}, { timeoutMs: 5_000, pollMs: 20 });
  } finally {
    child.kill("SIGKILL");
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// A review killed mid-fetch leaves its lock behind. The next review
// must take it over rather than wait for ever.
test("withStoreLock: an abandoned lock is taken over", async () => {
  const dir = await tmp("abandoned");
  const store = path.join(dir, "acme-demo");
  const lockPath = lockPathFor(store);
  await fs.mkdir(dir, { recursive: true });
  // A pid no process can have: the holder is gone.
  await fs.writeFile(lockPath, "4194303\n");

  let ran = false;
  await withStoreLock(
    store,
    async () => {
      ran = true;
    },
    { timeoutMs: 2000, pollMs: 10 },
  );
  assert.equal(ran, true, "the abandoned lock was not taken over");

  await fs.rm(dir, { recursive: true, force: true });
});

// A live holder is waited for, not taken over: its work is still
// running, and stealing its lock would put two reviews in the store
// at once.
test("withStoreLock: a live holder is waited for", async () => {
  const dir = await tmp("live");
  const store = path.join(dir, "acme-demo");
  const lockPath = lockPathFor(store);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(lockPath, `${process.pid}\n`);

  await assert.rejects(
    () =>
      withStoreLock(
        store,
        async () => {
          throw new Error("the lock was taken from a live holder");
        },
        { timeoutMs: 150, pollMs: 10 },
      ),
    /held by another review/,
  );

  await fs.rm(dir, { recursive: true, force: true });
});

// When fn throws AND release fails, fn's own error must stay visible.
test("withStoreLock: a release failure does not hide the work's own error", async () => {
  const dir = await tmp("release-fail-fn-throw");
  const store = path.join(dir, "acme-demo");
  try {
    await assert.rejects(
      () =>
        withStoreLock(store, async () => {
          await fs.chmod(dir, 0o500);
          throw new Error("the work failed");
        }),
      /the work failed/,
    );
    // Confirm release actually failed by asserting the lock file survived.
    await fs.stat(lockPathFor(store));
  } finally {
    await fs.chmod(dir, 0o700);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// When fn succeeds AND release fails, the release failure must propagate
// so a stuck lock file with a live pid does not stall later reviews silently.
test("withStoreLock: a release failure propagates when the work succeeded", async () => {
  const dir = await tmp("release-fail-fn-ok");
  const store = path.join(dir, "acme-demo");
  try {
    await assert.rejects(
      () =>
        withStoreLock(store, async () => {
          await fs.chmod(dir, 0o500);
        }),
      (err: unknown) => {
        const code = (err as NodeJS.ErrnoException).code;
        return code === "EACCES" || code === "EPERM";
      },
    );
  } finally {
    await fs.chmod(dir, 0o700);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
