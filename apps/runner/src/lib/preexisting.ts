// The pre-existing gate (BOOP-471): a mechanical sub-stage beside the
// kill filter, on the ADR-RETRO-C-02 pattern — no lens file, no skill
// catalog change, no LLM call.
//
// Why: the 20261102-150555 bench retro (§4.7) found that the run's
// matched false positives were security findings about PRE-EXISTING
// behavior — symlink canonicalization on extraction, ReDoS behind an
// input cap, a symlinked media root. The flagged code exists at the
// base commit; the PR only touches nearby lines. This gate is the
// "is the flagged code unchanged at base?" check the retro's
// improvement plan ordered (P2-9).
//
// The signal is mechanical and approximate, and the approximation is
// stated where the gate is documented (docs/runner.md): the flagged
// lines' content — the window around the finding's anchor in the file
// at HEAD — is matched, whitespace- and diff-marker-normalized, against
// the file's content at the base commit (`git show <base>:<path>`).
// Every flagged line present at base → the finding targets
// pre-existing code. Anything else — a line the diff introduced or
// modified, a file the PR created, a read failure — leaves the finding
// untouched. The match reuses line_anchor's matcher (the same one the
// inline anchor resolver and the BOOP-381 re-anchor use), so the
// pipeline keeps one notion of "the code is unchanged".
//
// What the gate knows, and the one thing it must not claim: the flagged
// code is unchanged at the base commit. It cannot tell a pre-existing
// defect from one the PR exacerbates (PR #832's golden-miss analysis
// counts 14 `exacerbated-by-pr` golden TPs), so the label and the
// summary section state only the mechanism's fact — unchanged at base —
// and never a causal claim about the PR.
//
// The demotion is presentational, and it is never silent. A demoted
// finding:
//   - stays a kept finding, stamped `preExisting: true` + a reason
//     that names the base evidence (BOOP-471's "never silently
//     reclassify" — the maintainer's 2026-11-03 decision);
//   - is moved by the summary stage out of the Findings table into the
//     labeled "Pre-existing code" section (appended after the STE
//     polisher, so the label survives every path);
//   - does not post an inline comment (the inlines stage filters the
//     posted set; the review keeps the comment, so the benchmark's
//     serialization-as-usual still carries the finding — the bench
//     path is untouched by this change);
//   - rides the artifacts with the stamp (findings.json serializes
//     Finding verbatim).
//
// Fail-soft by contract: any read failure leaves the finding alone, a
// missing file at base is itself the "new at base" answer, and the
// stage never throws — one bad lookup must never erase a review.

import { matchFileContent, splitAndNormalizeAnchor } from "./line_anchor.ts";
import type { Finding } from "../types.ts";

// The flagged window is the ±2-line window around the finding's anchor
// (5 lines maximum). The window, not the single line, is what "the
// flagged code" means: a one-line match would demote findings anchored
// on boilerplate (`}`), and a much wider window would demand an
// implausibly large unchanged block. It is the same ±5-window spirit
// the prior-findings classifier uses (BOOP-67), tightened to the
// anchor's own neighborhood.
export const PREEXISTING_WINDOW_RADIUS = 2;

// The window must carry at least this much normalized content before
// the gate will match it. Near a file's edge (the window clamps to as
// few as one line) or around blank lines (blanks are dropped), the
// window can shrink to a `}`-shaped neighborhood that matches ANYWHERE
// in the base file — a match that would demote a finding sitting on a
// line the diff changed. Below the floor the window cannot identify a
// location, so the finding is unevaluable and stays untouched (the
// conservative direction: doubt keeps). ~20 characters is roughly one
// non-trivial code line plus change; a real flagged neighborhood
// carries far more.
export const PREEXISTING_MIN_WINDOW_CHARS = 20;

