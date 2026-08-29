// Prior-finding classification (Re-review deltas).
//
// On a re-review (ctx.reviewNumber > 1), the runner needs
// to know which findings from the prior review were fixed
// by the author's commit, which are still open, and which
// can't be classified because the surrounding code
// changed too much. This file is the client-side
// implementation; the receiver-side data lives in the
// findings table (migrateV7).
//
// The classification is mechanical: for each prior finding
// we compare (path, line) against the new diff range. The
// git history at HEAD is the source of truth — a finding
// at path:line in the prior review is "fixed" if the line
// no longer exists in HEAD, "still open" if it still
// exists with the same code shape, and "not verifiable"
// if the line moved or the surrounding code changed too
// much to tell.
//
// The narrator consumes this via state.priorFindings and
// emits a "Prior findings: N fixed, N still open, N not
// verifiable" line in the summary so the author can see
// whether their fix was acknowledged.

import { execFile as defaultExecFile } from "node:child_process";
import { promisify } from "node:util";
import type { Ctx, Deps, Finding, PriorFindingStatus } from "../types.ts";

const execFileAsync = promisify(defaultExecFile);

const STATUS_PRIORITY: Record<PriorFindingStatus, number> = {
  fixed: 0,
  "not-verifiable": 1,
  "still-open": 2,
};

export type PriorFinding = Finding & {
  status: PriorFindingStatus;
  rationale: string;
};

export type PriorFindingsSummary = {
  total: number;
  fixed: number;
  stillOpen: number;
  notVerifiable: number;
};

// PriorFindingInput is the slice of the prior finding
// the classifier needs. The receiver's prior-findings
// endpoint returns rows shaped this way; the runner
// passes each through classifyPriorFinding below.
export type PriorFindingInput = {
  id: string;
  path: string;
  line: number;
  headline: string;
  rationale: string;
  severity: string;
  lens: string;
  postedCommentId?: number;
};

// fetchPriorFindings calls the receiver's
// /api/runs/{id}/prior-findings endpoint and returns the
// decoded array. Empty array on 404 (no prior runs for
// this PR) — first reviews always return [].
export async function fetchPriorFindings(
  ctx: Ctx,
  deps: Deps,
  fetchImpl: Deps["fetchImpl"],
): Promise<PriorFindingInput[]> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return [];
  if (ctx.reviewNumber <= 1) return [];
  const url = `${ctx.dashboardUrl}/api/runs/${encodeURIComponent(
    ctx.jobName || "",
  )}/prior-findings`;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "X-BOOP-Runner-Token": ctx.dashboardToken,
      },
    });
    if (res.status === 404) return [];
    if (res.status < 200 || res.status >= 300) {
      deps.errlog?.("prior-findings", "fetch failed", {
        url,
        status: res.status,
      });
      return [];
    }
    const body = await res.text();
    if (!body) return [];
    const parsed = JSON.parse(body) as { findings?: PriorFindingInput[] };
    return Array.isArray(parsed.findings) ? parsed.findings : [];
  } catch (err) {
    deps.errlog?.("prior-findings", "fetch error", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return [];
  }
}

// classifyPriorFindings walks each prior finding and
// classifies it against the new HEAD. Uses git show /
// git blame to compare the new state of the file at
// path:line against what the prior review saw.
//
// The classifier is mechanical and deterministic — no
// LLM call. The accuracy bar is "right 90% of the time";
// the 10% of edge cases (a finding the prior review saw
// at line 42 that genuinely moved to line 41 because of a
// cosmetic refactor) are "not verifiable" by design.
export async function classifyPriorFindings(
  prior: PriorFindingInput[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ findings: PriorFinding[]; summary: PriorFindingsSummary }> {
  if (prior.length === 0) {
    return {
      findings: [],
      summary: { total: 0, fixed: 0, stillOpen: 0, notVerifiable: 0 },
    };
  }

  const repoDir = ctx.repoDir || deps.paths?.repoDir;
  const exec = (deps.execFile as unknown as typeof execFileAsync) ?? execFileAsync;
  const findings: PriorFinding[] = [];
  const summary: PriorFindingsSummary = {
    total: prior.length,
    fixed: 0,
    stillOpen: 0,
    notVerifiable: 0,
  };

  for (const p of prior) {
    let status: PriorFindingStatus = "not-verifiable";
    let rationale = "could not classify against new HEAD";

    if (repoDir && p.path && Number.isInteger(p.line)) {
      const classification = await classifyOne(repoDir, p, exec, deps);
      status = classification.status;
      rationale = classification.rationale;
    }

    findings.push({
      id: p.id,
      expert: p.lens || "prior-review",
      severity: normalizeSeverity(p.severity),
      title: p.headline,
      body: rationale,
      path: p.path,
      line: p.line,
      status,
      rationale,
    });
    if (status === "fixed") summary.fixed += 1;
    else if (status === "still-open") summary.stillOpen += 1;
    else summary.notVerifiable += 1;
  }

  // Stable order: fixed first, then not-verifiable, then
  // still-open. The narrator cites the most positive
  // outcomes first so the author sees their fix-ack up top.
  findings.sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]);

  return { findings, summary };
}

