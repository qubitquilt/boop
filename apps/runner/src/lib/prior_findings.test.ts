// Tests for local prior-findings seeding (2026-09-16 retro,
// action item 1).
//
// The retro: four local reviews of qubitquilt/boop#233 all logged
// "prior-findings: skipped (first review)" — the receiver endpoint
// never answers in local mode (no dashboard, reviewNumber pinned
// to 1) — so runs 2-4 re-derived run 1's findings from scratch.
// readPriorFindingsFromMetaDir seeds the classifier from the
// per-PR run index + the previous run's findings ledger instead.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  classifyPriorFindings,
  readPriorFindingsFromMetaDir,
} from "./prior_findings.ts";

const CURRENT_REVIEW_ID = "current-run-uuid";
const CURRENT_HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PRIOR_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PRIOR_REVIEW_ID = "prior-run-uuid";

async function makeHome(opts: {
  withIndex?: boolean;
  withLedger?: boolean;
  corruptIndex?: boolean;
  extraRuns?: Array<{
    reviewId: string;
    headSha: string;
    startedAt: string;
    posted: Array<Record<string, unknown>>;
    corruptLedger?: boolean;
  }>;
} = {}): Promise<string> {
  const prDir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-prior-"));
  const metaDir = path.join(prDir, "meta");
  await fs.mkdir(metaDir, { recursive: true });
  if (opts.withIndex !== false) {
    const rows = [
      {
        reviewId: CURRENT_REVIEW_ID,
        headSha: CURRENT_HEAD_SHA,
        startedAt: "2026-09-16T21:07:44.913Z",
        parseFailed: false,
      },
      {
        reviewId: PRIOR_REVIEW_ID,
        headSha: PRIOR_SHA,
        startedAt: "2026-09-16T19:09:26.552Z",
        parseFailed: false,
      },
    ];
    for (const r of opts.extraRuns || []) {
      rows.push({
        reviewId: r.reviewId,
        headSha: r.headSha,
        startedAt: r.startedAt,
        parseFailed: false,
      });
    }
    await fs.writeFile(
      path.join(metaDir, "runs.jsonl"),
      (opts.corruptIndex
        ? "{ not valid json\n"
        : rows.map((r) => JSON.stringify(r)).join("\n") + "\n"),
    );
  }
  if (opts.withLedger !== false) {
    const outDir = path.join(prDir, PRIOR_SHA, "output");
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(
      path.join(outDir, "findings.json"),
      JSON.stringify({
        posted: [
          {
            id: "coupling-1s-deadline",
            expert: "cross-module-coupling",
            severity: "follow-up",
            title: "1s deadline is an implicit contract",
            body: "the deadline only holds while ceilings stay low",
            path: "apps/runner/src/lib/openrouter.test.ts",
            line: 91,
          },
          {
            id: "api-nonissues-verified",
            expert: "api-surface",
            severity: "info",
            title: "Non-issues (explicitly verified)",
            body: "prose-native; no path",
          },
        ],
        rejected: [
          {
            id: "walk-phantom",
            expert: "scenario-walk",
            severity: "optional",
            title: "rejected one",
            body: "nope",
            path: "apps/runner/src/lib/other.ts",
            rejected_reason: "low value",
          },
        ],
      }),
    );
  }
  for (const r of opts.extraRuns || []) {
    const outDir = path.join(prDir, r.headSha, "output");
    await fs.mkdir(outDir, { recursive: true });
    if (r.corruptLedger) continue;
    await fs.writeFile(
      path.join(outDir, "findings.json"),
      JSON.stringify({ posted: r.posted, rejected: [] }),
    );
  }
  return metaDir;
}

const noopLog = () => {};

test("readPriorFindingsFromMetaDir: seeds posted, pathed findings from the newest prior run", async () => {
  const metaDir = await makeHome();
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  assert.equal(seeded.length, 1);
  assert.deepEqual(seeded[0], {
    id: "coupling-1s-deadline",
    path: "apps/runner/src/lib/openrouter.test.ts",
    line: 91,
    headline: "1s deadline is an implicit contract",
    rationale: "the deadline only holds while ceilings stay low",
    severity: "follow-up",
    lens: "cross-module-coupling",
  });
});

test("readPriorFindingsFromMetaDir: skips the current run's own row and rejected entries", async () => {
  // The current run's ledger lives at the current head SHA; the
  // current reviewId row is excluded so a resume never seeds
  // from itself. The rejected finding must not leak in.
  const metaDir = await makeHome();
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  assert.equal(seeded.some((f) => f.id === "api-nonissues-verified"), false);
  assert.equal(seeded.some((f) => f.id === "walk-phantom"), false);
});