/**
 * anchorWindowTargets extracts the finding's flagged lines from the
 * file at HEAD: the ±radius window around the anchor, each line
 * whitespace- and diff-marker-normalized (line_anchor's shared
 * normalizer), blank lines dropped. Returns null when the anchor says
 * nothing this gate can evaluate — the line is outside the file, the
 * window holds no content, or the window's content is under
 * PREEXISTING_MIN_WINDOW_CHARS (a `}`-shaped neighborhood near a file
 * edge or between blanks matches anywhere in the base file, so it can
 * never demote) — and the caller keeps the finding.
 */
export function anchorWindowTargets(headText: string, line: number): string[] | null {
  if (!Number.isInteger(line) || line < 1) return null;
  const lines = headText.split("\n");
  if (line > lines.length) return null;
  const start = Math.max(1, line - PREEXISTING_WINDOW_RADIUS);
  const end = Math.min(lines.length, line + PREEXISTING_WINDOW_RADIUS);
  const targets = splitAndNormalizeAnchor(lines.slice(start - 1, end).join("\n"));
  if (targets.length === 0) return null;
  const chars = targets.reduce((n, t) => n + t.length, 0);
  return chars >= PREEXISTING_MIN_WINDOW_CHARS ? targets : null;
}

/**
 * stampedWithIdFindings is the ONE definition of "stamped" — the
 * pre-existing gate's summary-stage surgery (row drop + section list)
 * and the inlines stage's posted-set filter both derive from it, so
 * the two stages cannot disagree about which findings were demoted
 * because one copy drifted. The name carries the id requirement: a
 * finding counts as stamped for the demotion only when it carries BOTH
 * the stamp and the id the row surgery and the withhold filter join
 * on.
 *
 * The id requirement is load-bearing and stated here because this is
 * where the two consumers meet: the only production writer of the
 * stamp is `gatePreExistingFindings`, and it refuses to evaluate an
 * id-less finding (`checkable` requires `f.id`), so a stamped finding
 * always carries its id. The invariant holds at EVERY writer of
 * `state.findings`, not just the gate: the expert parser mints
 * `${name}-${i}` when the model gives no id,
 * static-analysis mints `static-<tool>-<path>:<line>:<code>`,
 * obligations mint `OBL-N`, and the trap pass mints `TRAP-N` — so an
 * id-less finding cannot reach the kept list through the runner's own
 * code, and the gate itself watches for one on every run. A
 * hypothetical future writer that stamps without an id is deliberately
 * invisible to BOTH consumers — the finding keeps its table row AND
 * posts its inline — rather than rendering in the pre-existing section
 * while its inline posts (the two-stages-disagree drift this
 * consolidation closes). The test fixtures that stamp by hand (the
 * executor and summary tests) carry ids, so they exercise the
 * production predicate.
 */
export function stampedWithIdFindings(
  findings: Finding[] | undefined,
): Finding[] {
  const out: Finding[] = [];
  for (const f of findings || []) {
    if (f?.id && f.preExisting === true) out.push(f);
  }
  return out;
}

/**
 * preExistingStampedIds is the stamped set, derived from the one
 * predicate above.
 */
export function preExistingStampedIds(
  findings: Finding[] | undefined,
): ReadonlySet<string> {
  return new Set(stampedWithIdFindings(findings).map((f) => f.id));
}

// The two complements of the named predicates above, named so no side
// of the id invariant is an inline filter: the stamped-but-id-less
// half is what the two post stages log, and the any-id-less half is
// what the gate's broader writer-invariant watch reports.
function stampedIdlessFindings(
  findings: Finding[] | undefined,
): Finding[] {
  return (findings || []).filter((f) => f?.preExisting === true && !f?.id);
}

function findingsWithoutIds(
  findings: Finding[] | undefined,
): Finding[] {
  return (findings || []).filter((f) => f && !f.id);
}

