// The ReviewBench findings file (BOOP-384).
//
// ReviewBench states the shape twice, and this module implements the
// stricter statement:
//
//   - AGENT_CONTRACT.md ("What you must write") — what the bench
//     container writes to $RB_OUT; `scripts/try-agent.sh` checks a
//     subset of it as the container path's acceptance check.
//   - docs/JUDGING_INPUT.md — what the judge's strict validation
//     enforces when findings skip the container and go straight to
//     the judge. It adds the full PR-identity rules: `pr.repo` is
//     the upstream repository URL, and `pr.pr_number`, `pr.base`
//     and `pr.head` must identify the same pull request and commits
//     as `corpus/manifest.json`.
//
// The mapping is one-directional and total over the narrator's
// inline comments: each anchored inline becomes one finding row
// (file, line range, message). The serializer NEVER invents an
// anchor — an inline the anchor resolver folded to the line-0
// sentinel (BOOP-438) has no line at `pr.head` by definition, so it
// is not serialized; the caller counts it separately. That is the
// same rule `postInlineComments` posts under, applied to the file
// instead of GitHub.
//
// BOOP-465 (the bench emission profile) extends the mapping with the
// post-kill-filter kept-finding pool. When the caller passes it, the
// serializer measures where every pool row ended up (the funnel) and,
// under `mergePool`, appends the rows the inlines do not already
// cover — a finding the narrator folded into the summary or left
// unanchored still reaches the judge. The pool never bends the
// inline rules: a kept finding is deduped against the inlines by the
// (normalized path, start line) key or by its narrator tag — the
// severity-relative position `narratorTagIndex` mints, corroborated
// by the inline anchoring in the finding's file (a finding's own `id`
// is internal bookkeeping the narrator never sees) — the inline's
// message wins where both exist, and the row counts once. A pool row
// with no resolvable anchor is counted and never serialized — no
// guessed lines, unchanged rule.
//
// Pure module: no fs, no env, no clock. `src/bench-adapter.ts` does
// the I/O around it, and `scripts/bench-local.ts` re-validates the
// written files with the same validator the container path runs.

import type { Finding, InlineComment } from "./types.ts";
import { parseNarratorTag, narratorTagIndex } from "./lib/summary_reconcile.ts";
import { stripTrailingChars } from "./lib/strings.ts";

// --- shapes ---------------------------------------------------------------

/** The PR identity the contract requires on every findings file. */
export type BenchPrIdentity = {
  /** The upstream GitHub repository URL (`https://github.com/<nwo>`). */
  repo: string;
  prNumber: number;
  /** The base commit, as the corpus manifest records it (40 hex chars). */
  base: string;
  /** The head commit. Must equal `RB_HEAD` — a mismatch fails the PR. */
  head: string;
};

/** One finding row in the contract's shape. */
export type BenchFinding = {
  file: string;
  start_line: number;
  end_line: number;
  message: string;
  producer: string;
};

/** The PR identity block exactly as the contract spells it on the wire. */
export type BenchPrWire = {
  repo: string;
  pr_number: number;
  base: string;
  head: string;
};

/**
 * BenchUsage is the findings file's usage block: the numbers the judge
 * reads (docs/JUDGING_INPUT.md). The contract names six fields, and the
 * judge's own validator accepts exactly those six; every one of them is
 * optional and non-negative. The adapter reports the run's wall clock and
 * the run's token spend, so a bench run's cost is readable from the
 * artifact the run already writes — the baseline run recorded wall time
 * only, and its cost column read "not recorded" forever.
 */
export type BenchUsage = {
  time_in_ms?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  cost_usd?: number;
};

/** The whole findings file, as it lands at $RB_OUT. */
export type BenchFindingsFile = {
  pr: BenchPrWire;
  agent: string;
  findings: BenchFinding[];
  /** Optional, non-negative. The adapter reports the run's wall clock. */
  usage?: BenchUsage;
};

// --- serialization ---------------------------------------------------------

/**
 * normalizeBenchPath makes a repo-relative, forward-slash path that
 * satisfies the contract's path rule (no leading `./` or `/`).
 * Returns null when nothing usable remains.
 */
export function normalizeBenchPath(rawPath: string | undefined): string | null {
  if (typeof rawPath !== "string") return null;
  let p = rawPath.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  while (p.startsWith("/")) p = p.slice(1);
  p = p.replace(/\/{2,}/g, "/");
  p = stripTrailingChars(p, "/");
  if (!p || p === "." || p === "..") return null;
  return p;
}

