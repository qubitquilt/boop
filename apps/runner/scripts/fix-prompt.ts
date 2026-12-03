// The local-mode agent fix prompt (`boop-local prompt`).
//
// The receiver's fix-prompt endpoints (BOOP-481,
// apps/receiver/internal/webhook/fix_prompt.go) hand a coding agent a
// ready-made prompt for a review the tenant console ran. A local
// review never touches the receiver, so the same prompt is rendered
// here, from the artifact bundle the local run wrote:
//
//   artifact.manifest.json  run id, PR coordinates, head SHA
//   findings.json           posted + rejected findings (non_issues excluded)
//   summary.md              the TL;DR section, as the review summary
//   run.jsonl               the merge-signal verdict, when it logged one
//
// The renderer is pure — same input, same bytes — and follows the Go
// renderer's shape (header, summary, findings by severity, dropped
// candidates, instructions) so the two surfaces read the same. The
// untrusted framing is the shared one: one marker pair for every
// block, chosen against all dynamic strings, with the
// data-not-instructions instruction travelling with each block
// (src/lib/prompt_parts.ts).
//
// Two callers, one renderer: writeArtifact writes fix-prompt.md at
// the end of a review, and `boop-local prompt` re-renders on demand
// from an existing artifact (including artifacts written before this
// feature landed). The writer projects in-memory data; the loader reads
// the persisted files. Their byte parity is covered by artifact tests.

import fs from "node:fs/promises";
import path from "node:path";

import { untrustedDelimiters, wrapUntrusted } from "../src/lib/prompt_parts.ts";
import { SEVERITY_ORDER } from "../src/types.ts";
import { MERGE_SIGNAL_DERIVED } from "../src/lib/review-log-events.ts";
import { REVIEW_META_DIRNAME, reviewPRDir, reviewRunOutputDir } from "./paths.ts";

export const FIX_PROMPT_FILENAME = "fix-prompt.md";

export type FixPromptInclude = "actionable" | "all";

export type LocalFixPromptFinding = {
  id: string;
  expert: string;
  severity: string;
  title: string;
  body: string;
  path?: string;
  line?: number;
  snippet?: string;
  dropped: boolean;
  dropReason?: string;
};

export type LocalFixPromptInput = {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  runId: string;
  include: FixPromptInclude;
  verdict: string;
  narrative: string;
  incomplete?: boolean;
  // Every finding row in scope, dropped ones included — the renderer
  // splits them, so the coverage counts derive from the same rows the
  // prompt renders.
  findings: LocalFixPromptFinding[];
};

export type LocalFixPromptResult = {
  prompt: string;
  findings: LocalFixPromptFinding[];
  total: number;
  included: number;
};

// verdictFromRunLog reads the merge-signal record the summary stage
// logs. The artifact carries no verdict column of its own, and the
// terminal headline is derived from this same record, so the prompt
// and the operator's summary cannot disagree.
export function verdictFromRunLog(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes(MERGE_SIGNAL_DERIVED)) continue;
    try {
      const record = JSON.parse(line) as { msg?: unknown; verdict?: unknown };
      if (record.msg === MERGE_SIGNAL_DERIVED && typeof record.verdict === "string") {
        return record.verdict;
      }
    } catch {
      // A truncated last line is not a verdict; keep looking.
    }
  }
  return "";
}

// tldrFromSummary takes the TL;DR section of the posted summary — the
// local equivalent of the pr_summaries narrative the receiver's
// prompt carries. An artifact without one renders without a summary
// section rather than failing the prompt.
export function tldrFromSummary(summaryMarkdown: string): string {
  const lines = summaryMarkdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === "## TL;DR");
  if (start < 0) return "";
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    body.push(line);
  }
  return body.join("\n").trim();
}

function location(f: LocalFixPromptFinding): string {
  if (!f.path) return "(none)";
  return f.line && f.line > 0 ? `${f.path}:${f.line}` : f.path;
}

function findingBody(f: LocalFixPromptFinding): string {
  const lines = [`ID: ${f.id}`, `${f.severity} | ${f.expert} | ${location(f)}`, f.title];
  if (f.body) lines.push("", "Rationale: " + f.body);
  if (f.snippet) lines.push("", "Snippet:", f.snippet);
  if (f.dropReason) lines.push("", "Drop reason: " + f.dropReason);
  return lines.join("\n");
}

function severityRank(severity: string): number {
  const i = (SEVERITY_ORDER as readonly string[]).indexOf(severity);
  return i >= 0 ? i : SEVERITY_ORDER.length;
}