/**
 * The two id invariants the pre-existing gate touches, as one scope
 * union: the values name their FILTERS, not their input set — a scope
 * named for its input set ("every kept finding") once read as if the
 * log fired for all of them, while the filter reports only the id-less
 * ones, so the narrowing is documented here, per member, beside the
 * log signal the member maps to:
 *
 *   - `stamped-idless` — the filter is stampedIdlessFindings: findings
 *     carrying the stamp without an id. That is the id requirement the
 *     demotion joins on; such a finding is invisible to both post
 *     stages (the finding keeps its row and posts its inline, the
 *     pre-BOOP-471 behavior, fail open). The summary and inlines
 *     stages report it beside their stamped-predicate reads. Log
 *     signal: `stamped-id`.
 *   - `any-idless` — the filter is findingsWithoutIds: any kept
 *     finding without an id, stamped or not. That is the broader
 *     writer invariant: every writer mints an id (the expert parser
 *     `${name}-${i}`, static-analysis `static-*`, obligations
 *     `OBL-N`, traps `TRAP-N`), so a break means a writer regressed.
 *     The gate — the one stage every kept finding passes through —
 *     reports a break here, fail-open, before any early return. Log
 *     signal: `writer-invariant`.
 *
 * The signal vocabulary is the log's, not the scope's: the values are
 * what the run log, the tests, and the thread's adjudications already
 * grep, so the mapping above is stated once here (beside the scope
 * names) and once in the switch's cases — never a third time.
 */
export type IdlessReportScope = "stamped-idless" | "any-idless";

/**
 * reportIdlessFindings is the one log spine for the two id invariants
 * the pre-existing gate touches. One wrapper owns the message shape
 * and the extra fields, so the three call sites cannot drift, and the
 * options object names every argument — a swapped call writes the
 * wrong key, not the wrong text.
 *
 * The scope values name their filters, not their input set; the
 * narrowing, the predicate, and the log signal each member maps to are
 * documented on IdlessReportScope. The wrapper feeds no demotion and
 * no rendering.
 */
export function reportIdlessFindings(input: {
  errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  stage: string;
  scope: IdlessReportScope;
  consequence: string;
  findings: Finding[] | undefined;
}): void {
  // One case per scope member, ending in the exhaustive check: a new
  // member on IdlessReportScope without a mapping here fails the
  // compile, instead of silently taking another branch at runtime. The
  // signal is assigned in the same case as the predicate it came from,
  // so a reader grepping from a call site finds both together.
  let idless: Finding[];
  let signal: "stamped-id" | "writer-invariant";
  let spine: string;
  switch (input.scope) {
    case "any-idless":
      // The writer invariant: every kept finding must carry an id.
      idless = findingsWithoutIds(input.findings);
      signal = "writer-invariant";
      spine = "a finding arrived without an id";
      break;
    case "stamped-idless":
      // The demotion invariant: a stamped finding must carry the id
      // its row surgery and withhold filter join on.
      idless = stampedIdlessFindings(input.findings);
      signal = "stamped-id";
      spine = "a pre-existing-stamped finding carries no id";
      break;
    default: {
      const exhaustive: never = input.scope;
      throw new Error(
        `reportIdlessFindings: unknown scope ${String(exhaustive)}`,
      );
    }
  }
  if (idless.length === 0) return;
  input.errlog(input.stage, `${spine}; ${input.consequence}`, {
    signal,
    paths: idless.map((f) => f.path),
    count: idless.length,
  });
}

/**
 * isPreExistingInBase answers "is the flagged code present at base?"
 * for one finding: its window targets must match a contiguous run in
 * the base-side file text (matchFileContent — the shared matcher).
 * Returns null when the window cannot be extracted (the caller keeps
 * the finding); the boolean carries the gate's answer.
 */
export function isPreExistingInBase(
  headText: string,
  baseText: string | null,
  line: number,
): { preExisting: boolean; matchedBaseLine?: number } | null {
  const targets = anchorWindowTargets(headText, line);
  if (!targets || !baseText) return null;
  const match = matchFileContent(baseText, targets);
  if (match) return { preExisting: true, matchedBaseLine: match.start };
  return { preExisting: false };
}

// --- the stage-side driver -------------------------------------------------

/**
 * PreExistingReaders is the gate's content seam. The head side is the
 * clone's checkout (the same file the anchor resolver reads); the base
 * side is `git show <base>:<path>`. Both return null when the content
 * is not available, and a null is a KEEP, never a demote.
 */