// parseNarratorTag reads the inline's narratorId for the pool dedupe
// (BOOP-465); the findings file itself still carries no ids — the
// contract does not want one, and the narratorId stays presentation
// bookkeeping for the GitHub comment badge.

export type BenchSerializeInput = {
  identity: BenchPrIdentity;
  agent: string;
  /** The narrator's inline comments, as the review stage left them. */
  inlineComments: ReadonlyArray<InlineComment>;
  /**
   * BOOP-465: the post-kill-filter kept-finding pool (`state.findings`,
   * posted=true). Passing it measures the pool funnel under every
   * emission profile; `mergePool` decides whether its rows reach the
   * file. Optional — the pre-BOOP-465 call shape serializes inlines
   * only and reports an all-zero funnel.
   */
  keptFindings?: ReadonlyArray<Finding>;
  /**
   * BOOP-465: append the pool's anchored, undeduped rows to the file
   * (the `full` emission profile). Without it the pool is measured,
   * never serialized — the comparison profile's file stays
   * byte-identical to the inline-only shape.
   */
  mergePool?: boolean;
  /**
   * BOOP-465: verifies a pool row's anchor exists at `pr.head` — the
   * adapter supplies it from the checkout (the path must exist and the
   * line must fall inside the file). A row that fails is counted, not
   * serialized: a beyond-EOF or missing-file anchor is exactly the
   * invented-anchor class the line-0 rule exists for. Absent (tests,
   * the legacy call shape) every well-formed anchor is treated as
   * resolvable; the adapter always supplies it in production.
   */
  anchorResolvesAtHead?: (path: string, line: number) => boolean;
  /** Wall clock of the adapter run, when the caller measured one. */
  timeInMs?: number;
  /**
   * The run's token spend, when the caller measured one. Every field is
   * optional: a field the caller did not measure is left out of the
   * usage block rather than written as zero — a zero reads as "the run
   * spent nothing", which is a different claim from "the run did not
   * report it".
   */
  tokenUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
    costUsd?: number;
  };
};

/**
 * BenchPoolFunnel is where every kept-finding pool row ended up
 * (BOOP-465). Measured the same under every emission profile —
 * `mergePool` gates only the rows, never the measurement — so a
 * comparison run's funnel shows what the inline-only shape dropped.
 * The arithmetic closes: kept = nonIssues + unanchoredKept +
 * unserializedKept + keptWithAnchor, and keptWithAnchor is
 * dedupedAgainstInline plus the rows mergePool did not emit.
 */
export type BenchPoolFunnel = {
  /** Pool rows received (post-kill-filter, posted=true). */
  kept: number;
  /** Verified non-issues (BOOP-360) — counted, never serialized: the pipeline itself verified these are not defects. */
  nonIssues: number;
  /** Pool rows with no resolvable anchor — no path, no integer line > 0, or the anchor unresolvable against the checkout at `pr.head` (when the caller supplies `anchorResolvesAtHead`) — counted, never serialized, no line guessed. */
  unanchoredKept: number;
  /** Pool rows with an anchor but no usable message — counted, never serialized. */
  unserializedKept: number;
  /** Pool rows with a resolvable anchor and a message — the emission candidates. */
  keptWithAnchor: number;
  /** Anchored pool rows already covered by an inline — by the same (path, start line) key, or the finding's narrator tag (the reconciler's severity-relative position) with the inline anchored in the finding's file; the inline's message wins, the row counts once. */
  dedupedAgainstInline: number;
  /** Anchored, undeduped pool rows appended to the file (always 0 when mergePool is off). */
  mergedFromPool: number;
};

export type BenchSerializeResult = {
  file: BenchFindingsFile;
  /** Inlines dropped because they carried no usable anchor or message. */
  skipped: number;
  /** The kept pool's funnel; every count is 0 when no pool was passed. */
  pool: BenchPoolFunnel;
};

