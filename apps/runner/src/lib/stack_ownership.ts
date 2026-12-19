// #1366: stack ownership attribution — maps candidate finding lines to
// the owning PR in a stacked PR chain using `git blame --line-porcelain`
// mapped onto each stack member's commit range.
//
// Asymmetric rule:
//   1. A line this PR's own anchoring diff changed is inline-eligible
//      whatever blame says. Cheap self-check: if blame maps an
//      anchoring-diff line to an ancestor member's commit, the map is
//      wrong, not the finding — log the mismatch and keep the finding
//      on this PR.
//   2. Only a POSITIVELY identified ancestor member (blame SHA falls
//      inside that member's `<baseCommit>..<headSha>` commit set and is
//      not a shallow boundary commit) moves a finding off this PR
//      (`stackOrigin.kind === "ancestor"`).
//   3. An unknown owner (line outside this PR's anchoring diff whose
//      blame commit cannot be positively mapped to an ancestor member)
//      never claims an ancestor PR; it stamps `stackOrigin.kind ===
//      "unknown"` so the anchor resolver refuses `lineGuessed` and folds
//      the finding to a summary row.

import type { ExecFileLike, Finding, LogFn, StackOrigin } from "../types.ts";
import type { DiffScope, StackScope, StackScopeMember } from "./diff_scope.ts";
import { changedLineRanges, type ChangedLineRange } from "./git.ts";
import { assertSafeSha } from "./security.ts";

const BLAME_TIMEOUT_MS = 30_000;
const BLAME_MAX_BUFFER = 8 * 1024 * 1024;
const REV_LIST_MAX_COMMITS = 2_000;

export type BlameLineEntry = {
  sha: string;
  boundary: boolean;
};

export type SelfCheckMismatch = {
  findingId: string;
  path: string;
  line: number;
  blameSha: string;
  claimedAncestorPr: number;
};

export type StackOwnershipResult = {
  findings: Finding[];
  attributedToAncestor: number;
  unknownOwner: number;
  selfCheckMismatches: SelfCheckMismatch[];
};

// `git blame --line-porcelain` always emits a full 40-char (SHA-1) or 64-char
// (SHA-256) object ID on each hunk header line.
const BLAME_HEADER_RE = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)(?: \d+)?$/;

/**
 * parseBlameLinePorcelain parses `git blame --line-porcelain` output into
 * a map from 1-based final line number to `{ sha, boundary }`.
 */
export function parseBlameLinePorcelain(stdout: string): Map<number, BlameLineEntry> {
  const result = new Map<number, BlameLineEntry>();
  if (!stdout) return result;
  const lines = stdout.split("\n");
  let currentSha: string | null = null;
  let currentLine = 0;
  let isBoundary = false;

  for (const raw of lines) {
    if (currentSha === null) {
      const m = BLAME_HEADER_RE.exec(raw);
      if (m) {
        currentSha = m[1]!;
        currentLine = Number(m[2]);
        isBoundary = false;
      }
      continue;
    }
    if (raw.startsWith("\t")) {
      if (currentLine > 0) {
        result.set(currentLine, { sha: currentSha, boundary: isBoundary });
      }
      currentSha = null;
      currentLine = 0;
      isBoundary = false;
      continue;
    }
    if (raw === "boundary") {
      isBoundary = true;
    }
  }
  return result;
}

/**
 * isLineInRanges reports whether a 1-based line number falls inside any
 * `[start, end]` range in `ranges`.
 */
export function isLineInRanges(
  line: number,
  ranges: readonly ChangedLineRange[] | undefined,
): boolean {
  if (!ranges || ranges.length === 0 || !Number.isInteger(line) || line < 1) {
    return false;
  }
  for (const r of ranges) {
    if (line >= r.start && line <= r.end) return true;
  }
  return false;
}

export type LineOwnershipDecision =
  | { owner: "current-pr"; selfCheckMismatch?: { blameSha: string; claimedAncestorPr: number } }
  | { owner: "ancestor"; origin: StackOrigin }
  | { owner: "unknown"; origin: StackOrigin };

/**
 * resolveLineOwnership applies the asymmetric #1366 ownership rule for a
 * single `(path, line)` coordinate given:
 *   - this PR's anchoring diff changed line ranges for `path`
 *   - parsed `git blame --line-porcelain` for `path` (or null if blame failed)
 *   - commit-SHA-to-ancestor-member map built from each member's commit range
 */
