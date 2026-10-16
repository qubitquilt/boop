// BOOP-164: the presign-download helper's tests. The contract: the
// presign is minted inside the download (per call), the bytes are
// fetched from the presigned URL and handed to the browser as a Blob
// object URL (revoked after the click), a failed fetch names the
// artifact, and a batch summarizes failures without listing
// successes.

import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  downloadMany,
  downloadViaBlob,
  summarizeOutcomes,
  type DownloadOutcome,
} from "@/lib/presign-download";

// jsdom-free click stub: the helper appends an <a> to document.body
// and clicks it. In the bun test runtime there is no DOM, so the
// test installs a minimal document stub + a real object-URL
// implementation over a recorded revoke list. The click records the
// element's href and download as they are AT click time — a
// regression that drops either keeps the suite honest.
function installDomStub() {
  const clicked: { href: string; download: string }[] = [];
  const revoked: string[] = [];
  const created: string[] = [];
  const g = globalThis as Record<string, unknown>;
  g.URL = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    createObjectURL: (_blob: Blob) => {
      const url = `blob:fake-${created.length}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url: string) => {
      revoked.push(url);
    },
  };
  g.document = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    createElement: (_tag: string) => {
      const a = {
        href: "",
        download: "",
        click: () => {
          clicked.push({ href: a.href, download: a.download });
        },
        remove: () => {},
      };
      return a;
    },
    body: {
      appendChild: () => {},
    },
  };
  return { clicked, revoked, created };
}

test("downloadViaBlob mints the presign inside the download and saves the bytes", async () => {
  const dom = installDomStub();
  let presignCalls = 0;
  const fetchCalls: string[] = [];
  (globalThis as Record<string, unknown>).fetch = async (url: string) => {
    fetchCalls.push(url);
    return { ok: true, status: 200, blob: async () => new Blob(["bytes"]) };
  };
  const outcome = await downloadViaBlob("summary.json", () => {
    presignCalls++;
    return Promise.resolve({ url: "https://rustfs/presigned" });
  });
  assert.deepEqual(outcome, { ok: true, filename: "summary.json" });
  assert.equal(presignCalls, 1);
  assert.deepEqual(fetchCalls, ["https://rustfs/presigned"]);
  // The anchor carries the object URL as href and the artifact's
  // filename as download — a regression that drops either would save
  // the file under a generated object-URL name.
  assert.deepEqual(dom.clicked, [
    { href: dom.created[0], download: "summary.json" },
  ]);
  // The object URL was created AND revoked.
  assert.equal(dom.created.length, 1);
  assert.deepEqual(dom.revoked, dom.created);
});

test("downloadViaBlob names the artifact on a failed fetch", async () => {
  installDomStub();
  (globalThis as Record<string, unknown>).fetch = async () => ({
    ok: false,
    status: 404,
    blob: async () => new Blob([]),
  });
  const outcome = await downloadViaBlob("diff.json", () =>
    Promise.resolve({ url: "https://rustfs/presigned" }),
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.filename, "diff.json");
    assert.match(outcome.reason, /404/);
  }
});

test("a thrown presign is the failure outcome, not a throw", async () => {
  installDomStub();
  const outcome = await downloadViaBlob("x.json", () =>
    Promise.reject(new Error("presign failed (409)")),
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.reason, /presign failed/);
});

test("a batch summarizes the failures; successes stay unlisted", () => {
  const outcomes: DownloadOutcome[] = [
    { ok: true, filename: "a.json" },
    { ok: false, filename: "b.json", reason: "download failed (500)" },
    { ok: false, filename: "c.json", reason: "download failed (500)" },
    { ok: false, filename: "d.json", reason: "x" },
    { ok: false, filename: "e.json", reason: "x" },
  ];
  const line = summarizeOutcomes("all", outcomes)!;
  assert.match(line, /^all: 4 downloads failed — b\.json, c\.json, d\.json \+1 more$/);
  // All-success → no error line at all.
  assert.equal(summarizeOutcomes("all", [{ ok: true, filename: "a.json" }]), null);
});

test("one failed download reads singular", () => {
  const line = summarizeOutcomes("selected", [
    { ok: false, filename: "only.json", reason: "x" },
  ])!;
  assert.match(line, /1 download failed/);
});

test("downloadMany mints each presign only after the prior download resolves", async () => {
  installDomStub();
  let resolveFirst!: (v: { url: string }) => void;
  const firstPresign = new Promise<{ url: string }>((res) => {
    resolveFirst = res;
  });
  const presignOrder: string[] = [];
  const fetchOrder: string[] = [];
  (globalThis as Record<string, unknown>).fetch = async (url: string) => {
    fetchOrder.push(url);
    return { ok: true, status: 200, blob: async () => new Blob(["bytes"]) };
  };

  const done = downloadMany([
    {
      filename: "first.json",
      presign: () => {
        presignOrder.push("first");
        return firstPresign;
      },
    },
    {
      filename: "second.json",
      presign: () => {
        presignOrder.push("second");
        return Promise.resolve({ url: "https://rustfs/second" });
      },
    },
  ]);

  // While the first presign is still pending, the second must not be
  // minted and no fetch must have started — the sequencing is the
  // invariant the "Download all" flow depends on.
  await Promise.resolve();
  assert.deepEqual(presignOrder, ["first"]);
  assert.deepEqual(fetchOrder, []);

  resolveFirst({ url: "https://rustfs/first" });
  const outcomes = await done;
  assert.deepEqual(presignOrder, ["first", "second"]);
  assert.deepEqual(fetchOrder, ["https://rustfs/first", "https://rustfs/second"]);
  assert.deepEqual(
    outcomes.map((o) => o.filename),
    ["first.json", "second.json"],
  );
});