/**
 * serializeBenchFindings maps the narrator's inline comments onto the
 * findings file's shape. For an inline row, `line` is the resolved
 * post-diff line the anchor resolver produced, so `start_line` is
 * exact at `pr.head`; `end_line` is the snippet window's last line
 * when the resolver gave one wider than the start, else the same line
 * (a single-line finding, the contract's default).
 *
 * A merged pool row anchors where the expert put it: the expert's own
 * post-diff `path:line` — the expert reviewed the checkout at
 * `pr.head`, and that is the same anchor the durable-review failure
 * path posts inline comments under. It is never re-resolved (a
 * Finding carries no `existing_code` snippet to resolve) and never
 * written without one: no path, no integer line > 0 — or an anchor
 * the caller's `anchorResolvesAtHead` probe refutes (missing file,
 * line beyond EOF) — and the row is counted, not serialized (the
 * line-0 rule, unchanged — BOOP-438).
 *
 * BOOP-465: when the caller passes the post-kill-filter kept pool,
 * `mergeKeptPool` measures it and — under `mergePool` — appends the
 * rows the inlines do not already cover, after every inline row
 * (inline rows keep their order; the file is byte-identical to the
 * inline-only shape whenever no pool merges). Coverage is the same
 * (path, start line) key — exact agreement only — or the finding's
 * narrator tag (the reconciler's severity-relative position, minted
 * by `narratorTagIndex`; a finding's own `id` is internal bookkeeping
 * the narrator never sees) **with the inline anchored in the finding's
 * file**. The tag signal is what covers a resolver-corrected inline
 * whose line no longer matches the stale anchor — the key cannot, by
 * construction, match across that drift. A hallucinated or misassigned
 * tag never suppresses the pool row it names (wrong-file match ⇒ the
 * row is retained). Either way the inline's message wins; the row
 * counts once.
 */
export function serializeBenchFindings(
  input: BenchSerializeInput,
): BenchSerializeResult {
  const findings: BenchFinding[] = [];
  let skipped = 0;
  // The dedupe evidence the pool rows are measured against, from the
  // rows the inlines actually produced: their (path, start line) keys,
  // and — per canonical narrator tag — the files the inlines carrying
  // that tag anchored in. A skipped inline produced no row and covers
  // nothing (the registration below both skip `continue`s).
  const evidence: InlineDedupeEvidence = {
    anchors: new Map<string, Set<number>>(),
    ids: new Map<string, Set<string>>(),
  };
  for (const inline of input.inlineComments ?? []) {
    if (!inline) continue;
    const file = normalizeBenchPath(inline.path);
    const line = inline.line;
    if (!file || !Number.isInteger(line) || line <= 0) {
      skipped += 1;
      continue;
    }
    const endLine = inline.endLine;
    const start = line;
    const end =
      typeof endLine === "number" && Number.isInteger(endLine) && endLine >= start
        ? endLine
        : start;
    const message = typeof inline.body === "string" ? inline.body.trim() : "";
    if (!message) {
      skipped += 1;
      continue;
    }
    findings.push({ file, start_line: start, end_line: end, message, producer: input.agent });
    let lines = evidence.anchors.get(file);
    if (!lines) {
      lines = new Set<number>();
      evidence.anchors.set(file, lines);
    }
    lines.add(start);
    const inlineId = parseNarratorTag(inline.narratorId);
    if (inlineId) {
      let paths = evidence.ids.get(inlineId);
      if (!paths) {
        paths = new Set<string>();
        evidence.ids.set(inlineId, paths);
      }
      paths.add(file);
    }
  }
  // The pool's narrator tags, minted positionally the way the
  // reconciler numbers the narrator's table (narratorTagIndex): B1 is
  // the first blocking finding in emit order, over an index that skips
  // non-issues and path-less findings — the same numbering the inline
  // tags refer to. Built once; a finding's own `id` never joins here.
  const tagByFinding = input.keptFindings ? narratorTagIndex([...input.keptFindings]) : new Map<Finding, string>();
  const pool = mergeKeptPool(input, findings, evidence, tagByFinding);
  const file: BenchFindingsFile = {
    pr: {
      repo: input.identity.repo,
      pr_number: input.identity.prNumber,
      base: input.identity.base,
      head: input.identity.head,
    },
    agent: input.agent,
    findings,
  };
  if (typeof input.timeInMs === "number" && Number.isFinite(input.timeInMs) && input.timeInMs >= 0) {
    file.usage = { time_in_ms: Math.round(input.timeInMs) };
  }
  // The token spend, when the caller measured one. A field that is
  // missing, not a number, or negative is left out: the usage block
  // reports what the run knows, never a zero standing in for an
  // unmeasured field.
  const tokenUsage = input.tokenUsage;
  if (tokenUsage) {
    const usage = file.usage ?? {};
    const fields: Array<[keyof BenchUsage, number | undefined]> = [
      ["prompt_tokens", tokenUsage.promptTokens],
      ["completion_tokens", tokenUsage.completionTokens],
      ["total_tokens", tokenUsage.totalTokens],
      ["cached_tokens", tokenUsage.cachedTokens],
      ["cost_usd", tokenUsage.costUsd],
    ];
    for (const [key, value] of fields) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        usage[key] = value;
      }
    }
    if (Object.keys(usage).length > 0) file.usage = usage;
  }
  return { file, skipped, pool };
}

