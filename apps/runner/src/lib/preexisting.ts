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
 * stampedPreExistingFindings is the ONE definition of "stamped" — the
 * pre-existing gate's summary-stage surgery (row drop + section list)
 * and the inlines stage's posted-set filter both derive from it, so
 * the two stages cannot disagree about which findings were demoted
 * because one copy drifted (PR #835 review O1, and its round-2 note on
 * the two-predicate shape).
 *
 * The id requirement is load-bearing and stated here because this is
 * where the two consumers meet: the only production writer of the
 * stamp is `gatePreExistingFindings`, and it refuses to evaluate an
 * id-less finding (`checkable` requires `f.id`), so a stamped finding
 * always carries its id. The invariant holds at EVERY writer of
 * `state.findings`, not just the gate (PR #835 review round 6, F1):
 * the expert parser mints `${name}-${i}` when the model gives no id,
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
export function stampedPreExistingFindings(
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
  return new Set(stampedPreExistingFindings(findings).map((f) => f.id));
}

/**
 * reportIdlessStamps is the shared log spine for the id requirement's
 * visibility half (PR #835 review O1: one wrapper, so the two stages'
 * messages cannot drift). The gate never stamps an id-less finding, so
 * one on the kept list means a writer outside the gate stamped it, and
 * both consumers skip it — the finding keeps its row and posts its
 * inline, the pre-BOOP-471 behavior, fail open. That fail-open is
 * correct and decided (round 4): the runner's own code cannot produce
 * this input — the gate is the single writer and refuses id-less
 * findings — so the fallback is deliberate defense, not behavior to
 * change. It must not be silent, which is all this function is for:
 * the summary and inlines stages call it beside their stamped-predicate
 * reads. It feeds no demotion and no rendering.
 */
export function reportIdlessStamps(
  errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
  stage: string,
  consequence: string,
  findings: Finding[] | undefined,
): void {
  const idless = (findings || []).filter((f) => f?.preExisting === true && !f?.id);
  if (idless.length === 0) return;
  errlog(stage, `a pre-existing-stamped finding carries no id; ${consequence}`, {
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
): Finding {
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
      const stamped = stampPreExisting(f, verdict.matchedBaseLine ?? 0, readers.baseLabel);
      demoted.push(stamped);
      out.push(stamped);
      continue;
    }
    out.push(f);
  }

  return { findings: out, demoted, checked, readFailures, unevaluable };
}

// --- the summary section ---------------------------------------------------

// PREEXISTING_HEADING is the summary section's heading, and the dedupe
// marker: the summary stage checks the exact heading line before it
// appends, so a retried summary stage can never stack the section. The
// wording states only what the mechanism knows — the flagged code is
// unchanged at the base commit — and no causal claim: the gate cannot
// tell a pre-existing defect from one the PR exacerbates (PR #832's
// golden-miss analysis counts 14 `exacerbated-by-pr` golden TPs).
export const PREEXISTING_HEADING =
  "Pre-existing code (unchanged at the base commit; this PR may still worsen its behavior)";

// The explainer under a created heading. Same discipline as the
// heading: mechanism facts only. The gate matched text; the code is
// unchanged at base; the match is not a semantic proof; the PR may
// still worsen the unchanged code's behavior. Nothing about who
// introduced the defect.
const PREEXISTING_EXPLAINER =
  "The mechanical gate matched the flagged code against the file at the base commit. " +
  "The code is unchanged at base. " +
  "The match is a text comparison, not a semantic proof. " +
  "The PR may still worsen the behavior of the unchanged code. " +
  "Each finding below is a note under that label.";

// preExistingBullet renders one demoted finding: the finding id (the
// canonical id findings.json's pre_existing array keys on), the path —
// never a `path:line`, so postReview's placement check leaves the
// section intact — and the title, falling back to the body's first
// line, capped the way the unanchored fold caps a body.
function preExistingBullet(f: Finding): string {
  const idPart = f?.id ? `\`${f.id}\` ` : "";
  const pathPart = f?.path ? `(${f.path}) ` : "";
  const text = (
    (f?.title || "").trim() ||
    ((f?.body || "").split("\n")[0] ?? "").trim()
  ).slice(0, 300);
  return `- ${idPart}${pathPart}${text}`;
}

/**
 * renderPreExistingSection renders the demoted findings as the
 * summary's labeled section. Empty string when there is nothing to
 * demote — the section never renders to say "nothing".
 */
export function renderPreExistingSection(findings: Finding[]): string {
  if (!findings || findings.length === 0) return "";
  return [
    `## ${PREEXISTING_HEADING}`,
    "",
    PREEXISTING_EXPLAINER,
    "",
    ...findings.map(preExistingBullet),
  ].join("\n");
}

/**
 * hasPreExistingSection reports whether the summary already carries the
 * section — the summary stage's dedupe guard, the same shape
 * hasSelectionFooter uses for the coverage footer.
 */
export function hasPreExistingSection(summary: string | undefined): boolean {
  if (!summary) return false;
  return summary
    .split("\n")
    .some((l) => l.trim() === `## ${PREEXISTING_HEADING}`);
}