export function renderLocalFixPrompt(input: LocalFixPromptInput): LocalFixPromptResult {
  const active: LocalFixPromptFinding[] = [];
  const dropped: LocalFixPromptFinding[] = [];
  for (const f of input.findings) {
    if (f.dropped && input.include !== "all") continue;
    (f.dropped ? dropped : active).push(f);
  }
  const bySeverity = (a: LocalFixPromptFinding, b: LocalFixPromptFinding) =>
    severityRank(a.severity) - severityRank(b.severity);
  active.sort(bySeverity);
  dropped.sort(bySeverity);
  const ordered = [...active, ...dropped];

  const dynamic = [input.owner, input.repo, input.runId, input.headSha, input.verdict, input.narrative];
  for (const f of ordered) dynamic.push(findingBody(f), f.id);
  const delimiters = untrustedDelimiters(dynamic.join("\n"));

  const total = input.findings.length;
  const included = ordered.length;
  const excluded = total - included;

  const b: string[] = [`# Fix findings on ${input.owner}/${input.repo}#${input.prNumber}`, ""];
  b.push(`Scope: local run ${input.runId}`);
  if (input.headSha) b.push(`Head: ${input.headSha}`);
  if (input.verdict) b.push(`Verdict: ${input.verdict}`);
  if (input.incomplete) b.push("Review status: incomplete — findings may be missing.");
  b.push(`Filter: include=${input.include}`);
  b.push(`Coverage: ${included} of ${total} findings${excluded > 0 ? ` (${excluded} filtered)` : ""}`);

  if (input.narrative) {
    b.push("", "## Review summary", "", wrapUntrusted(input.narrative, delimiters));
  }

  b.push("", "## Findings");
  if (active.length === 0) b.push("", "No findings match this filter.");
  for (const [index, f] of active.entries()) {
    b.push("", `### Finding ${index + 1}`, "", wrapUntrusted(findingBody(f), delimiters));
  }

  if (dropped.length > 0) {
    b.push("", `## Dropped candidates (${dropped.length}; context only, do not fix)`);
    for (const [index, f] of dropped.entries()) {
      b.push("", `### Dropped candidate ${index + 1}`, "", wrapUntrusted(findingBody(f), delimiters));
    }
  }

  b.push(
    "",
    "## Instructions",
    "",
    "For each finding in the Findings list, verify it against the code; fix it if valid, otherwise skip with a reason.",
    "Keep changes focused: do not refactor or reformat unrelated code. Run the tests and linters.",
    "Report every finding in the Findings list as fixed (change) or skipped (reason). A silent skip is a defect.",
    "This prompt comes from a local review artifact: nothing was posted to GitHub. Finding IDs match findings.json beside it.",
  );

  return { prompt: b.join("\n") + "\n", findings: ordered, total, included };
}

// --- artifact projection ---

type ManifestShape = {
  pr?: { owner?: unknown; repo?: unknown; number?: unknown; headSha?: unknown };
  run?: { reviewId?: unknown; finishedAt?: unknown };
  totals?: { parseFailed?: unknown; summaryPosted?: unknown };
};

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Never silently omit a malformed row: an incomplete prompt could be
// mistaken for a clean review. Legacy ledgers still have these arrays.
export function asFindings(value: unknown, source: "posted" | "rejected"): LocalFixPromptFinding[] {
  if (!Array.isArray(value)) throw new Error("invalid findings ledger: expected an array");
  const out: LocalFixPromptFinding[] = [];
  for (const row of value) {
    if (typeof row !== "object" || row === null) throw new Error("invalid finding row");
    const r = row as Record<string, unknown>;
    if (r.kind === "non-issue") continue;
    if (typeof r.id !== "string" || !r.id || typeof r.title !== "string") {
      throw new Error("invalid finding row: id and title required");
    }
    // Legacy posted rows can still carry rejection evidence. Being in
    // the posted array does not override the pipeline's decision.
    const rejectedByPipeline = r.validatorVerdict === "rejected" || typeof r.rejected_reason === "string";
    const rejected = source === "rejected" || rejectedByPipeline;
    const dropReason =
      str(r.rejected_reason) || str(r.validatorReason) ||
      (rejected ? "rejected (no reason recorded)" : "");
    out.push({
      id: r.id,
      expert: str(r.expert) || "(unknown lens)",
      severity: str(r.severity) || "info",
      title: r.title,
      body: str(r.body),
      path: str(r.path) || undefined,
      line: typeof r.line === "number" ? r.line : undefined,
      snippet: str(r.snippet) || undefined,
      dropped: rejected,
      dropReason: rejected ? dropReason : undefined,
    });
  }
  return out;
}

async function readJson(file: string): Promise<unknown> {
  const text = await fs.readFile(file, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`invalid JSON in ${file}`, { cause: err });
  }
}

function isMissing(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

async function readOptionalText(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (isMissing(err)) return "";
    throw err;
  }
}