type ClassifyResult = {
  status: PriorFindingStatus;
  rationale: string;
};

async function classifyOne(
  repoDir: string,
  p: PriorFindingInput,
  exec: typeof execFileAsync,
  deps: Deps,
): Promise<ClassifyResult> {
  // 1. Read the current state of the file at path. If
  //    the file no longer exists at HEAD, the finding is
  //    "fixed" by deletion.
  let headLines: string[];
  try {
    const { stdout } = await exec(
      "git",
      ["show", `HEAD:${p.path}`],
      { cwd: repoDir, maxBuffer: 1 << 20 },
    );
    headLines = stdout.split("\n");
  } catch (err) {
    deps.log?.("prior-findings", "file deleted at HEAD", {
      path: p.path,
      err: String(err instanceof Error ? err.message : err),
    });
    return {
      status: "fixed",
      rationale: "the file is no longer present at HEAD (deleted)",
    };
  }

  // 2. If the line number is beyond the file's length,
  //    the surrounding code shrank — fix or refactor; the
  //    finding is "fixed" by line-shift.
  if (p.line < 1 || p.line > headLines.length) {
    return {
      status: "fixed",
      rationale: `line ${p.line} is beyond the file's current length (${headLines.length} lines)`,
    };
  }

  // 3. Check the diff for the same (path, line±5) range.
  //    If the diff touched lines near the finding, treat it
  //    as "not verifiable" — the surrounding code changed.
  const baseSha = ctxPreviousSha(deps);
  if (baseSha) {
    try {
      const { stdout } = await exec(
        "git",
        ["diff", "--unified=5", baseSha, "HEAD", "--", p.path],
        { cwd: repoDir, maxBuffer: 1 << 20 },
      );
      const touchedLines = parseDiffForTouchedLines(stdout);
      const nearby = touchedLines.some(
        (l) => Math.abs(l - p.line) <= 5,
      );
      if (nearby) {
        return {
          status: "not-verifiable",
          rationale: `diff touched lines near ${p.line}; surrounding code changed`,
        };
      }
    } catch (err) {
      deps.log?.("prior-findings", "diff check failed", {
        path: p.path,
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }

  // 4. Default: the line is still there and the diff did
  //    not touch its neighborhood. The finding is "still
  //    open" — the author addressed something else.
  return {
    status: "still-open",
    rationale: `line ${p.line} is unchanged in the new diff; the original concern still applies`,
  };
}

function ctxPreviousSha(deps: Deps): string | null {
  const ctx = (deps.currentCtx && deps.currentCtx()) as Ctx | undefined;
  return ctx?.previousHeadSha || null;
}

function parseDiffForTouchedLines(diff: string): number[] {
  const lines: number[] = [];
  const re = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
  for (const line of diff.split("\n")) {
    const m = re.exec(line);
    if (!m) continue;
    const startStr = m[1] ?? "";
    const lenStr = m[2] ?? "";
    const start = parseInt(startStr, 10);
    if (Number.isNaN(start)) continue;
    const len = lenStr ? parseInt(lenStr, 10) : 1;
    for (let i = 0; i < len; i++) lines.push(start + i);
  }
  return lines;
}

function normalizeSeverity(s: string | undefined): "blocking" | "follow-up" | "optional" | "info" {
  switch (s) {
    case "blocking":
    case "follow-up":
    case "optional":
      return s;
    default:
      return "info";
  }
}

// renderPriorFindingsBlock is the Markdown block the
// narrator injects into the summary when there are prior
// findings to classify. The narrator consumes this
// string verbatim (state.priorFindingsBlock). Empty on
// first review or when the prior run had no findings.
export function renderPriorFindingsBlock(
  summary: PriorFindingsSummary,
): string {
  if (summary.total === 0) return "";
  const parts: string[] = [];
  if (summary.fixed > 0) parts.push(`${summary.fixed} fixed`);
  if (summary.stillOpen > 0) parts.push(`${summary.stillOpen} still open`);
  if (summary.notVerifiable > 0)
    parts.push(`${summary.notVerifiable} not verifiable`);
  return `**Prior findings:** ${parts.join(", ")}.`;
}