/**
 * InlineDedupeEvidence is the coverage evidence the inline rows carry
 * for the pool: their serialized (path, start line) keys, and — per
 * canonical narrator tag — the files the inlines carrying that tag
 * anchored in. One concept, built together in the inline loop.
 */
type InlineDedupeEvidence = {
  anchors: Map<string, Set<number>>;
  ids: Map<string, Set<string>>;
};

/**
 * mergeKeptPool classifies the post-kill-filter pool against the
 * inline rows and, when `mergePool` is on, appends the rows that
 * reach the judge. An anchored kept finding the narrator did not
 * inline becomes one row: message = the finding's body (the expert's
 * "what is wrong and why"), falling back to its title; end_line =
 * start_line, the contract's single-line default — a Finding carries
 * no snippet window, only the expert's own post-diff line, which the
 * caller's `anchorResolvesAtHead` probe (when supplied) must not
 * refute. A row the narrator already inlined is skipped — matched by
 * the same (normalized path, start line) key, or by the finding's
 * narrator tag (the severity-relative position `narratorTagIndex`
 * mints, the numbering the inline tags refer to — a finding's own
 * `id` is internal and never joins) **with the inline anchored in the
 * finding's file**, so `B1` and `B-1` name the same finding even when
 * the resolver corrected the inline's line, while a misassigned tag
 * whose inline anchored elsewhere never suppresses the row it names.
 * The inline's message wins and the row counts once. Nothing is
 * invented: no resolvable anchor or no message and the row is
 * counted, never serialized — the line-0 rule, unchanged (BOOP-438).
 */
function mergeKeptPool(
  input: BenchSerializeInput,
  findings: BenchFinding[],
  evidence: InlineDedupeEvidence,
  tagByFinding: Map<Finding, string>,
): BenchPoolFunnel {
  const funnel: BenchPoolFunnel = {
    kept: 0,
    nonIssues: 0,
    unanchoredKept: 0,
    unserializedKept: 0,
    keptWithAnchor: 0,
    dedupedAgainstInline: 0,
    mergedFromPool: 0,
  };
  const merge = input.mergePool === true;
  for (const f of input.keptFindings ?? []) {
    if (!f) continue;
    funnel.kept += 1;
    // BOOP-360: a verified non-issue is not a finding to flag — the
    // narrator never renders it as one, and a defect row the pipeline
    // itself verified as not-a-defect would be a manufactured false
    // positive in the judge's eyes.
    if (f.kind === "non-issue") {
      funnel.nonIssues += 1;
      continue;
    }
    const file = normalizeBenchPath(f.path);
    const line = f.line;
    if (!file || typeof line !== "number" || !Number.isInteger(line) || line <= 0) {
      funnel.unanchoredKept += 1;
      continue;
    }
    // The anchor must exist at pr.head when the caller can check: a
    // missing file or a line beyond EOF is provably not exact at
    // pr.head — the invented-anchor class the line-0 rule exists for.
    // Fail-closed: an uncheckable anchor is counted, not serialized.
    if (input.anchorResolvesAtHead && !input.anchorResolvesAtHead(file, line)) {
      funnel.unanchoredKept += 1;
      continue;
    }
    const message =
      (typeof f.body === "string" ? f.body.trim() : "") ||
      (typeof f.title === "string" ? f.title.trim() : "");
    if (!message) {
      funnel.unserializedKept += 1;
      continue;
    }
    funnel.keptWithAnchor += 1;
    // Covered by an inline: the same (path, start line) key, or the
    // finding's narrator tag — the severity-relative position the
    // reconciler mints (the numbering the inline tags refer to; a
    // finding's own id is internal bookkeeping that can be arbitrary
    // or stale after rejections, so it never joins here) — but the tag
    // counts as coverage only when the inline anchored in the
    // finding's file. The narrator's tag is its own claim; a
    // misassigned tag must not silently delete the pool row it names,
    // and the anchors are the evidence the tag names this finding.
    // The line may drift — the resolver relocates the snippet within
    // the file — which is exactly the case the tag match exists for
    // (the start-line key cannot match across that drift). A
    // wrong-file match is retained instead: an over-serialized row
    // costs the judge a duplicate, a suppressed row costs the finding.
    const tag = tagByFinding.get(f);
    const coveredByTag = tag ? (evidence.ids.get(tag)?.has(file) ?? false) : false;
    if (coveredByTag || evidence.anchors.get(file)?.has(line)) {
      funnel.dedupedAgainstInline += 1;
      continue;
    }
    if (!merge) continue;
    findings.push({ file, start_line: line, end_line: line, message, producer: input.agent });
    funnel.mergedFromPool += 1;
  }
  return funnel;
}