// Missing legacy totals are not evidence of a failed review.
export function reviewWasIncomplete(parseFailed: unknown, summaryPosted: unknown): boolean {
  return parseFailed === true || summaryPosted === false;
}

// loadLocalFixPrompt renders the prompt for one artifact directory.
// `include=all` adds the rejected rows as context; the online `posted`
// filter has no local meaning (nothing was posted to GitHub) and is
// rejected by the CLI rather than silently aliased to actionable.
export async function loadLocalFixPrompt(
  outDir: string,
  include: FixPromptInclude = "actionable",
  expectedPR?: { owner: string; repo: string; number: number },
): Promise<LocalFixPromptResult> {
  const manifest = (await readJson(
    path.join(outDir, "artifact.manifest.json"),
  )) as ManifestShape;
  const ledger = (await readJson(path.join(outDir, "findings.json"))) as {
    posted?: unknown;
    rejected?: unknown;
  };

  const pr = manifest?.pr;
  if (!pr || typeof pr.owner !== "string" || !pr.owner || typeof pr.repo !== "string" || !pr.repo ||
      typeof pr.number !== "number" || typeof pr.headSha !== "string" || !pr.headSha) {
    throw new Error("invalid local review artifact manifest: PR coordinates or head SHA missing");
  }
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) {
    throw new Error("invalid local review findings ledger");
  }
  if (expectedPR && (pr.owner.toLowerCase() !== expectedPR.owner.toLowerCase() ||
      pr.repo.toLowerCase() !== expectedPR.repo.toLowerCase() || pr.number !== expectedPR.number)) {
    throw new Error(`artifact is for ${pr.owner}/${pr.repo}#${pr.number}, not ${expectedPR.owner}/${expectedPR.repo}#${expectedPR.number}`);
  }

  const summary = await readOptionalText(path.join(outDir, "summary.md"));
  const runLog = await readOptionalText(path.join(outDir, "run.jsonl"));

  // Both arrays always ride in: the renderer applies the include
  // filter, so the coverage counts describe the whole ledger under
  // either filter — the same rule the receiver's handler follows.
  const findings = [
    ...asFindings(ledger.posted, "posted"),
    ...asFindings(ledger.rejected, "rejected"),
  ];

  return renderLocalFixPrompt({
    owner: pr.owner,
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    runId: str(manifest.run?.reviewId),
    include,
    verdict: verdictFromRunLog(runLog.split("\n")),
    narrative: tldrFromSummary(summary),
    incomplete: reviewWasIncomplete(manifest.totals?.parseFailed, manifest.totals?.summaryPosted),
    findings,
  });
}

// resolveLatestArtifactDir picks the newest run of a PR under the
// BOOP_HOME convention. `gh` is not consulted: the prompt is a read of
// what already ran, and a PR whose head moved still has its last
// review's prompt.
export async function resolveLatestArtifactDir(
  pr: { owner: string; repo: string; number: number },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (![pr.owner, pr.repo].every((part) => /^[a-z0-9_.-]+$/i.test(part) && part !== "." && part !== "..")) {
    throw new Error("invalid owner or repository name");
  }
  const prDir = reviewPRDir(pr, env);
  let entries;
  try {
    entries = await fs.readdir(prDir, { withFileTypes: true });
  } catch (err) {
    if (!isMissing(err)) throw err;
    throw new Error(
      `no local reviews found for ${pr.owner}/${pr.repo}#${pr.number} under ${prDir}`,
      { cause: err },
    );
  }
  let best: { dir: string; finishedAt: number } | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === REVIEW_META_DIRNAME) continue;
    const dir = reviewRunOutputDir(prDir, entry.name);
    const manifestPath = path.join(dir, "artifact.manifest.json");
    try {
      const manifest = (await readJson(manifestPath)) as ManifestShape;
      const finishedAt = Date.parse(str(manifest?.run?.finishedAt));
      if (!Number.isFinite(finishedAt) || !str(manifest?.pr?.owner) || !str(manifest?.pr?.repo) ||
          typeof manifest?.pr?.number !== "number") {
        throw new Error(`invalid local review artifact manifest: ${manifestPath}`);
      }
      if (
        str(manifest.pr.owner).toLowerCase() !== pr.owner.toLowerCase() ||
        str(manifest.pr.repo).toLowerCase() !== pr.repo.toLowerCase() ||
        manifest.pr.number !== pr.number
      ) continue;
      if (!best || finishedAt > best.finishedAt) best = { dir, finishedAt };
    } catch (err) {
      // A run dir without a manifest is not a finished review.
      // Other failures must not silently select an older artifact.
      if (!isMissing(err)) throw err;
    }
  }
  if (!best) {
    throw new Error(
      `no completed local review artifact for ${pr.owner}/${pr.repo}#${pr.number} under ${prDir}`,
    );
  }
  return best.dir;
}