export type PreExistingReaders = {
  readHead: (path: string) => Promise<string | null>;
  readBase: (path: string) => Promise<string | null>;
  /** Short base sha for the demote's reason text; optional. */
  baseLabel?: string;
  /**
   * #1366: true when the gate compared against the stack base commit
   * (`scope.stack.baseCommit`) rather than this PR's direct base.
   * Updates the reason wording to name the stack base ("unchanged
   * before this stack") while keeping non-stacked PRs byte-identical.
   */
  isStackBase?: boolean;
};

export type PreExistingGateResult = {
  /**
   * The findings, in input order, with the pre-existing ones stamped in
   * place. A demoted finding STAYS a kept finding (the maintainer's
   * 2026-11-03 decision): the narrator still sees it, so the benchmark's
   * serialization-as-usual still carries it; the summary stage demotes
   * its presentation.
   */
  findings: Finding[];
  /** The findings the gate stamped, in input order. */
  demoted: Finding[];
  /** Findings the gate actually evaluated (path + line, not a non-issue). */
  checked: number;
  /** Head- or base-side reads that failed; the findings stay untouched. */
  readFailures: number;
  /** Findings whose window could not be extracted; the findings stay untouched. */
  unevaluable: number;
};

// stampPreExisting copies the finding with the explicit demote marker.
// The reason names the evidence the gate acted on — the base match —
// so the label a retrospective reads says WHY, mechanically.
function stampPreExisting(
  f: Finding,
  matchedBaseLine: number,
  baseLabel?: string,
  isStackBase?: boolean,
): Finding {
  if (isStackBase) {
    const where = baseLabel ? ` at stack base ${baseLabel}` : " at stack base";
    return {
      ...f,
      preExisting: true,
      preExistingReason: `flagged code unchanged before this stack${where} (matched base line ${matchedBaseLine})`,
    };
  }
  const where = baseLabel ? ` at base ${baseLabel}` : " at base";
  return {
    ...f,
    preExisting: true,
    preExistingReason: `flagged code present${where} (matched base line ${matchedBaseLine})`,
  };
}

/**
 * gatePreExistingFindings is the mechanical gate's driver. For every
 * kept finding with a path and line (verified non-issues exempt — they
 * are not defect claims), it compares the flagged window against the
 * base-side content. A match stamps the finding in place; the list's
 * order is untouched (the reconciler numbers table rows by position
 * within each severity tier, and the gate must not renumber them).
 */
export async function gatePreExistingFindings(
  findings: Finding[],
  readers: PreExistingReaders,
): Promise<PreExistingGateResult> {
  const out: Finding[] = [];
  const demoted: Finding[] = [];
  let checked = 0;
  let readFailures = 0;
  let unevaluable = 0;

  for (const f of findings || []) {
    const checkable = f && f.id && f.path && Number.isInteger(f.line) && f.kind !== "non-issue";
    if (!checkable) {
      out.push(f);
      continue;
    }
    checked += 1;
    const path = f.path as string;
    const line = f.line as number;
    const headText = await readers.readHead(path);
    if (headText == null) {
      readFailures += 1;
      out.push(f);
      continue;
    }
    const baseText = await readers.readBase(path);
    if (baseText == null) {
      // A file the PR created (absent at base) and a failed read look
      // the same to the gate's answer — both leave the finding alone —
      // but a missing base file is the "new at base" answer, not an
      // error; the stage's log tells the two apart by the reader's
      // reason, and here both are conservatively untouched.
      readFailures += 1;
      out.push(f);
      continue;
    }
    const verdict = isPreExistingInBase(headText, baseText, line);
    if (!verdict) {
      unevaluable += 1;
      out.push(f);
      continue;
    }
    if (verdict.preExisting) {
      const stamped = stampPreExisting(
        f,
        verdict.matchedBaseLine ?? 0,
        readers.baseLabel,
        readers.isStackBase,
      );
      demoted.push(stamped);
      out.push(stamped);
      continue;
    }
    out.push(f);
  }

  return { findings: out, demoted, checked, readFailures, unevaluable };
}
