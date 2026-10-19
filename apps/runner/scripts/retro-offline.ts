#!/usr/bin/env bun
// BOOP-95: the offline retrospective harness.
//
//   bun run retro:offline --repo higharc/product [--pr 23929] [--sha 10ffe7f4]
//                   [--dir ~/.boop/reviews] [--json] [--out obs.json]
//
// Walks a local `bun run review` bundle, builds the evidence packet, runs
// the analyzer, and prints observations grouped by subsystem then signature
// plus the total LLM cost.
//
// Read-only by default: it writes nothing outside `--out`. That is what lets
// the rubric be tuned against real runs before any of the production wiring
// (BOOP-96 → BOOP-104) exists.
//
// The acceptance harness for this ticket lives here too: `--rubric-only`
// scores an existing `--out` file against the exit criteria (≥80% of
// observations carry a concrete pointer, zero propose a reviewed-repo
// change, ≤15 distinct signatures) so the gate is a command rather than a
// claim.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { analyzeRun, type RetroAnalysis } from "../src/lib/retro/analyze.ts";
import { buildRetroEvidenceFromBundle } from "../src/lib/retro/evidence.ts";
import {
  MAX_DISTINCT_SIGNATURES,
  MIN_EVIDENCE_PCT,
  scoreRubric,
  type RubricScore,
} from "../src/lib/retro/rubric_score.ts";
import { makeLogger } from "../src/lib/log.ts";
import { stripFrontmatter } from "../src/lib/prompt_parts.ts";
import { callOpenRouter } from "../src/lib/openrouter/sdk.ts";
import { RETRO_RUBRIC_FILE } from "../src/lib/config.ts";

// --- Bundle discovery -----------------------------------------------------

type Args = {
  repo?: string;
  pr?: number;
  sha?: string;
  dir: string;
  json: boolean;
  out?: string;
  rubricOnly: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = {
    dir: path.join(os.homedir(), ".boop", "reviews"),
    json: false,
    rubricOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--repo") args.repo = next();
    else if (a === "--pr") args.pr = Number(next());
    else if (a === "--sha") args.sha = next();
    else if (a === "--dir") args.dir = next();
    else if (a === "--out") args.out = next();
    else if (a === "--json") args.json = true;
    else if (a === "--rubric-only") args.rubricOnly = true;
    else if (a === "--help" || a === "-h") usage();
    else die(`unknown argument: ${a}`);
  }
  return args;
}