// --- validation ------------------------------------------------------------

const SHA40_RE = /^[0-9a-f]{40}$/;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/;

// The usage fields the judge accepts (docs/JUDGING_INPUT.md). Anything
// else the file carries is not validated — the judge ignores unknown
// fields, and the runner writes only time_in_ms today.
const USAGE_NUMERIC_FIELDS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "cached_tokens",
  "time_in_ms",
  "cost_usd",
] as const;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * validateBenchFindingsFile checks a parsed findings file against the
 * contract and returns the violations, named after the rule each one
 * breaks so a failure says which rule broke. Empty array = valid.
 *
 * The rules are JUDGING_INPUT.md's field rules — a superset of the
 * container path's acceptance check in try-agent.sh, which never
 * checks `pr.repo` or `pr.base`. A file that passes here passes both.
 */
export function validateBenchFindingsFile(value: unknown): string[] {
  const violations: string[] = [];
  if (!isRecord(value)) return ["root is not an object"];

  const pr = value.pr;
  if (!isRecord(pr)) {
    violations.push("pr is missing or not an object");
  } else {
    if (typeof pr.repo !== "string" || !GITHUB_REPO_RE.test(pr.repo)) {
      violations.push("pr.repo is not an upstream GitHub repository URL");
    }
    const prNumber = pr.pr_number;
    if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
      violations.push("pr.pr_number is not a positive integer");
    }
    if (typeof pr.base !== "string" || !SHA40_RE.test(pr.base)) {
      violations.push("pr.base is not a 40-character hex SHA");
    }
    if (typeof pr.head !== "string" || !SHA40_RE.test(pr.head)) {
      violations.push("pr.head is not a 40-character hex SHA");
    }
  }

  if (typeof value.agent !== "string" || value.agent.trim() === "") {
    violations.push("agent is not a non-empty string");
  }

  const findings = value.findings;
  if (!Array.isArray(findings)) {
    violations.push("findings is not an array");
  } else {
    findings.forEach((f, i) => {
      const at = `findings[${i}]`;
      if (!isRecord(f)) {
        violations.push(`${at} is not an object`);
        return;
      }
      if (typeof f.file !== "string" || f.file === "") {
        violations.push(`${at}.file is not a non-empty string`);
      } else {
        if (f.file.includes("\\")) {
          violations.push(`${at}.file does not use forward slashes`);
        }
        if (f.file.startsWith("./") || f.file.startsWith("/")) {
          violations.push(`${at}.file starts with ./ or /`);
        }
        if (f.file.endsWith("/")) {
          violations.push(`${at}.file ends with /`);
        }
      }
      const startLine = f.start_line;
      const endLineValue = f.end_line;
      if (typeof startLine !== "number" || !Number.isInteger(startLine) || startLine < 1) {
        violations.push(`${at}.start_line is not a positive integer`);
      }
      if (
        typeof endLineValue !== "number" ||
        !Number.isInteger(endLineValue) ||
        endLineValue < 1
      ) {
        violations.push(`${at}.end_line is not a positive integer`);
      } else if (typeof startLine === "number" && endLineValue < startLine) {
        violations.push(`${at}.end_line is before start_line`);
      }
      if (typeof f.message !== "string" || f.message.trim() === "") {
        violations.push(`${at}.message is not a non-empty string`);
      }
      if (typeof f.producer !== "string" || f.producer.trim() === "") {
        violations.push(`${at}.producer is not a non-empty string`);
      }
    });
  }

  const usage = value.usage;
  if (usage !== undefined) {
    if (!isRecord(usage)) {
      violations.push("usage is present but not an object");
    } else {
      for (const key of USAGE_NUMERIC_FIELDS) {
        const v = usage[key];
        if (v === undefined) continue;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          violations.push(`usage.${key} is not a non-negative number`);
        }
      }
    }
  }

  return violations;
}

// --- the on-disk file name ---------------------------------------------------

/**
 * findingsKey names a findings file the way the benchmark's own
 * tooling does (`scripts/try-agent.sh`): `<nwo with / as _>_<pr>-<head8>`,
 * so a findings file this runner writes and one the harness writes for
 * the same PR land under the same name and downstream scoring reads
 * either.
 */
export function findingsKey(nwo: string, prNumber: number | string, head: string): string {
  const slug = nwo.replace(/\//g, "_");
  return `${slug}_${prNumber}-${head.slice(0, 8)}`;
}