export function resolveLineOwnership(params: {
  line: number;
  anchoringRanges: readonly ChangedLineRange[] | undefined;
  blameByLine: ReadonlyMap<number, BlameLineEntry> | null;
  commitToMember: ReadonlyMap<string, StackScopeMember>;
}): LineOwnershipDecision {
  const { line, anchoringRanges, blameByLine, commitToMember } = params;
  const blame = blameByLine?.get(line);
  const blamedAncestor =
    blame && !blame.boundary ? commitToMember.get(blame.sha) : undefined;

  // Rule 1: A line this PR's own anchoring diff changed is inline-eligible
  // whatever blame says. Cheap self-check: if blame says "ancestor" for a
  // line the anchoring diff changed, the map is wrong, not the finding.
  if (isLineInRanges(line, anchoringRanges)) {
    return {
      owner: "current-pr",
      ...(blamedAncestor && blame
        ? {
            selfCheckMismatch: {
              blameSha: blame.sha,
              claimedAncestorPr: blamedAncestor.prNumber,
            },
          }
        : {}),
    };
  }

  // Rule 2: Only a POSITIVELY identified ancestor moves a finding off this PR.
  if (blamedAncestor && blame) {
    return {
      owner: "ancestor",
      origin: {
        kind: "ancestor",
        prNumber: blamedAncestor.prNumber,
        headRef: blamedAncestor.headRef,
        ...(blamedAncestor.title ? { title: blamedAncestor.title } : {}),
        commitSha: blame.sha,
      },
    };
  }

  // Rule 3: Unknown owner — fold to a summary row, never claim an ancestor PR.
  const reason = !blameByLine
    ? "blame unavailable"
    : !blame
      ? "line not present in blame output"
      : blame.boundary
        ? "shallow boundary commit"
        : "commit outside verified ancestor member ranges";
  return {
    owner: "unknown",
    origin: {
      kind: "unknown",
      ...(blame?.sha ? { commitSha: blame.sha } : {}),
      reason,
    },
  };
}

/**
 * ancestorAttributedFindings is the single predicate for findings
 * positively attributed to an earlier stack PR (#1366).
 */
export function ancestorAttributedFindings(
  findings: Finding[] | undefined,
): Finding[] {
  const out: Finding[] = [];
  for (const f of findings || []) {
    if (f?.stackOrigin?.kind === "ancestor" && typeof f.stackOrigin.prNumber === "number") {
      out.push(f);
    }
  }
  return out;
}

/**
 * ancestorAttributedIds returns the canonical finding IDs positively
 * attributed to an earlier stack PR, used by summary/inlines filters so
 * both stages agree on which findings post no inline comment.
 */
export function ancestorAttributedIds(
  findings: Finding[] | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const f of ancestorAttributedFindings(findings)) {
    if (f.id) ids.add(f.id);
  }
  return ids;
}

// --- Git helpers ---------------------------------------------------------

async function readMemberCommits(
  execFile: ExecFileLike,
  repoDir: string,
  member: StackScopeMember,
): Promise<string[]> {
  try {
    const baseSha = assertSafeSha("member baseCommit", member.baseCommit);
    const headSha = assertSafeSha("member headSha", member.headSha);
    const res = await execFile(
      "git",
      ["rev-list", `--max-count=${REV_LIST_MAX_COMMITS}`, `${baseSha}..${headSha}`],
      { cwd: repoDir, timeout: BLAME_TIMEOUT_MS, maxBuffer: BLAME_MAX_BUFFER },
    );
    if (typeof res?.exitCode === "number" && res.exitCode !== 0) return [];
    return String(res?.stdout ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(s));
  } catch {
    return [];
  }
}

export async function buildMemberCommitMap(
  execFile: ExecFileLike,
  repoDir: string,
  stack: StackScope,
): Promise<Map<string, StackScopeMember>> {
  const map = new Map<string, StackScopeMember>();
  // Walk bottom-to-top so each commit maps to the earliest ancestor PR
  // that introduced it.
  for (const member of stack.members) {
    const commits = await readMemberCommits(execFile, repoDir, member);
    for (const sha of commits) {
      if (!map.has(sha)) {
        map.set(sha, member);
      }
    }
  }
  return map;
}

async function blameFileAtHead(
  execFile: ExecFileLike,
  repoDir: string,
  headSha: string,
  filePath: string,
): Promise<Map<number, BlameLineEntry> | null> {
  if (!filePath || filePath.startsWith("-") || filePath.includes("\0")) {
    return null;
  }
  try {
    const safeHead = assertSafeSha("PR_HEAD_SHA", headSha);
    const res = await execFile(
      "git",
      ["blame", "--line-porcelain", safeHead, "--", filePath],
      { cwd: repoDir, timeout: BLAME_TIMEOUT_MS, maxBuffer: BLAME_MAX_BUFFER },
    );
    if (typeof res?.exitCode === "number" && res.exitCode !== 0) {
      return null;
    }
    return parseBlameLinePorcelain(String(res?.stdout ?? ""));
  } catch {
    return null;
  }
}