function usage(): never {
  process.stdout.write(
    [
      "usage: bun run retro:offline --repo <owner/name> [--pr N] [--sha X]",
      "                           [--dir <bundles>] [--json] [--out FILE]",
      "                           [--rubric-only]",
      "",
      "  --repo        owner/name filter (repeatable-by-filename glob)",
      "  --pr          pull request number",
      "  --sha         head sha (full or 7-char prefix)",
      "  --dir         bundle root (default ~/.boop/reviews)",
      "  --json        emit the analysis as JSON on stdout",
      "  --out         write the analysis JSON to FILE",
      "  --rubric-only score an existing --out file against the exit criteria",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

function die(msg: string): never {
  process.stderr.write(`retro:offline: ${msg}\n`);
  process.exit(1);
}

// --- Bundle discovery -----------------------------------------------------

type BundleRef = {
  repo: string;
  pr: number;
  sha: string;
  dir: string;
};

/**
 * Bundle layout is `<dir>/<owner>-<repo>/<pr>/<sha>/output`. Enumerate it
 * rather than guessing a path from --repo, so a bundle whose sha directory
 * is nested deeper (a re-review of a force-pushed branch) still resolves.
 */
async function findBundles(root: string, args: Args): Promise<BundleRef[]> {
  const out: BundleRef[] = [];
  let repoDirs: string[];
  try {
    repoDirs = await fs.readdir(root);
  } catch {
    die(`no bundle directory at ${root} — pass --dir`);
  }
  for (const repoDir of repoDirs) {
    const repo = repoDir.replace("-", "/");
    if (args.repo && repoDir !== args.repo.replace("/", "-")) continue;
    const repoPath = path.join(root, repoDir);
    let prs: string[];
    try {
      prs = await fs.readdir(repoPath);
    } catch {
      continue;
    }
    for (const pr of prs) {
      const prNumber = Number(pr);
      if (!Number.isInteger(prNumber)) continue;
      if (args.pr !== undefined && prNumber !== args.pr) continue;
      let shas: string[];
      try {
        shas = await fs.readdir(path.join(repoPath, pr));
      } catch {
        continue;
      }
      for (const sha of shas) {
        if (args.sha && !sha.startsWith(args.sha)) continue;
        const dir = path.join(repoPath, pr, sha, "output");
        try {
          const st = await fs.stat(dir);
          if (st.isDirectory()) {
            out.push({ repo, pr: prNumber, sha, dir });
          }
        } catch {
          continue;
        }
      }
    }
  }
  return out;
}

// --- Rubric ---------------------------------------------------------------

// The rubric's only home is the k8s runner-config tree (BOOP-104 mounts it
// from there into the Job), so that is the canonical location. The
// runner-local copy is checked first so the harness still works in a tree
// where the ConfigMap source has not been updated. Three levels up from
// apps/runner/scripts is the repo root.
const REPO_ROOT = path.join(import.meta.dirname, "..", "..", "..");
const RUBRIC_PATHS = [
  path.join(import.meta.dirname, "..", "src", "lib", "retro", "rubric.md"),
  path.join(
    REPO_ROOT,
    "apps",
    "k8s",
    "base",
    "runner-config",
    "skills",
    "boop",
    RETRO_RUBRIC_FILE,
  ),
];

async function loadRubric(): Promise<string> {
  for (const p of RUBRIC_PATHS) {
    try {
      return stripFrontmatter(await fs.readFile(p, "utf8")).trim();
    } catch {
      continue;
    }
  }
  die(`rubric not found; looked in:\n  ${RUBRIC_PATHS.join("\n  ")}`);
}

// --- Runner meta ----------------------------------------------------------

/**
 * Derive run coordinates from the bundle's own path. This is what makes the
 * harness's logging identical to the online Job's: `makeLogger` stamps `pr`
 * and `sha` from a ctx, and supplying the reviewed PR's coordinates means
 * every retro log line greppable alongside the original review's lines.
 */
function ctxForBundle(bundle: BundleRef) {
  const [owner, repo] = bundle.repo.split("/");
  return {
    prOwner: owner,
    prRepo: repo,
    prNumber: bundle.pr,
    prHeadSha: bundle.sha,
  };
}

async function bundleMeta(
  bundle: BundleRef,
): Promise<Parameters<typeof buildRetroEvidenceFromBundle>[1]> {
  // review.ts names the PR/sha in the bundle; fall back to the path.
  const meta: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(await fs.readFile(path.join(bundle.dir, "run.json"), "utf8"));
    if (raw && typeof raw === "object") Object.assign(meta, raw);
  } catch {
    // optional
  }
  const [owner, repo] = bundle.repo.split("/");
  return {
    id: typeof meta.id === "string" ? meta.id : bundle.sha.slice(0, 12),
    owner,
    repo,
    pr: bundle.pr,
    headSha: bundle.sha,
    reviewNumber: typeof meta.reviewNumber === "number" ? meta.reviewNumber : 0,
    status: typeof meta.status === "string" ? meta.status : "succeeded",
    durationMs: typeof meta.durationMs === "number" ? meta.durationMs : 0,
    startedAt: typeof meta.startedAt === "string" ? meta.startedAt : "",
    endedAt: typeof meta.endedAt === "string" ? meta.endedAt : "",
    tenantId: typeof meta.tenantId === "string" ? meta.tenantId : "",
  };
}

// --- Rubric scoring (BOOP-95's acceptance harness) ----------------------
// The scoring itself lives in src/lib/retro/rubric_score.ts so it is unit
// tested; this section is only the presentation.

// --- Reporting ------------------------------------------------------------

function printAnalysis(bundle: BundleRef, analysis: RetroAnalysis, score: RubricScore) {
  const w = (s: string) => process.stdout.write(`${s}\n`);
  w(`\n${"=".repeat(72)}`);
  w(`${bundle.repo}#${bundle.pr} @ ${bundle.sha.slice(0, 7)}`);
  w("=".repeat(72));

  if (analysis.verdicts.length > 0) {
    w("\nVERDICTS");
    const counts = new Map<string, number>();
    for (const v of analysis.verdicts) {
      counts.set(v.verdict, (counts.get(v.verdict) ?? 0) + 1);
    }
    w(
      `  ${[...counts.entries()].map(([k, v]) => `${k}=${v}`).join(", ")}` +
        `  (${analysis.verdicts.length} of ${analysis.verdicts.length} classified)`,
    );
    for (const v of analysis.verdicts) {
      w(`  ${v.id.padEnd(6)} ${v.verdict.padEnd(16)} ${v.rationale}`);
    }
  }

  w("\nAUTOPSY NOTES");
  for (const [k, v] of Object.entries(analysis.notes)) {
    w(`  ${k}: ${v}`);
  }

  if (analysis.observations.length === 0) {
    w("\nOBSERVATIONS\n  (none — a clean review still gets passes 1-2)");
  } else {
    // Grouped by subsystem then signature, which is the shape the rollup
    // aggregates in. Seeing them grouped is how you judge whether the
    // signatures would actually count together.
    const bySubsystem = new Map<string, typeof analysis.observations>();
    for (const o of analysis.observations) {
      const list = bySubsystem.get(o.subsystem) ?? [];
      list.push(o);
      bySubsystem.set(o.subsystem, list);
    }
    for (const [subsystem, list] of [...bySubsystem.entries()].sort()) {
      w(`\n${subsystem.toUpperCase()}`);
      for (const o of [...list].sort((a, b) => a.signature.localeCompare(b.signature))) {
        w(`  [${o.severity}] ${o.signature}`);
        w(`      claim:  ${o.claim}`);
        w(`      change: ${o.suggested_change}`);
        for (const e of o.evidence) w(`      via:    ${e}`);
      }
    }
  }

  w("\nCOST");
  w(
    `  ${analysis.cost.calls} call(s), ${analysis.cost.inputTokens} in / ${analysis.cost.outputTokens} out, $${analysis.cost.costUsd.toFixed(4)}`,
  );
  if (analysis.cost.costUsd > 0 && analysis.cost.calls > 0) {
    w(`  per retro: $${(analysis.cost.costUsd).toFixed(4)}`);
  }

  printScore(score);
}

function printScore(score: RubricScore) {
  const w = (s: string) => process.stdout.write(`${s}\n`);
  w("\nRUBRIC SCORE (BOOP-95 exit criteria)");
  w(`  observations:        ${score.observations}`);
  w(`  evidence-backed:     ${score.evidenceBacked} (${score.evidenceBackedPct.toFixed(1)}%, need ≥${MIN_EVIDENCE_PCT}%)`);
  w(`  distinct signatures: ${score.distinctSignatures} (need ≤${MAX_DISTINCT_SIGNATURES})`);
  w(`  scope violations:    ${score.scopeViolations.length} (need 0)`);
  for (const v of score.scopeViolations) w(`      ! ${v}`);
  w(`  verdict:             ${score.passed ? "PASS" : "FAIL"}`);
  for (const f of score.failures) w(`      - ${f}`);
}

// --- Main -----------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.rubricOnly) {
    if (!args.out) die("--rubric-only needs --out");
    const parsed = JSON.parse(await fs.readFile(args.out, "utf8")) as
      | RetroAnalysis
      | RetroAnalysis[];
    const analyses = Array.isArray(parsed) ? parsed : [parsed];
    const score = scoreRubric(analyses);
    printScore(score);
    process.exit(score.passed ? 0 : 1);
  }

  const bundles = await findBundles(args.dir, args);
  if (bundles.length === 0) {
    die(
      `no bundles matched under ${args.dir}${args.repo ? ` for ${args.repo}` : ""}` +
        (args.pr !== undefined ? ` pr=${args.pr}` : "") +
        (args.sha ? ` sha=${args.sha}` : "") +
        "\nnothing to analyze — point --dir at ~/.boop/reviews",
    );
  }

  const model = process.env.OPENROUTER_MODEL?.trim();
  if (!model) die("OPENROUTER_MODEL is unset");
  if (!process.env.OPENROUTER_API_KEY) die("OPENROUTER_API_KEY is unset");

  const rubric = await loadRubric();
  const results: Array<{ bundle: BundleRef; analysis: RetroAnalysis; score: RubricScore }> = [];
  let totalCost = 0;
  let allObservations = 0;
  const allSignatures = new Set<string>();
  const allViolations: string[] = [];

  for (const bundle of bundles) {
    // A synthetic ctx from the bundle's own coordinates, so the harness logs
    // exactly like the online Job will (log.ts:22 needs all four fields).
    const log = makeLogger(ctxForBundle(bundle));
    const evidence = await buildRetroEvidenceFromBundle(
      bundle.dir,
      await bundleMeta(bundle),
      (p) => fs.readFile(p, "utf8"),
    );
    log.log("retro", "evidence packet built", {
      findings: evidence.findings.length,
      artifacts: evidence.artifacts.length,
      stages: evidence.stages.length,
      priorFindings: evidence.priorFindings.length,
    });

    const analysis = await analyzeRun(evidence, {
      callOpenRouter: (prompt, d) => callOpenRouter(prompt, d as never),
      model,
      env: process.env as { OPENROUTER_API_KEY: string } & Record<string, string>,
      rubric,
      log: log.log,
    });

    // Per-bundle scoring skips the distinct-signature clause: ≤15 is a
    // corpus property, so it is decided once at the end over the whole set.
    const score = scoreRubric([analysis], { aggregate: false });
    totalCost += analysis.cost.costUsd;
    allObservations += analysis.observations.length;
    for (const o of analysis.observations) allSignatures.add(o.signature);
    allViolations.push(...score.scopeViolations);
    results.push({ bundle, analysis, score });

    if (!args.json) printAnalysis(bundle, analysis, score);
  }

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        results.map((r) => ({
          repo: r.bundle.repo,
          pr: r.bundle.pr,
          sha: r.bundle.sha,
          analysis: r.analysis,
          score: r.score,
        })),
        null,
        2,
      )}\n`,
    );
  } else {
    const w = (s: string) => process.stdout.write(`${s}\n`);
    w(`\n${"=".repeat(72)}`);
    w(`CORPUS: ${results.length} bundle(s)`);
    w("=".repeat(72));
    w(`  observations:          ${allObservations}`);
    w(`  distinct signatures:   ${allSignatures.size} (need ≤${MAX_DISTINCT_SIGNATURES})`);
    w(`  scope violations:      ${allViolations.length} (need 0)`);
    for (const v of allViolations) w(`      ! ${v}`);
    w(`  total LLM cost:        $${totalCost.toFixed(4)}`);
    if (allObservations > 0) {
      w(`  cost per observation:  $${(totalCost / allObservations).toFixed(5)}`);
    }
    w("");
    w("  A retro that costs more than the review it evaluates is not worth automating.");
    w("  Record the number above in BOOP-95 — it sets the BOOP-105 sampler budget.");
  }

  if (args.out) {
    await fs.writeFile(args.out, `${JSON.stringify(results.map((r) => r.analysis), null, 2)}\n`);
    process.stderr.write(`retro:offline: wrote ${args.out}\n`);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`retro:offline: ${String(err instanceof Error ? err.stack : err)}\n`);
    process.exit(1);
  });
}