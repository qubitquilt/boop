// Convert Boop review outputs into the Enforcer rescore summary shape.
// Scans ~/.boop/reviews/higharc-product/<pr>/<sha>/output/findings.json for the 15 ledger PRs and
// emits a summary.json whose per-PR cards carry every posted finding as `netNew`, so
// review-rescore.ts / scoreEntry re-derives defectHits, trapHits, nearMiss and net-new from them.
// The Enforcer matcher only sees {file, line, claim}; expert/severity ride along in an envelope.
//
// Usage: tsx boop-to-summary.ts --out audits/boop-run.summary.json [--include-rejected]
// No API calls: pure conversion. Output shape matches review-score-run's summary.json.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LEDGER_PRS = [20834, 21644, 21824, 21859, 23080, 23104, 23244, 23294, 23401, 23477, 23492, 23506, 23514, 23520, 23586];
const REVIEWS_ROOT = join(homedir(), ".boop", "reviews", "higharc-product");

interface BoopFinding {
  id: string;
  expert: string;
  severity: string;
  title: string;
  body: string;
  path: string;
  line: number;
}

function outIdx(argv: string[], flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

function main(): void {
  const includeRejected = process.argv.includes("--include-rejected");
  const out = outIdx(process.argv, "--out", "audits/boop-run.summary.json");

  const runCards: unknown[] = [];
  const skipped: string[] = [];
  for (const pr of LEDGER_PRS) {
    const prDir = join(REVIEWS_ROOT, String(pr));
    if (!existsSync(prDir)) {
      skipped.push(`${pr}: no run dir`);
      continue;
    }
    const shaDir = readdirSync(prDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== "meta")
      .map((e) => e.name)
      .sort()
      .pop();
    if (!shaDir) {
      skipped.push(`${pr}: no sha dir`);
      continue;
    }
    const findingsPath = join(prDir, shaDir, "output", "findings.json");
    if (!existsSync(findingsPath)) {
      skipped.push(`${pr}: no findings.json`);
      continue;
    }
    const boop = JSON.parse(readFileSync(findingsPath, "utf8")) as { posted: BoopFinding[]; rejected: BoopFinding[] };
    const items = (includeRejected ? [...boop.posted, ...boop.rejected] : boop.posted).filter(
      (f) => typeof f.path === "string" && f.path.length > 0,
    );
    const droppedNoPath = (includeRejected ? boop.posted.length + boop.rejected.length : boop.posted.length) - items.length;
    const netNew = items.map((f) => ({
      file: f.path,
      line: f.line,
      claim: `${f.title}\n\n${f.body}`,
      _boop: { id: f.id, expert: f.expert, severity: f.severity, posted: includeRejected || undefined },
    }));
    runCards.push({
      card: {
        pr,
        defectsTotal: 0,
        defectsCaught: 0,
        totalBySeverity: { broken: 0, "should-fix": 0, "latent-bug": 0, nit: 0 },
        caughtBySeverity: { broken: 0, "should-fix": 0, "latent-bug": 0, nit: 0 },
        caughtWeight: 0,
        totalWeight: 0,
        defectMatches: 0,
        knownTrapFPs: 0,
        defectHits: [],
        trapHits: [],
        nearMiss: [],
        netNew,
      },
      // Envelope metadata (ignored by scoreEntry, useful in the amalgamated report).
      _boopSha: shaDir,
      _boopCounts: { posted: boop.posted.length, rejected: boop.rejected.length, droppedNoPath },
    });
  }

  const summary = {
    repeats: 1,
    baselineLabel: "boop",
    results: [
      {
        cfg: { label: includeRejected ? "boop-posted+rejected" : "boop-posted", prompt: "BOOP_RUNNER_REVIEW", trackDevelop: false, factpack: false },
        model: process.env.OPENROUTER_MODEL ?? "z-ai/glm-5.3-flash",
        passes: [{ runCards }],
      },
    ],
  };
  writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
  process.stdout.write(`wrote ${out} with ${runCards.length} PR cards\n`);
  if (skipped.length) {
    process.stderr.write(`skipped:\n${skipped.map((s) => `  ${s}`).join("\n")}\n`);
  }
}

main();