/**
 * attributeStackOwnership stamps `stackOrigin` onto findings whose lines
 * fall outside this PR's anchoring diff under a verified `StackScope`.
 *
 * Fail-soft: never throws. Findings already stamped `preExisting: true`
 * (unchanged before the stack) or `kind: "non-issue"` are left untouched.
 * Lines changed by this PR's anchoring diff stay on this PR regardless of
 * what blame reports (with the cheap self-check logged on mismatch).
 */
export async function attributeStackOwnership(
  findings: Finding[],
  opts: {
    scope: DiffScope | null | undefined;
    headSha: string;
    repoDir: string;
    execFile: ExecFileLike;
    log?: LogFn;
    errlog?: LogFn;
  },
): Promise<StackOwnershipResult> {
  const { scope, headSha, repoDir, execFile, log, errlog } = opts;
  const stack = scope?.stack;
  if (!stack || stack.members.length === 0 || !findings || findings.length === 0) {
    return {
      findings: findings || [],
      attributedToAncestor: 0,
      unknownOwner: 0,
      selfCheckMismatches: [],
    };
  }

  let anchoringRangesByPath: Map<string, ChangedLineRange[]>;
  let commitToMember: Map<string, StackScopeMember>;
  try {
    anchoringRangesByPath = await changedLineRanges(execFile, repoDir, scope.range);
    commitToMember = await buildMemberCommitMap(execFile, repoDir, stack);
  } catch (err) {
    errlog?.("stack-ownership", "failed to prepare stack ownership maps; findings unchanged", {
      err: String(err instanceof Error ? err.message : err),
    });
    return {
      findings,
      attributedToAncestor: 0,
      unknownOwner: 0,
      selfCheckMismatches: [],
    };
  }

  // Memoize `git blame --line-porcelain` per path.
  const blameCache = new Map<string, Map<number, BlameLineEntry> | null>();
  const getBlame = async (filePath: string): Promise<Map<number, BlameLineEntry> | null> => {
    if (blameCache.has(filePath)) return blameCache.get(filePath) ?? null;
    const parsed = await blameFileAtHead(execFile, repoDir, headSha, filePath);
    blameCache.set(filePath, parsed);
    return parsed;
  };

  const out: Finding[] = [];
  let attributedToAncestor = 0;
  let unknownOwner = 0;
  const selfCheckMismatches: SelfCheckMismatch[] = [];

  for (const f of findings) {
    if (
      !f ||
      f.kind === "non-issue" ||
      f.preExisting === true ||
      f.stackOrigin ||
      !f.path ||
      !Number.isInteger(f.line) ||
      (f.line as number) < 1
    ) {
      out.push(f);
      continue;
    }

    const filePath = f.path;
    const line = f.line as number;
    const anchoringRanges = anchoringRangesByPath.get(filePath);
    const blameByLine = await getBlame(filePath);

    const decision = resolveLineOwnership({
      line,
      anchoringRanges,
      blameByLine,
      commitToMember,
    });

    if (decision.owner === "current-pr") {
      if (decision.selfCheckMismatch) {
        selfCheckMismatches.push({
          findingId: f.id,
          path: filePath,
          line,
          blameSha: decision.selfCheckMismatch.blameSha,
          claimedAncestorPr: decision.selfCheckMismatch.claimedAncestorPr,
        });
        errlog?.(
          "stack-ownership",
          "self-check mismatch: blame attributed an anchoring-diff line to an ancestor; keeping finding on this PR",
          {
            id: f.id,
            path: filePath,
            line,
            blameSha: decision.selfCheckMismatch.blameSha.slice(0, 12),
            claimedAncestorPr: decision.selfCheckMismatch.claimedAncestorPr,
          },
        );
      }
      out.push(f);
      continue;
    }

    if (decision.owner === "ancestor") {
      attributedToAncestor += 1;
      out.push({ ...f, stackOrigin: decision.origin });
      continue;
    }

    unknownOwner += 1;
    out.push({ ...f, stackOrigin: decision.origin });
  }

  if (attributedToAncestor > 0 || unknownOwner > 0 || selfCheckMismatches.length > 0) {
    log?.("stack-ownership", "attributed stack finding ownership", {
      attributedToAncestor,
      unknownOwner,
      selfCheckMismatches: selfCheckMismatches.length,
    });
  }

  return {
    findings: out,
    attributedToAncestor,
    unknownOwner,
    selfCheckMismatches,
  };
}