test("readPriorFindingsFromMetaDir: missing index or ledger degrades to empty", async () => {
  const noIndex = await makeHome({ withIndex: false });
  assert.deepEqual(
    await readPriorFindingsFromMetaDir(noIndex, CURRENT_REVIEW_ID, CURRENT_HEAD_SHA, fs, noopLog),
    [],
  );
  const noLedger = await makeHome({ withLedger: false });
  assert.deepEqual(
    await readPriorFindingsFromMetaDir(noLedger, CURRENT_REVIEW_ID, CURRENT_HEAD_SHA, fs, noopLog),
    [],
  );
  const corrupt = await makeHome({ corruptIndex: true });
  assert.deepEqual(
    await readPriorFindingsFromMetaDir(corrupt, CURRENT_REVIEW_ID, CURRENT_HEAD_SHA, fs, noopLog),
    [],
  );
});

test("classifyPriorFindings: seeded findings classify (not-verifiable without a repo)", async () => {
  // The seeded rows flow through the same classifier the
  // receiver-fed path uses. Without a repoDir the mechanical
  // check can't run, so every finding is "not verifiable" —
  // the counting contract (total/fixed/stillOpen/notVerifiable)
  // still holds.
  const metaDir = await makeHome();
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  const classified = await classifyPriorFindings(
    seeded,
    {} as Parameters<typeof classifyPriorFindings>[1],
    { log: noopLog } as Parameters<typeof classifyPriorFindings>[2],
  );
  assert.equal(classified.summary.total, 1);
  assert.equal(classified.summary.notVerifiable, 1);
  assert.equal(classified.findings[0].id, "coupling-1s-deadline");
  assert.equal(classified.findings[0].expert, "cross-module-coupling");
});

// --- newest-ledger contract (2026-09-16 review, B1) ---------------------

test("readPriorFindingsFromMetaDir: a re-run at the same head SHA seeds nothing", async () => {
  // api-surface-1: the reader used to exclude only the current
  // reviewId's row, so a local re-run of an unchanged commit
  // (new reviewId, same headSha) seeded its own earlier attempt's
  // findings and marked them "still open" — a spurious triage
  // line on a review where nothing changed. Same-SHA rows are
  // skipped, matching the script's previousHeadSha filter.
  const metaDir = await makeHome();
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    "fresh-run-uuid",
    PRIOR_SHA,
    fs,
    noopLog,
  );
  assert.deepEqual(seeded, []);
});

test("readPriorFindingsFromMetaDir: seeds only the newest ledger, never the union", async () => {
  // sw-seeder-walks-all-prior-ledgers: finding ids are per-run
  // positional, so unioning every prior ledger resurrected
  // entries the newest review dropped or rejected. The walk must
  // stop at the newest readable ledger.
  const newerSha = "cccccccccccccccccccccccccccccccccccccccc";
  const metaDir = await makeHome({
    extraRuns: [
      {
        reviewId: "newer-run-uuid",
        headSha: newerSha,
        startedAt: "2026-09-16T20:00:00.000Z", // newer than PRIOR_SHA's row
        posted: [
          {
            id: "newest-review-finding",
            expert: "api-surface",
            severity: "optional",
            title: "from the newest run",
            body: "recent",
            path: "apps/runner/src/lib/newest.ts",
            line: 7,
          },
        ],
      },
    ],
  });
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].id, "newest-review-finding");
  // The older ledger's finding must NOT leak through.
  assert.equal(seeded.some((f) => f.id === "coupling-1s-deadline"), false);
});

test("readPriorFindingsFromMetaDir: corrupt newest ledger falls back to the next readable one", async () => {
  // A corrupt ledger is a storage failure, not a triage
  // decision — the walk continues to the newest READABLE ledger.
  const newerSha = "cccccccccccccccccccccccccccccccccccccccc";
  const metaDir = await makeHome({
    extraRuns: [
      {
        reviewId: "newer-run-uuid",
        headSha: newerSha,
        startedAt: "2026-09-16T20:00:00.000Z",
        posted: [],
        corruptLedger: true,
      },
    ],
  });
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].id, "coupling-1s-deadline");
});

test("readPriorFindingsFromMetaDir: a readable but empty newest ledger wins (no fall-through)", async () => {
  // The newest prior review genuinely posted nothing — its
  // triage governs. Falling through to an older ledger here
  // would resurrect exactly the stale findings B1 removes.
  const newerSha = "cccccccccccccccccccccccccccccccccccccccc";
  const metaDir = await makeHome({
    extraRuns: [
      {
        reviewId: "newer-run-uuid",
        headSha: newerSha,
        startedAt: "2026-09-16T20:00:00.000Z",
        posted: [],
      },
    ],
  });
  const seeded = await readPriorFindingsFromMetaDir(
    metaDir,
    CURRENT_REVIEW_ID,
    CURRENT_HEAD_SHA,
    fs,
    noopLog,
  );
  assert.deepEqual(seeded, []);
});
