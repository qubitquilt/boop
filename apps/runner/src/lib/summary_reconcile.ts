// Summary ↔ canonical findings reconciliation.
//
// The narrator LLM writes the `## Findings` table from the kill-filter
// output as source material, but the LLM is free to (a) renumber rows,
// (b) reorder them, (c) paraphrase path:line strings, and (d) — in the
// worst case — attach the wrong path:line to the wrong severity tag.
// The boop-210 incident (2026-08-29) is the canonical example: the
// summary's "B1" row pointed at `handler.go:1213` (an inline-only
// observation about legacy mode) while the actual Blocking finding was
// the 0-sentinel bug at `installations.go:191`. A maintainer scanning
// the table walked away looking at the wrong line.
//
// This module patches the summary so the table is honest. The matching
// key is the row's id (B1, F2, O3, …), not path:line, because the id
// is the narrator's stated label for "the Nth blocking/follow-up/
// optional finding" — and the canonical kill-filter preserves the same
// id ordering (one blocking gets B-1, follow-ups get F-1/F-2/… in
// emit order, optionals get O-1/O-2/…). If the narrator kept that
// ordering, the id maps directly to the canonical finding. If the
// narrator renumbered (e.g., "X1" instead of "B1"), the reconciler
// rewrites the row's id to the canonical one.
//
// What this does:
//   1. Parses the `## Findings` markdown table from the summary.
//   2. For each row, extracts (id, severity, path:line, summary).
//   3. Looks up the canonical Finding by id (B-N → canonical[N-th
//      blocking], F-N → canonical[N-th follow-up], O-N → canonical
//      [N-th optional], info treated as O). The id-prefix-to-tier
//      mapping is the narrator's own contract — the boop prompt asks
//      for "B1 / F1 / O1" labelling.
//   4. Patches the row's id, severity tag (Blocking / Follow-up /
//      Optional), and path:line to match the canonical finding.
//   5. Drops rows whose id doesn't map to a canonical finding (the
//      narrator invented the tier). A row whose id maps to a canonical
//      finding but the canonical finding is missing from the table
//      is left as a phantom — we don't add rows (the narrator's prose
//      may have folded it into a different section).
//   6. Synthesizes rows from the inline comments when the table ends
//      up with zero kept rows — every narrator row dropped, or no
//      table at all. The 2026-09-04 review-all batch: 3 summaries
//      (PRs 23772 and 23964 ×2) posted 1–8 inline comments while the
//      Findings table rendered empty, and 24003 posted 4 inlines with
//      a 1-row table. The PR's most visible section must not go blank
//      while the diff carries inline comments.
//   7. Moves a row whose canonical finding sits OUTSIDE the run's
//      changed-file set out of the Findings table and into the
//      "Adjacent observations" section (BOOP-361, ADR-RETRO-C-03).
//      The bucket is the scope's `changedFiles` set, not a heuristic:
//      a finding on a file this PR does not change is not this PR's
//      code, and no tier (Blocking / Follow-up / Optional) applies to
//      it. The section renders only when the move collected something.
//   8. Renders verified non-issues (BOOP-360, ADR-RETRO-C-04) under
//      the "Non-Issues" section. A finding stamped `kind: "non-issue"`
//      never enters the severity index — no narrator id, no table row,
//      no fold record — so it cannot be promoted to Findings; the
//      section merges into the narrator's own Non-Issues prose when
//      the narrator wrote one, and is created beside the findings
//      when it did not.
//   9. Reconciles the TL;DR severity claims (BOOP-80): a numeric
//      blocking count that disagrees with the canonical index is
//      rewritten, and a finding the prose names as blocking with no
//      table row gets its canonical row appended. See
//      summary_severity_claims.ts; rows are recorded in the same
//      ledger so the fold/overflow accounting sees them.
//
// What this does NOT do:
//   - Add rows to the Findings table for canonical findings missing
//     from it, except the one BOOP-80 case: a finding the TL;DR itself
//     names as blocking (step 9). Step 6 still backfills only from
//     inline comments — comments already posted to the diff — and a
//     silently folded follow-up stays the narrator's prose choice.
//     What BOOP-82 changed is where the other missing findings go: the
//     narrate stage renders them in the "Also flagged (not inlined)"
//     section (appendAlsoFlaggedSection, called from workflow.ts)
//     instead of leaving them visible only in the artifact bundle. That
//     section is runner-owned, sits between "Inline comments" and
//     "Non-Issues", and is exempt from the placement check because
//     every row it carries is a finding with no inline to match.
//   - Rewrite prose outside the table, except the one narrow TL;DR
//     severity claim BOOP-80 owns: a numeric blocking count that
//     disagrees with the canonical index, and a legacy textual
//     confidence header whose blocking presence is false. The TL;DR's
//     description, the "Non-Issues" prose, and "What this PR does
//     well" stay the narrator's. The one exception besides the
//     severity claim is the "Adjacent observations" section (step 7):
//     the reconciler OWNS the rows it moved there, and merges into the
//     section when the narrator already wrote it.
//   - Touch inline comments. The inline comments are line-anchored by
//     construction (the runner parses path:line:body triples and posts
//     them as PR review comments); they don't carry severity tags.

import type { DedupeRecordEntry, Finding } from "../types.ts";
import { parseFindingsRow, TIER_WORD } from "./table_row.ts";
import { ancestorAttributedFindings } from "./stack_ownership.ts";
import {
  isCountedBlockerAt,
  reconcileSeverityClaims,
  severityClaimRowTitle,
  type SeverityClaimAppend,
  type SeverityClaimReport,
} from "./summary_severity_claims.ts";

// Inline-comment shape that the reconciler reads. The
// narrate sub-stage's `state.review.inlineComments` is the
// canonical source; we accept the minimal projection here
// so the reconciler has no transitive deps on Review.
//
// `narratorId` is the finding label the narrator tagged the inline with —
// normally its row label (`B1`, `F2`), and the canonical-shaped `B-1` is
// accepted and normalized to the same key. When present the reconciler
// matches by id instead of position (the boop-210-5 fix); when absent
// (older output), it falls back to position.
//
// `existingCode` rides along when the narrate flow supplies it (the
// postable inlines keep the snippet they anchored with). Its presence
// is the signal that the anchoring layer judged the inline's path —
// rename-followed and relocation-aware — which the adjacent demotion
// reads as membership (BOOP-361 review rounds 1-2). A projection
// without one is legacy output the resolver never saw.
export type InlineProjection = {
  path: string;
  line: number;
  body: string;
  narratorId?: string;
  existingCode?: string;
};

type Severity = Finding["severity"];

const SEVERITY_TIER: Record<Severity, string> = {
  blocking: "🔴 Blocking",
  "follow-up": "🟡 Follow-up",
  optional: "🟢 Optional",
  info: "ℹ️ Info",
};

// ID prefix → severity tier. The narrator is told in the boop prompt
// to use B/F/O prefixes (and the boop SKILL.md reinforces this). An
// `I` / `Q` / unknown prefix is treated as a phantom and dropped.
const ID_PREFIX_TO_TIER: Record<string, Severity> = {
  B: "blocking",
  b: "blocking",
  F: "follow-up",
  f: "follow-up",
  O: "optional",
  o: "optional",
  I: "info",
  i: "info",
};

const ROW_HEADER_RE =
  /^\|\s*(?:ID|Id|id)\s*\|\s*(?:Tier|tier)\s*\|\s*(?:File|file)\s*[:：]\s*(?:Line|line)\s*\|\s*(?:Summary|summary|Issue|issue)\s*\|/;

// The row grammar lives in table_row.ts: the formatter reads the same
// rows, and the two used to carry byte-identical regexes. The parser
// is linear in the row length (the regex backtracked super-linearly
// on long summary cells, SonarQube typescript:S8786). The path cell
// shapes — empty, backticked, bare, or bare backticks — are handled
// there, so a narrator's empty File : Line cell can still be patched
// instead of shipping (boop-210-5).

export type ReconcileReport = {
  rowsSeen: number;
  rowsPatched: number;
  rowsDropped: number;
  // Sample of dropped rows for the run log. The narrator's
  // table is short (typically ≤ 8 rows); surfacing every drop
  // is cheap and gives the dashboard something to graph. The
  // `narratorId` is the dropped row's narrator label (not a
  // canonical `Finding.id`).
  droppedSamples: Array<{ narratorId: string; pathLine: string }>;
  // Rows whose path:line was patched because no inline comment
  // matches. The postReview placement check will strip those
  // cells before posting, leaving empty File : Line columns
  // in the PR comment. The artifact surfaces them so an
  // operator can see which rows the narrator failed to
  // inline. The boop-210-5 retro: the 4 patched rows had no
  // matching inline and the posted summary showed empty
  // cells — this counter makes that visible in the run log.
  rowsPatchedNoInline: number;
  rowsPatchedNoInlineSamples: Array<{ narratorId: string; expected: string }>;
  // Rows synthesized from inline comments because the walked
  // table kept zero rows (all dropped, or no table at all).
  // 0 when the table survived with at least one row — see
  // step 6 in the module header.
  rowsSynthesized: number;
  // Adjacent observations the reconciler rendered under the
  // "Adjacent observations" section (BOOP-361): walked rows
  // whose canonical finding sits outside the run's
  // changed-file set, plus synthesis-routed inlines mapping to
  // such a finding. An adjacent finding cannot carry a PR
  // tier, so its row leaves the Findings table and the
  // section — never the count — is where the author reads it.
  // 0 when every finding is in scope (the common run).
  rowsAdjacent: number;
  // The adjacent rows in walk order, with the narrator label
  // each moved row carried and the canonical path it points
  // at. Uncapped on purpose: the narrator's table is short
  // (typically ≤ 8 rows), and the narrate stage reads the ids
  // to keep the unanchored fold from rendering the same
  // finding a second time.
  adjacentRows: Array<{ narratorId: string; path: string }>;
  // Verified non-issues (BOOP-360) the reconciler rendered under the
  // "Non-Issues" section. 0 when the run emitted none. The count
  // mirrors kill-filter.json's `non_issues` so the run log and the
  // artifact cannot disagree about how many survived.
  nonIssuesRendered: number;
  // Canonical findings (with a path:line) that no kept table row
  // represents — the narrator folded them into another finding's
  // row or into prose. One entry per folded finding; `foldedInto`
  // is the kept row's narrator id when exactly one kept row
  // shares the finding's path, else null. `method` names the
  // cause of the missing row: "narrator-fold" (the narrator's
  // own merge choice) or "reconciler-drop" (the walk dropped a
  // row that resolved to — or claimed the anchor of — this
  // finding). The 2026-09-16 retro: two experts (api-surface +
  // cross-module-coupling) posted the same 1s-deadline finding,
  // the table showed one row, and no artifact recorded the
  // merge — the finding ledger (6 posted) disagreed with the
  // comment (2 rows) with no bridge. This field is the bridge.
  //
  // BOOP-80: the TL;DR severity-claim gate's audit trail. The table
  // pass runs first; this pass then reconciles the numeric blocking
  // count and any finding the prose names as blocking against the
  // same canonical index. Rows it asks for are appended to the
  // Findings table and recorded in the ledger like any kept row, so
  // the fold/overflow accounting below cannot double-render them.
  severityClaims: SeverityClaimReport;
  // BOOP-80: canonical anchors of the rows the severity gate
  // appended. They are runner-owned, not narrator claims, so the
  // summary stage adds them to the placement check's key set — the
  // row keeps the ledger's path:line even when no inline posts at it.
  appendedRows: Array<{ path: string; line: number }>;
  // BOOP-82: this list is also the invisible set's candidate source.
  // The narrate stage splits it in two. The overflow candidates are the
  // entries nothing else already renders — not a posted inline
  // (inlineRenderedCanonicalIds), not an Adjacent bullet (BOOP-361's
  // route), not an unanchored-fold bullet (BOOP-438) — and the first
  // OVERFLOW_MAX_ROWS render under "Also flagged (not inlined)". The
  // folded record keeps every remaining no-row entry, INCLUDING the
  // inline-rendered ones: a finding whose inline posts is visible but
  // has no table row, and the record is the no-row accounting the
  // invariant reads. posted − unanchored == table rows + overflow rows
  // + folded.
  canonicalFolded: DedupeRecordEntry[];
};

export type ReconcileResult = {
  summary: string;
  report: ReconcileReport;
};

// indexBySeverity groups the canonical findings by severity and
// numbers them in emit order (B-1, B-2, F-1, …). The narrator's id
// numbering mirrors the kill-filter's id, so B-1 in the table maps
// to the first blocking finding in canonical order. Findings without
// a path:line (the kill-filter rejects these, but a caller can pass
// rejected findings in too) are skipped — the reconciler cannot
// emit a path:line it doesn't know.
//
// Verified non-issues (BOOP-360, ADR-RETRO-C-04) are skipped too:
// they are not findings about this PR's code, so they never earn a
// narrator id, never resolve a table row, and never enter the fold
// record. They render under "Non-Issues" instead — the same
// tier-less treatment the adjacent bucket gets, in the section the
// narrator's prompt already names.
function indexBySeverity(
  findings: Finding[],
): Record<Severity, Finding[]> {
  const out: Record<Severity, Finding[]> = {
    blocking: [],
    "follow-up": [],
    optional: [],
    info: [],
  };
  for (const f of findings || []) {
    if (!f) continue;
    if (f.kind === "non-issue") continue;
    if (typeof f.path !== "string" || !Number.isInteger(f.line)) continue;
    const sev = (f.severity || "info") as Severity;
    if (!out[sev]) out[sev] = [];
    out[sev].push(f);
  }
  return out;
}

// tierPrefix mints the canonical id prefix for a severity tier.
function tierPrefix(sev: Severity): string {
  switch (sev) {
    case "blocking":
      return "B";
    case "follow-up":
      return "F";
    case "optional":
      return "O";
    case "info":
      return "I";
  }
}

// idFromFinding mints the narrator-facing id from a finding. The
// narrator's contract is `B1` for the first blocking, etc.; the
// kill-filter uses `B-1`. Map between them so a finding's id
// (which the narrator never sees) becomes the narrator id used
// in the table + inline prefix. The canonical id is preserved
// for the audit trail.
function idFromFinding(index: Record<Severity, Finding[]>, f: Finding): string {
  const sev = (f.severity || "info") as Severity;
  const list = index[sev];
  const n = list ? list.indexOf(f) : -1;
  return `${tierPrefix(sev)}${n + 1}`;
}

// narratorTagIndex mints the narrator-facing tag for every finding the
// way the reconciler numbers the narrator's table: severity-relative
// and positional (B1 = the first blocking finding in emit order, over
// an index that skips verified non-issues and findings without a
// path:line). Exported for the bench serializer (BOOP-465), which must
// join pool findings to the narrator's inline tags through THIS
// numbering — a finding's own `id` is internal bookkeeping the
// narrator never sees, and expert / static-analysis ids can be
// arbitrary or stale after rejections, so normalizing `f.id` would
// join by the wrong key.
export function narratorTagIndex(findings: Finding[]): Map<Finding, string> {
  const index = indexBySeverity(findings);
  const out = new Map<Finding, string>();
  for (const list of Object.values(index)) {
    for (const f of list) out.set(f, idFromFinding(index, f));
  }
  return out;
}

// lookupById resolves (prefix, num) against the canonical index
// AND looks up the matching inline's path:line in the byId index.
// Returns the canonical Finding or undefined when (prefix, num)
// is out of range or the prefix is unknown.
//
// When the narrator emitted inlines with `narratorId` tags, the
// byId index maps the narrator's id (`B1`) directly to the
// inline. When inlines are untagged, byId is still populated
// via the position-based fallback in buildInlineIndex. Either
// way, when an inline matches this row's id, prefer its
// path:line over the expert's. The author sees the inline on
// the diff; the table mirrors that. Falling back to the
// expert's pin is the right move when no inline matches (some
// findings only live in the prose), but in that case the
// postReview placement check will strip the cell because no
// inline key matches. Surface that as `rowsPatchedNoInline`.
// findingAt resolves (prefix, num) to a canonical finding, or undefined
// when the prefix is unknown or the number is out of range. The one
// place that decision is made; `lookupById` and `tagResolvesToFinding`
// both read it.
function findingAt(
  index: Record<Severity, Finding[]>,
  prefix: string,
  num: number,
): Finding | undefined {
  const tier = ID_PREFIX_TO_TIER[prefix];
  if (!tier) return undefined;
  const list = index[tier];
  if (!list) return undefined;
  const n = num - 1;
  if (n < 0 || n >= list.length) return undefined;
  return list[n];
}

function lookupById(
  index: Record<Severity, Finding[]>,
  prefix: string,
  num: number,
  inlineById: Map<string, InlineProjection>,
): { finding: Finding; narratorId: string; inlinePathLine?: string; inline?: InlineProjection } | undefined {
  const finding = findingAt(index, prefix, num);
  if (!finding) return undefined;
  const narratorId = `${prefix.toUpperCase()}${num}`;
  const inline = inlineById.get(narratorId);
  const inlineResolved = isValidInline(inline) ? inline : undefined;
  const inlinePathLine = inlineResolved
    ? `${inlineResolved.path}:${inlineResolved.line}`
    : undefined;
  return {
    finding,
    narratorId,
    // `inline` is the matched projection itself: the adjacent demotion
    // reads its `existingCode` (did the anchoring layer judge this
    // anchor?) and its `path` (the resolved anchor) through the shared
    // membership helper; the walk keeps displaying `inlinePathLine`.
    ...(inlineResolved ? { inlinePathLine, inline: inlineResolved } : {}),
  };
}

// isValidInline is the shape every inline pass accepts: a path and a
// positive integer line. `buildInlineIndex` and
// `synthesizeRowsFromInlines` share it so they agree on which comments
// count.
function isValidInline(c: InlineProjection | null | undefined): c is InlineProjection {
  return !!c && typeof c.path === "string" && Number.isInteger(c.line) && c.line > 0;
}

// adjacentAnchorPath is the membership signal the adjacent demotion
// reads, shared by the walk branch and the synthesis branch so the two
// cannot disagree (BOOP-361 review round 2, F1): the anchoring layer's
// resolved path when the row's matching inline carries a snippet — the
// resolver judged that anchor, rename-followed and relocation-aware —
// else the finding's canonical pin. A legacy inline (no snippet) never
// went through the resolver: its path is the model's own claim, so it
// must neither rescue an out-of-scope finding nor demote an in-scope
// one. In the real flow every snippet-carrying postable inline resolves
// inside the changed set, so the rescue fires exactly where the
// anchoring layer moved an anchor onto a changed line.
//
// The gate mirrors the anchor resolver's own condition —
// `(existingCode ?? "").trim()` non-empty (line_anchor.ts) — so a
// whitespace-only snippet is absent here exactly as it is there and the
// unvalidated inline path cannot decide scope membership (BOOP-361
// review round 3, F1).
function adjacentAnchorPath(finding: Finding, inline: InlineProjection | undefined): string {
  return inline?.existingCode?.trim() ? inline.path : (finding.path as string);
}

// commentKey is the identity two inlines share when they describe the
// same comment: path, line, body.
function commentKey(c: { path: string; line: number; body: string }): string {
  return `${c.path}:${c.line}:${c.body}`;
}

// NARRATOR_ID_TAG_RE accepts the narrator's row label (`B1`) and the
// canonical-shaped `B-1`; both normalize to the `<letters><digits>` key
// `lookupById` reads with (`${prefix.toUpperCase()}${num}`).
const NARRATOR_ID_TAG_RE = /^([A-Za-z]+)-?(\d+)$/;

// parseNarratorTag normalizes a raw narrator tag to that key space, or
// null when the tag fits no narrator-id shape. A tag outside the shape
// is ignored rather than stored under a key nothing reads.
// BOOP-301: exported because the narrate stage stamps each canonical
// finding with the verbatim snippet its inline anchored to, and the
// snippet is the line-independent half of the finding key. The
// normalizer is the same one the reconciler uses, so `B1`, `b1`, and
// `B-1` all name the same finding.
export function parseNarratorTag(tag: string | null | undefined): string | null {
  if (!tag) return null;
  const m = NARRATOR_ID_TAG_RE.exec(tag.trim());
  if (!m?.[1] || !m[2]) return null;
  return `${m[1].toUpperCase()}${m[2]}`;
}

// tagResolvesToFinding reports whether a raw narrator tag names a
// canonical finding. It parses through the shared normalizer, so `B1`,
// `b1` and `B-1` all resolve; an out-of-range tag (`B9`) fits the shape
// but backs no finding, so it earns no precedence.
function tagResolvesToFinding(
  tag: string | null | undefined,
  index: Record<Severity, Finding[]>,
): boolean {
  const id = parseNarratorTag(tag);
  const m = id ? NARRATOR_ID_TAG_RE.exec(id) : null;
  if (!m?.[1] || !m[2]) return false;
  return findingAt(index, m[1], Number(m[2])) != null;
}

// narratorTagToCanonicalId resolves a raw narrator tag (`B1`, `b-1`) to
// the canonical Finding.id it names, through the same severity index the
// walk reads, or null when the tag fits no narrator-id shape or resolves
// to nothing (out of range, unknown prefix). The narrate stage's
// adjacent route uses it to keep the dedupe record honest about findings
// the route rendered — a routed comment has no table row, so without
// this resolution the record would misreport the rendering as a
// narrator merge (BOOP-361 review, F4).
export function narratorTagToCanonicalId(
  tag: string | null | undefined,
  findings: Finding[],
): string | null {
  const id = parseNarratorTag(tag);
  const m = id ? NARRATOR_ID_TAG_RE.exec(id) : null;
  if (!m?.[1] || !m[2]) return null;
  const f = findingAt(indexBySeverity(findings), m[1], Number(m[2]));
  return f ? f.id : null;
}

// buildInlineIndex maps narrator id -> the inline that backs it. Pure
// tagged input maps by the narrator's tag; untagged inlines fall back to
// position, oldest model output first. Returns the map directly; there
// is no second index.
function buildInlineIndex(
  findings: Finding[],
  inlines: InlineProjection[] | undefined,
): Map<string, InlineProjection> {
  const byId = new Map<string, InlineProjection>();
  if (!inlines || inlines.length === 0) return byId;
  const index = indexBySeverity(findings);
  // First pass: id-based matching. An inline carrying
  // `narratorId: "B1"` maps to the canonical first blocking finding.
  // This is the contract the SKILL.md now mandates. `parseNarratorTag`
  // puts the key in the space `lookupById` reads, so a `b1` or `B-1`
  // tag both resolves and guards the fallback.
  for (const c of inlines) {
    if (!isValidInline(c)) continue;
    const id = parseNarratorTag(c.narratorId);
    if (!id) continue;
    byId.set(id, c);
  }
  // Second pass: position-based for untagged inlines. Walk the inlines
  // in emitted order and map each to the next UNCLAIMED canonical
  // finding in severity-tier order (B-1, B-2, F-1, F-2, O-1, O-2, I-1,
  // …). This is the boop-210-5 fallback path: inlines arrive in the same
  // order as the table rows (the narrator's contract prior to id
  // tagging).
  const untagged = inlines.filter((c) => isValidInline(c) && !c.narratorId);
  if (untagged.length > 0) {
    const tierOrder: Severity[] = ["blocking", "follow-up", "optional", "info"];
    let cursor = 0;
    const flat: Finding[] = [];
    for (const t of tierOrder) {
      const bucket = index[t] || [];
      for (const f of bucket) {
        if (f) flat.push(f);
      }
    }
    for (let k = 0; k < flat.length && cursor < untagged.length; k++) {
      const f = flat[k];
      if (!f) continue;
      // Minted positionally for an inline the narrator never tagged, so
      // it is a derived label, not the narrator's own.
      const derivedNarratorId = idFromFinding(index, f);
      // A tagged inline already claims this canonical finding; leave it
      // and map the untagged inline to the next unclaimed finding. The
      // fallback must never overwrite a label the narrator set.
      if (byId.has(derivedNarratorId)) continue;
      const c = untagged[cursor];
      if (c) {
        byId.set(derivedNarratorId, c);
      }
      cursor += 1;
    }
  }
  return byId;
}

// inlineRenderedCanonicalIds returns the canonical Finding.id values a
// posted inline comment renders on the diff (BOOP-82). Visibility is
// "inlined ∨ tabled": a finding whose inline posts is visible even when
// no table row represents it, so it must not render a second time in
// the Also-flagged section. The mapping is the reconciler's own
// buildInlineIndex — tagged inlines map by the narrator's label,
// untagged ones positionally — so the invisible set cannot disagree
// with the row-matching logic about which finding an inline belongs to.
export function inlineRenderedCanonicalIds(
  findings: Finding[],
  inlines: InlineProjection[] | undefined,
): Set<string> {
  const out = new Set<string>();
  const byId = buildInlineIndex(findings, inlines);
  if (byId.size === 0) return out;
  const index = indexBySeverity(findings);
  for (const key of byId.keys()) {
    const m = NARRATOR_ID_TAG_RE.exec(key);
    if (!m?.[1] || !m[2]) continue;
    const f = findingAt(index, m[1], Number(m[2]));
    if (f) out.add(f.id);
  }
  return out;
}

// groupInlinesByTableOrder was the original positional
// fallback. buildInlineIndex now folds the positional
// fallback in (inlines without a narratorId are mapped by
// emitted order), so this helper is no longer needed.
// Kept commented for the audit trail; remove on the next
// release after the boop-210-5 retro lands.
//
// function groupInlinesByTableOrder(
//   findings: Finding[],
//   inlines: InlineProjection[] | undefined,
// ): Map<Severity, InlineProjection[]> {
//   const out: Map<Severity, InlineProjection[]> = new Map();
//   if (!inlines || inlines.length === 0) return out;
//   const tierOrder: Severity[] = ["blocking", "follow-up", "optional", "info"];
//   let cursor = 0;
//   for (const tier of tierOrder) {
//     const tierFindings = findings.filter(
//       (f) => f && (f.severity || "info") === tier,
//     );
//     const bucket: InlineProjection[] = [];
//     for (let k = 0; k < tierFindings.length; k++) {
//       const c = inlines[cursor];
//       if (!c) break;
//       if (typeof c.path === "string" && Number.isInteger(c.line)) {
//         bucket.push(c);
//       }
//       cursor += 1;
//     }
//     if (bucket.length > 0) out.set(tier, bucket);
//   }
//   return out;
// }

// Canonical table skeleton, used when the summary carries a
// `## Findings` heading but no table at all. Shape matches
// ROW_HEADER_RE so a later reconcile pass parses it.
const SYNTH_TABLE_HEADER = "| ID | Tier | File : Line | Summary |";
const SYNTH_TABLE_SEPARATOR = "|----|------|--------------|---------|";

// --- the Review coverage section (BOOP-1379) -----------------------------
//
// The review publishes the coverage it claims: the units that ran, the
// question each one answered, the ranges no unit read, and every
// concern no unit could settle. The section is runner-owned — every
// line is a fact the run computed, never a narrator claim — so it is
// placed the way the other runner-owned sections are placed. Two gates
// leave it alone: the inline-only placement check (github/comments.ts
// reads this heading, so the writer and the exemption share one
// spelling) and the summary lint (summary_lint.ts does the same).

/**
 * COVERAGE_HEADING is the coverage section's heading.
 */
export const COVERAGE_HEADING = "Review coverage";

/**
 * hasCoverageSection reports whether a summary already carries the
 * coverage section.
 */
export function hasCoverageSection(summary: string): boolean {
  const heading = `## ${COVERAGE_HEADING}`;
  return (summary || "").split("\n").some((line) => line.trim() === heading);
}

/**
 * beforeFirstHeading is the insertion point for a section the summary
 * has no heading for yet: before ## Non-Issues, or before ## What this
 * PR does well, or at the body's end. Both placement sites share this
 * so the two rules cannot drift apart.
 */
function beforeFirstHeading(out: string[]): number {
  const nonIssuesAt = out.findIndex((l) => /^##\s+Non-?Issues/i.test(l.trim()));
  const doesWellAt = out.findIndex((l) =>
    /^##\s+What this PR does well/i.test(l.trim()),
  );
  return nonIssuesAt >= 0 ? nonIssuesAt : doesWellAt >= 0 ? doesWellAt : out.length;
}

/**
 * appendCoverageSection places the coverage section in a summary.
 *
 * The section is placed once: a summary that already carries the
 * heading is returned unchanged, so a retried summary stage cannot
 * stack two coverage sections.
 *
 * The contract slot is "before ## Non-Issues": the coverage report
 * qualifies the findings, so it sits beside them. Without a
 * Non-Issues heading it sits before "What this PR does well"; with
 * neither, at the body's end.
 */
export function appendCoverageSection(
  summary: string,
  lines: readonly string[],
): string {
  if (!summary || lines.length === 0) return summary || "";
  if (hasCoverageSection(summary)) return summary;
  const out = summary.split("\n");
  const at = beforeFirstHeading(out);
  const needsBlank = at > 0 && (out[at - 1] ?? "").trim() !== "";
  out.splice(at, 0, ...(needsBlank ? [""] : []), `## ${COVERAGE_HEADING}`, "", ...lines);
  return out.join("\n");
}

// --- the Adjacent observations section (BOOP-361, ADR-RETRO-C-03) --------

// AdjacentEntry is one finding the reconciler moved out of the Findings
// table because its canonical path sits outside the run's changed-file
// set. The path is the canonical pin WITHOUT the line: postReview's
// placement check strips a `path:line` that no posted inline matches,
// and an adjacent finding never earns one (its path is not in the diff,
// so the anchor resolver folds its comment). The same rule is why the
// unanchored fold renders plain prose.
export type AdjacentEntry = { path: string; body: string };

// The section's heading. The narrator's prompt rule names it too (the
// prompt asks the narrator to write out-of-scope findings here), so the
// reconciler merges into the section when the narrator already wrote it
// instead of emitting a second heading.
const ADJACENT_HEADING = "Adjacent observations";

// The one-line explainer under the heading. Two short sentences — the
// STE linter runs on the finished summary, so the section's prose obeys
// the same caps the narrator's does.
const ADJACENT_EXPLAINER =
  "These findings point at files this PR does not change. " +
  "A tier describes a change this PR makes, so these carry none.";

// adjacentBullet renders one moved finding as the section's bullet:
// backticked path (no line — see AdjacentEntry), then the first line of
// the finding's text, capped the way the unanchored fold caps a body.
function adjacentBullet(entry: AdjacentEntry): string {
  const body = ((entry.body || "").split("\n")[0] ?? "").trim().slice(0, 300);
  return `- \`${entry.path}\` — ${body}`;
}

// placeAdjacentSection renders the section into `out`. When the
// narrator already wrote the section (the prompt's rule), the bullets
// append at that section's end so the narrator's own bullets keep their
// order; otherwise the section is inserted at `insertAt` — the position
// just after the last Findings table the walk walked. A null insertAt
// derives the position from the body's own Findings table (the route's
// create path), falling back to the body's end when no table exists.
function placeAdjacentSection(
  out: string[],
  entries: AdjacentEntry[],
  insertAt: number | null,
): void {
  const headingAt = out.findIndex((l) => l.trim() === `## ${ADJACENT_HEADING}`);
  if (headingAt >= 0) {
    let end = headingAt + 1;
    while (end < out.length && !/^##\s/.test(out[end] ?? "")) end += 1;
    out.splice(end, 0, "", ...entries.map(adjacentBullet));
    return;
  }
  const at =
    insertAt ?? afterLastFindingsTable(out) ?? fallbackInsertPoint(out) ?? out.length;
  out.splice(
    at,
    0,
    "",
    `## ${ADJACENT_HEADING}`,
    "",
    ADJACENT_EXPLAINER,
    "",
    ...entries.map(adjacentBullet),
  );
}

// appendAdjacentObservations renders adjacent entries into a summary the
// reconciler has already processed: the bullets merge into an existing
// "Adjacent observations" heading, or the section is created beside the
// findings — after the body's last Findings table, or before the first
// prose heading when the body carries no table. The narrate stage routes
// an unanchorable comment whose path sits outside the changed-file set
// here, so the finding renders once, in the tier-less bucket, instead of
// the fold section's tier-badged table (BOOP-361).
export function appendAdjacentObservations(
  summary: string,
  entries: AdjacentEntry[],
): string {
  if (!summary || entries.length === 0) return summary || "";
  const out = summary.split("\n");
  placeAdjacentSection(out, entries, null);
  return out.join("\n");
}

// --- the Findings in earlier stack PRs section (#1366) -------------------

export const EARLIER_STACK_PRS_HEADING = "Findings in earlier stack PRs";

const EARLIER_STACK_PRS_EXPLAINER =
  "These findings point at lines introduced by earlier pull requests in this stack, " +
  "not by this pull request's diff. They are listed here with their owning ancestor PR " +
  "and are not posted as inline comments on this PR.";

export type EarlierStackEntry = {
  prNumber: number;
  headRef?: string;
  title?: string;
  path?: string;
  id?: string;
  body: string;
};

function earlierStackEntryFromFinding(f: Finding): EarlierStackEntry | null {
  if (f?.stackOrigin?.kind !== "ancestor" || typeof f.stackOrigin.prNumber !== "number") {
    return null;
  }
  const text = (
    (f.title || "").trim() ||
    ((f.body || "").split("\n")[0] ?? "").trim()
  );
  return {
    prNumber: f.stackOrigin.prNumber,
    ...(f.stackOrigin.headRef ? { headRef: f.stackOrigin.headRef } : {}),
    ...(f.stackOrigin.title ? { title: f.stackOrigin.title } : {}),
    ...(f.path ? { path: f.path } : {}),
    ...(f.id ? { id: f.id } : {}),
    body: text,
  };
}

function earlierStackBullet(entry: EarlierStackEntry): string {
  const prPart = `**PR #${entry.prNumber}**`;
  const idPart = entry.id ? ` \`${entry.id}\`` : "";
  // Never emit `path:line` here so postReview's placement check leaves
  // the section intact (same rule as Adjacent observations / Pre-existing).
  const pathPart = entry.path ? ` (\`${entry.path}\`)` : "";
  const body = ((entry.body || "").split("\n")[0] ?? "").trim().slice(0, 300);
  return `- ${prPart}${idPart}${pathPart} — ${body}`;
}

function placeEarlierStackSection(
  out: string[],
  entries: EarlierStackEntry[],
): void {
  if (entries.length === 0) return;
  const headingLine = `## ${EARLIER_STACK_PRS_HEADING}`;
  const headingAt = out.findIndex((l) => l.trim() === headingLine);
  if (headingAt >= 0) {
    let end = headingAt + 1;
    while (end < out.length && !/^##\s/.test(out[end] ?? "")) end += 1;
    out.splice(end, 0, "", ...entries.map(earlierStackBullet));
    return;
  }
  const at =
    afterLastFindingsTable(out) ?? fallbackInsertPoint(out) ?? out.length;
  out.splice(
    at,
    0,
    "",
    headingLine,
    "",
    EARLIER_STACK_PRS_EXPLAINER,
    "",
    ...entries.map(earlierStackBullet),
  );
}

/**
 * renderEarlierStackSection renders ancestor-attributed findings as the
 * standalone runner-owned "Findings in earlier stack PRs" section (#1366).
 * Returns "" when there are zero ancestor-attributed findings.
 */
export function renderEarlierStackSection(
  findings: Finding[] | undefined,
): string {
  const entries = ancestorAttributedFindings(findings)
    .map(earlierStackEntryFromFinding)
    .filter((e): e is EarlierStackEntry => e !== null);
  if (entries.length === 0) return "";
  return [
    `## ${EARLIER_STACK_PRS_HEADING}`,
    "",
    EARLIER_STACK_PRS_EXPLAINER,
    "",
    ...entries.map(earlierStackBullet),
  ].join("\n");
}

/**
 * hasEarlierStackSection reports whether the summary already carries the
 * "Findings in earlier stack PRs" heading (dedupe guard for retried stages).
 */
export function hasEarlierStackSection(summary: string | undefined): boolean {
  if (!summary) return false;
  const headingLine = `## ${EARLIER_STACK_PRS_HEADING}`;
  return summary.split("\n").some((l) => l.trim() === headingLine);
}

// --- the Non-Issues section (BOOP-360, ADR-RETRO-C-04) ---------------------

// NonIssueEntry is one verified non-issue the reconciler renders under
// the "Non-Issues" section. `path` is the file the entry verifies — the
// anchor the kill filter's no-anchor exemption rides on (BOOP-360); it
// is optional because a verified non-issue can verify a whole-file or
// whole-run property with no single file to name.
export type NonIssueEntry = { path?: string; title: string; body: string };

// The heading the reconciler creates. The narrator's prompt names the
// section "Non-Issues (explicitly verified)" and summary_format
// collapses that heading into a details block, so the created heading
// matches that exact text and the merge accepts either spelling.
const NON_ISSUES_HEADING = "Non-Issues (explicitly verified)";
const NON_ISSUES_HEADING_RE = /^##\s+Non-?[Ii]ssues\b/;

// The one-line explainer under a created heading — same shape as the
// adjacent section's, so the STE linter's caps treat the two alike.
const NON_ISSUES_EXPLAINER =
  "These checks were run during this review and passed. " +
  "None of them needs a change.";

// collectNonIssues projects the verified non-issues the summary must
// render, in emit order. The projection is minimal on purpose: the
// section carries the verified file and the verification statement, not
// the tier machinery — a non-issue has no tier, which is the point of
// the kind flag (BOOP-360).
function collectNonIssues(findings: Finding[]): NonIssueEntry[] {
  const out: NonIssueEntry[] = [];
  for (const f of findings || []) {
    if (!f || f.kind !== "non-issue") continue;
    out.push({
      ...(typeof f.path === "string" && f.path ? { path: f.path } : {}),
      title: f.title || "",
      body: f.body || "",
    });
  }
  return out;
}

// nonIssueBullet renders one verified non-issue as the section's bullet:
// the backticked verified file when the entry names one, then the first
// line of the body (the verification statement), falling back to the
// title and capped the way the adjacent bullet caps a body.
function nonIssueBullet(entry: NonIssueEntry): string {
  const body = (
    ((entry.body || "").split("\n")[0] ?? "").trim() ||
    (entry.title || "").trim()
  ).slice(0, 300);
  const loc = entry.path ? `\`${entry.path}\` — ` : "";
  return `- ${loc}${body}`;
}

// placeNonIssuesSection renders the verified non-issues into `out`.
// When the narrator already wrote a Non-Issues section (either spelling),
// the bullets append at that section's end so the narrator's own bullets
// keep their order; otherwise the section is created after the adjacent
// bucket when one rendered, else after the last Findings table, else
// before the first prose heading — the reading order the walk route
// enforces. The narrator may also have described the same verification
// in its own prose; the reconciler does not rewrite narrator prose (see
// the module header), so the section can carry both wordings rather
// than guess at a prose-level dedupe.
function placeNonIssuesSection(out: string[], entries: NonIssueEntry[]): void {
  const headingAt = out.findIndex((l) => NON_ISSUES_HEADING_RE.test(l ?? ""));
  if (headingAt >= 0) {
    let end = headingAt + 1;
    while (end < out.length && !/^##\s/.test(out[end] ?? "")) end += 1;
    out.splice(end, 0, "", ...entries.map(nonIssueBullet));
    return;
  }
  const adjacentAt = out.findIndex((l) => l.trim() === `## ${ADJACENT_HEADING}`);
  if (adjacentAt >= 0) {
    let end = adjacentAt + 1;
    while (end < out.length && !/^##\s/.test(out[end] ?? "")) end += 1;
    out.splice(
      end,
      0,
      "",
      `## ${NON_ISSUES_HEADING}`,
      "",
      NON_ISSUES_EXPLAINER,
      "",
      ...entries.map(nonIssueBullet),
    );
    return;
  }
  const at =
    afterLastFindingsTable(out) ?? fallbackInsertPoint(out) ?? out.length;
  out.splice(
    at,
    0,
    "",
    `## ${NON_ISSUES_HEADING}`,
    "",
    NON_ISSUES_EXPLAINER,
    "",
    ...entries.map(nonIssueBullet),
  );
}

// renderNonIssuesSection is the string-in/string-out seam the early-return
// path shares with the walk: split, place, join — the same shape
// appendAdjacentObservations gives the narrate stage's route.
function renderNonIssuesSection(
  summary: string,
  entries: NonIssueEntry[],
): string {
  if (!summary) return summary || "";
  const out = summary.split("\n");
  placeNonIssuesSection(out, entries);
  return out.join("\n");
}

// --- the Also flagged (not inlined) section (BOOP-82) ----------------------
//
// The 8-inline review-comment bound is a deliberate noise bound, but
// before BOOP-82 it was also a visibility bound: a canonical finding
// with neither a posted inline comment nor a kept Findings-table row
// existed only in the artifact bundle. This section renders the
// invisible set — the 2026-09-17 retro measured 38% of product#23929's
// findings invisible on GitHub. The section is runner-owned (every row
// is derived from the reconciler's canonicalFolded report, never from
// narrator prose), which is why the placement check exempts it.

// The section's heading. github/comments.ts's placement check
// (dropUnreferencedPathLineRefs) exempts exactly this heading's section,
// and summary_format.ts's presented-form rewrite matches it — one
// spelling, imported by both, so the three readers cannot drift apart.
export const ALSO_FLAGGED_HEADING = "Also flagged (not inlined)";

// OVERFLOW_MAX_ROWS caps the section. Past 12 rows the author is
// reading a second findings table, not a pointer; the remainder stays
// in the artifact bundle (findings.json's ledger) and the section says
// so with a pointer line.
export const OVERFLOW_MAX_ROWS = 12;

// OverflowEntry is one canonical finding the posted summary shows
// neither as a Findings-table row nor as a posted inline comment — the
// invisible set BOOP-82 renders. `id` is the canonical Finding.id (the
// ledger's cross-reference key, findings.json's posted[].id);
// `severity` / `title` come off the same finding. The narrate stage
// builds these from the reconciler's canonicalFolded report.
export type OverflowEntry = {
  id: string;
  severity: string;
  path: string;
  line: number;
  title: string;
};

// The tier word map lives in table_row.ts, beside the row grammar:
// the writer (alsoFlaggedRow below) and the reader
// (parseAlsoFlaggedRow) must not be able to drift apart on the four
// spellings.

// escapeCellText keeps assembled text from breaking the table: a pipe
// would split the cell, a newline would split the row.
function escapeCellText(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

// alsoFlaggedRow renders one entry as the section's table row. The
// grammar mirrors the Findings table's four cells, but two details are
// deliberately its own:
//   - the id cell is permissive: a canonical Finding.id is
//     expert-minted ("api-1s-deadline"), not the narrator's `F2`
//     shape, so the narrator's ROW_RE must not be the parser here
//     (summary_format.ts reads this section with its own row regex);
//   - the header row names the third column "Location", not
//     "File : Line", so ROW_HEADER_RE cannot claim this table as a
//     Findings-table span (dropFindingsRows and the walk must never
//     touch it).
// An entry without a resolvable anchor renders the "no anchor" cell —
// BOOP-79's salvage residue lands there once that path exists.
function alsoFlaggedRow(entry: OverflowEntry): string {
  const hasAnchor =
    typeof entry.path === "string" &&
    entry.path !== "" &&
    Number.isInteger(entry.line) &&
    entry.line > 0;
  const location = hasAnchor ? `${entry.path}:${entry.line}` : "no anchor";
  const tier = TIER_WORD[entry.severity] || TIER_WORD.info;
  const title = escapeCellText((entry.title || "").split("\n")[0] ?? "");
  const id = escapeCellText(entry.id) || "(no id)";
  return `| ${id} | ${tier} | \`${location}\` | ${title || "—"} |`;
}

// ALSO_FLAGGED_EXPLAINER is the one-liner under the heading. Two short
// sentences — the STE linter runs on the finished summary, so the
// section's prose obeys the same caps the narrator's does.
const ALSO_FLAGGED_EXPLAINER =
  "These findings carry neither an inline comment nor a Findings-table " +
  "row. They are listed here so nothing the review posted goes unread.";

// The section's table header. Deliberately NOT the Findings-table
// header spelling (`File : Line`): ROW_HEADER_RE claims that shape for
// the Findings-table spans, and this table must stay outside them.
const ALSO_FLAGGED_TABLE_HEADER = "| ID | Tier | Location | Summary |";
const ALSO_FLAGGED_TABLE_SEPARATOR = "|----|------|----------|---------|";

// alsoFlaggedRows renders the section's data rows. The cap is enforced
// here, at the render boundary: the section physically cannot exceed
// OVERFLOW_MAX_ROWS rows, whatever the caller passes. The narrate stage
// slices the candidate list with the same constant, so what it counts
// as folded stays in step with what this renders.
function alsoFlaggedRows(entries: OverflowEntry[]): string[] {
  return entries.slice(0, OVERFLOW_MAX_ROWS).map(alsoFlaggedRow);
}

// alsoFlaggedPointer is the bundle pointer when candidates overflowed
// the cap; empty when everything rendered.
function alsoFlaggedPointer(hiddenCount: number): string[] {
  return hiddenCount > 0
    ? ["", `…and ${hiddenCount} more in the artifact bundle's findings ledger (findings.json).`]
    : [];
}

// alsoFlaggedBlock assembles the create path's lines: heading,
// explainer, table, and the bundle pointer.
function alsoFlaggedBlock(entries: OverflowEntry[], hiddenCount: number): string[] {
  return [
    `## ${ALSO_FLAGGED_HEADING}`,
    "",
    ALSO_FLAGGED_EXPLAINER,
    "",
    ALSO_FLAGGED_TABLE_HEADER,
    ALSO_FLAGGED_TABLE_SEPARATOR,
    ...alsoFlaggedRows(entries),
    ...alsoFlaggedPointer(hiddenCount),
  ];
}

// placeAlsoFlaggedSection renders the section into `out`. The contract
// slot is "after ## Inline comments, before ## Non-Issues": the anchor
// is the Non-Issues heading — the narrator's section order is TL;DR /
// Findings / Inline comments / Non-Issues / does-well, so inserting
// before Non-Issues lands directly after Inline comments wherever the
// narrator wrote one. Without a Non-Issues heading the section sits
// before "What this PR does well"; with neither, at the body's end. A
// narrator that wrote the heading itself (no prompt asks it to, but
// stay defensive) gets the rows appended at its end — the same merge
// rule the Adjacent section applies.
function placeAlsoFlaggedSection(
  out: string[],
  entries: OverflowEntry[],
  hiddenCount: number,
): void {
  const heading = `## ${ALSO_FLAGGED_HEADING}`;
  const block = alsoFlaggedBlock(entries, hiddenCount);
  const headingAt = out.findIndex((l) => l.trim() === heading);
  if (headingAt >= 0) {
    let end = headingAt + 1;
    while (end < out.length && !/^##\s/.test(out[end] ?? "")) end += 1;
    // The narrator's own section keeps its prose; only the rows (and
    // the pointer) append — the block's heading + explainer belong to
    // the create path, and merging them would double the heading.
    out.splice(end, 0, "", ...alsoFlaggedRows(entries), ...alsoFlaggedPointer(hiddenCount));
    return;
  }
  const at = beforeFirstHeading(out);
  // One blank line before the heading; skip it when the line above the
  // insert point is already blank so two blanks never stack.
  const needsBlank = at > 0 && (out[at - 1] ?? "").trim() !== "";
  out.splice(at, 0, ...(needsBlank ? [""] : []), ...block);
}

// appendAlsoFlaggedSection is the string-in/string-out seam the narrate
// stage calls after the unanchored fold has run — the fold's exclusions
// must be known before the invisible set is final, so the section is
// appended to the already-reconciled summary, the same route
// appendAdjacentObservations gives the narrate stage's adjacent route.
export function appendAlsoFlaggedSection(
  summary: string,
  entries: OverflowEntry[],
  hiddenCount = 0,
): string {
  if (!summary || entries.length === 0) return summary || "";
  const out = summary.split("\n");
  placeAlsoFlaggedSection(out, entries, hiddenCount);
  return out.join("\n");
}

// inlineCellSummary flattens an inline body into one table cell:
// first line, trimmed, capped so a long comment can't blow out
// the table's column width.
// inlineCellSummary flattens an inline body into one table cell:
// first line, trimmed, capped so a long comment can't blow out
// the table's column width. Pipes are escaped AFTER the cap so a
// body like "use `a | b` here" cannot split the synthesized row's
// cell structure — the row must stay a valid 4-cell GFM row
// regardless of what the inline comment contains.
function inlineCellSummary(body: string): string {
  const first = ((body || "").split("\n")[0] ?? "").trim();
  const capped = first.length > 120 ? `${first.slice(0, 119)}…` : first;
  return capped.replace(/\|/g, "\\|");
}

// synthesizeRowsFromInlines builds Findings-table data rows from
// the inline comments when the narrator's table kept nothing.
// Tier + id resolution per inline:
//   - a `narratorId` tag (or the position-based fallback in
//     buildInlineIndex) that maps to a canonical finding gets the
//     canonical id + tier;
//   - anything else (invented prefix, out-of-range id, untagged
//     inline with no canonical match) gets the inline's own id
//     (or I<n>) with the Info tier — the table mirrors what is
//     on the diff, and Info is the honest tier for a comment the
//     canonical findings cannot classify.
// The path:line is always the inline's own — it is the location
// the comment actually posts at, which is the point of this
// backfill (boop-210-5's rule in reverse: the table mirrors the
// diff).
//
// Returns the canonical findings (by object identity) the synthesized
// rows represent, plus their narrator id + path, alongside the rows: a
// synthesized row IS a comment row for that finding, so the fold
// computation must not record the finding as folded (2026-09-16 review,
// F1). Unmapped inlines (I<n> fallbacks) represent no canonical finding.
//
// BOOP-361: an inline that maps to a canonical finding OUTSIDE the
// changed-file set cannot carry a tier, so it does not become a table
// row. It is routed to the adjacent bucket (`adjacent` /
// `adjacentFindings`) the caller renders under "Adjacent observations".
function synthesizeRowsFromInlines(
  findings: Finding[],
  inlines: InlineProjection[],
  changedFiles?: string[],
  alreadyAdjacent?: Set<Finding>,
): {
  rows: string[];
  // The canonical findings the synthesized rows represent, by object
  // identity. Identity (not id) is intentional: a duplicated canonical
  // id must not let two findings mask each other in the fold ledger
  // (see ReconcileLedger).
  canonicalFindings: Finding[];
  keptRows: Array<{ narratorId: string; path: string }>;
  // Inlines whose canonical finding is out of scope: rendered as
  // adjacent bullets, never as tiered rows.
  adjacent: AdjacentEntry[];
  adjacentFindings: Finding[];
} {
  const scopeSet =
    changedFiles && changedFiles.length > 0 ? new Set(changedFiles) : null;
  const index = indexBySeverity(findings);
  const byId = buildInlineIndex(findings, inlines);
  // Invert byId so untagged inlines resolve to their mapped id. Key on
  // path:line:body, the comment's identity. For a shared key
  // `buildInlineIndex` runs the tag pass first and the positional pass
  // last, so the positional mapping is what an untagged twin reads — the
  // twin test pins that ordering.
  const inlineKeyToId = new Map<string, string>();
  for (const [id, c] of byId) {
    inlineKeyToId.set(commentKey(c), id);
  }

  // One inline per comment identity. Preference, best first:
  //   1. a tag that resolves to a canonical finding (the narrator's
  //      explicit label),
  //   2. an untagged inline (its positional mapping),
  //   3. a tag that fits no narrator-id shape or resolves to nothing.
  // Without the ordering a malformed (`B-1a`) or out-of-range (`B9`) tag
  // could suppress the untagged twin whose positional mapping is the
  // only correct one.
  const rank = (c: InlineProjection): number => {
    if (tagResolvesToFinding(c.narratorId, index)) return 0;
    return c.narratorId ? 2 : 1;
  };
  const chosen = new Map<string, InlineProjection>();
  // First-seen comment-identity order, not rank order; `chosen` holds the
  // best-ranked inline per key.
  const emissionOrder: string[] = [];
  for (const c of inlines || []) {
    if (!isValidInline(c)) continue;
    const key = commentKey(c);
    const prev = chosen.get(key);
    if (prev == null) {
      chosen.set(key, c);
      emissionOrder.push(key);
    } else if (rank(c) < rank(prev)) {
      chosen.set(key, c);
    }
  }

  const rows: string[] = [];
  const canonicalFindings: Finding[] = [];
  const keptRows: Array<{ narratorId: string; path: string }> = [];
  const adjacent: AdjacentEntry[] = [];
  const adjacentFindings: Finding[] = [];
  const seenIds = new Set<string>();
  let fallbackCounter = 0;
  for (const key of emissionOrder) {
    const c = chosen.get(key);
    if (!c) continue;
    // The narrator's own tag, normalized through the shared parser, so a
    // `B-1`/`b1` label resolves here exactly as `buildInlineIndex` keyed
    // it. Otherwise fall to the id the index derived.
    let narratorId = parseNarratorTag(c.narratorId) || inlineKeyToId.get(key) || "";
    if (!narratorId) {
      fallbackCounter += 1;
      narratorId = `I${fallbackCounter}`;
    }
    if (seenIds.has(narratorId)) continue;
    seenIds.add(narratorId);

    let tier: Severity = "info";
    const idMatch = /^([A-Za-z]+)(\d+)$/.exec(narratorId);
    if (idMatch && idMatch[1] && idMatch[2]) {
            const matched = lookupById(index, idMatch[1], Number(idMatch[2]), byId);
      if (matched) {
        // BOOP-361: the mapped finding's anchor sits outside the
        // changed-file set. No tier applies to it, so the inline renders
        // as an adjacent bullet instead of a table row. The membership
        // reads the same shared expression the walk branch reads
        // (BOOP-361 review round 2, F1): a snippet-carrying inline the
        // anchoring layer resolved onto a changed line keeps its tier
        // here too — the table keeping nothing must not change the
        // answer the walk would have given. And when the walk already
        // demoted this finding, the bullet exists: an identity check —
        // never a path guess, two findings can share a path — skips the
        // re-render the backfill would otherwise add beside it
        // (BOOP-361 review round 2, the O1 twin fixture).
        // #1366: never synthesize a Findings table row for a finding
        // positively attributed to an earlier stack PR (it renders under
        // "Findings in earlier stack PRs").
        if (earlierStackEntryFromFinding(matched.finding)) {
          continue;
        }
        const anchorPath = adjacentAnchorPath(matched.finding, matched.inline);
        if (scopeSet && !scopeSet.has(anchorPath)) {
          if (!alreadyAdjacent?.has(matched.finding)) {
            adjacent.push({ path: matched.finding.path as string, body: c.body });
            adjacentFindings.push(matched.finding);
          }
          continue;
        }
        tier = matched.finding.severity;
        canonicalFindings.push(matched.finding);
        keptRows.push({ narratorId, path: c.path });
      }
    }
    const pathLine = `${c.path}:${c.line}`;
    rows.push(
      `| ${narratorId} | ${SEVERITY_TIER[tier]} | \`${pathLine}\` | ${inlineCellSummary(c.body)} |`,
    );
  }
  return { rows, canonicalFindings, keptRows, adjacent, adjacentFindings };
}

// A rendered summary row, as the attribution check sees it: the
// finding id the row claims to describe plus the row's own text.
// Purely mechanical — the id is the row's first cell, the text is
// the whole row — so the decision judges what the author actually
// reads rather than a re-derivation of it.
export type RenderedRow = { id: string; rendered: string };

// The id cell is any word-ish token, so `F-1` and `a_2.b` both
// match. A cell that is nothing but `-` and spaces is a markdown
// separator and is excluded by the lookahead.
const SUMMARY_ROW_RE = /^\|\s*(?!-+(?:\s*\|))([A-Za-z0-9][A-Za-z0-9._-]*)\s*\|(.*)$/;

// extractSummaryRows pulls the triage table's body rows out of a
// rendered summary. The header row and the `---` separator are
// skipped — neither names a finding — as is any row with no id
// cell: there is nothing to attribute it to.
export function extractSummaryRows(summary: string): RenderedRow[] {
  const out: RenderedRow[] = [];
  for (const line of (summary || "").split("\n")) {
    const m = SUMMARY_ROW_RE.exec(line.trim());
    if (!m?.[1]) continue;
    out.push({ id: m[1], rendered: line.trim() });
  }
  // The first match is the header when a table is present; drop it
  // only when a body row follows, so a summary with no table still
  // yields nothing rather than silently losing a real row.
  if (out.length > 1) out.shift();
  return out;
}

// DropResult: the summary with the unanchorable findings' rows removed,
// plus how many rows went. The module spells counts as row verbs
// (rowsSeen, rowsPatched, rowsDropped) and collections as plurals; the
// run log uses rowsDropped as its key.
export type DropResult = {
  summary: string;
  rowsDropped: number;
};

// FindingsTableSpan: one Findings table in a summary. `headerIndex` is
// the ROW_HEADER_RE line; `separatorIndex` is null when the flavor
// omitted the `|---|` row; `[rowStartIndex, rowEndIndex)` are line
// indexes into the same array the caller passed in, `rowEndIndex`
// exclusive and pointing at the line that broke the table (a blank
// line, a heading, or a non-table line).
type FindingsTableSpan = {
  headerIndex: number;
  separatorIndex: number | null;
  rowStartIndex: number;
  rowEndIndex: number;
};

// findingsTableSpanAt measures the table whose header sits at
// `headerIndex`, or null when the header is not followed by a table.
// Three shapes a header can take:
//   1. Header + `|---|---|...|` separator + data rows
//   2. Header + data rows (no separator; some markdown flavors omit it)
//   3. Header only (empty next line — empty table, an empty row range)
function findingsTableSpanAt(
  lines: string[],
  headerIndex: number,
): FindingsTableSpan | null {
  const next = lines[headerIndex + 1] ?? "";
  const isSeparator = /^\|[\s-:|]+\|\s*$/.test(next);
  const isDataLine = /^\|/.test(next) && !isSeparator;
  const isTableStart = isSeparator || isDataLine || next.trim() === "";
  if (!isTableStart) return null;
  const rowStartIndex = headerIndex + (isSeparator ? 2 : 1);
  let rowEndIndex = rowStartIndex;
  // Data rows run until a blank line, a heading, or a non-table line
  // breaks the table.
  while (rowEndIndex < lines.length) {
    const dataLine = lines[rowEndIndex] ?? "";
    if (!dataLine.trim() || /^#{1,6}\s/.test(dataLine) || !/^\|/.test(dataLine)) break;
    rowEndIndex += 1;
  }
  return {
    headerIndex,
    separatorIndex: isSeparator ? headerIndex + 1 : null,
    rowStartIndex,
    rowEndIndex,
  };
}

// afterLastFindingsTable locates the position just after the last
// Findings table in `out` — the reading order the walk route enforces
// (adjacent findings above the praise sections). Null when the body
// carries no Findings table; the caller falls back to the first prose
// heading, then the body's end.
// Function-declaration hoisting lets placeAdjacentSection read it.
function afterLastFindingsTable(out: string[]): number | null {
  const spans = findingsTableSpans(out);
  const last = spans[spans.length - 1];
  return last ? last.rowEndIndex : null;
}

// fallbackInsertPoint locates where a fresh section goes when the body
// carries no Findings table at all: before the first heading after the
// TL;DR section, so the reading order matches the table-derived path
// (adjacent findings above the prose sections) instead of landing below
// the praise (BOOP-361 review round 2, F3). Null when the body has no
// headings to sit before.
function fallbackInsertPoint(out: string[]): number | null {
  const tldrAt = out.findIndex((l) => /^##\s+TL;DR/i.test(l.trim()));
  const start = tldrAt >= 0 ? tldrAt + 1 : 0;
  for (let i = start; i < out.length; i += 1) {
    if (/^##\s/.test(out[i] ?? "")) return i;
  }
  return null;
}

// findingsTableSpans locates every Findings table in `lines`. This is
// the one table grammar: reconcileSummary reconciles the rows inside
// these spans and dropFindingsRows drops only rows inside them, so a
// pipe-led line outside a Findings table is invisible to both. The drop
// scoping matters: a lookalike row in another section must never be
// deleted on an id match.
//
// The spans index into the caller's `lines` array rather than a private
// split, so a caller that normalizes its own split (CRLF handling, a
// trailing-newline rule) keeps the locator and its own rows in step.
function findingsTableSpans(lines: string[]): FindingsTableSpan[] {
  const spans: FindingsTableSpan[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!ROW_HEADER_RE.test(lines[i] ?? "")) {
      i += 1;
      continue;
    }
    const span = findingsTableSpanAt(lines, i);
    if (!span) {
      i += 1;
      continue;
    }
    spans.push(span);
    // The row range swallows every `|`-led line, including a lookalike
    // header; consumers iterate the range rather than re-testing the
    // break conditions.
    i = span.rowEndIndex;
  }
  return spans;
}

// dropFindingsRows removes the Findings-table row an unanchorable
// comment positively owns, so the finding is rendered once — in the
// prose section the caller appends — instead of a table row with a
// stripped File : Line cell beside the same body in prose.
//
// Ownership requires an id on both sides. The drop fires only when
//   - the comment carries a finding id that names a row in a Findings
//     table, and
//   - no anchored inline claims that same id. A duplicated narrator id
//     (the same id on an anchored comment and an unanchorable one)
//     means the row belongs to the anchored finding — the reconciler
//     pinned it to the anchored inline's path:line — so deleting it
//     would lose a live finding while the fold re-adds the unanchorable
//     body.
//
// An untagged (legacy) comment is never a drop candidate. A shared path
// proves proximity, not ownership: dropping by path can delete a
// finding whose own inline never anchored, and nothing guarantees that
// finding reaches the fold. The duplicate prose entry the caller
// produces instead is recoverable; a deleted row is not.
export function dropFindingsRows(
  summary: string,
  // The two lists are named at the call site: they share a type, so a
  // positional signature would let a swap compile.
  comments: { unanchored: InlineProjection[]; anchored: InlineProjection[] },
): DropResult {
  const anchoredIds = new Set(
    comments.anchored
      .map((c) => c.narratorId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const ids = new Set(
    comments.unanchored
      .map((c) => c.narratorId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .filter((id) => !anchoredIds.has(id)),
  );
  if (ids.size === 0) return { summary, rowsDropped: 0 };
  const lines = summary.split("\n");
  const droppable = new Set<number>();
  for (const span of findingsTableSpans(lines)) {
    for (let j = span.rowStartIndex; j < span.rowEndIndex; j += 1) droppable.add(j);
  }
  const kept = lines.filter((line, index) => {
    if (!droppable.has(index)) return true;
    const row = parseFindingsRow(line);
    if (!row) return true;
    return !ids.has(`${row.idPrefix}${row.idNumber}`);
  });
  return { summary: kept.join("\n"), rowsDropped: lines.length - kept.length };
}

// ReconcileLedger: the mutable state the walk and the synthesis pass
// accumulate and the fold computation reads. `keptRowList` /
// `keptCanonicalFindings` record what the posted table still represents;
// `droppedPathLines` / `reconcilerDroppedIds` attribute a gap to the
// RECONCILER rather than to the narrator, so the ledger-vs-comment gap
// names its cause (2026-09-16 review, F1).
//
// `keptCanonicalFindings` holds Finding objects, not ids. A canonical id is
// minted by the expert model and nothing dedupes it, so two findings can
// share one; keying by identity stops a duplicate from marking its twin
// kept and dropping it from the fold record.
//
// `adjacentFindings` (BOOP-361) holds the Finding objects the reconciler
// moved to the "Adjacent observations" section. The fold computation
// skips them: the finding IS rendered — just not as a tiered table row —
// so recording it as folded would misreport a move as a merge.
//
// Exported with computeCanonicalFolded as the seam a direct ledger test
// uses: `reconcilerDroppedIds` is only written by the walk's defensive
// drop, which indexBySeverity currently makes unreachable, so its
// contract cannot be pinned through reconcileSummary.
export type ReconcileLedger = {
  // Kept table rows, as (narrator row label, path) pairs.
  keptRowList: Array<{ narratorId: string; path: string }>;
  // The Finding objects the posted table represents, by object identity
  // (see the note above).
  keptCanonicalFindings: Set<Finding>;
  // The path:line anchors a dropped row claimed. Values are the row's
  // raw `path:line` string, the same space computeCanonicalFolded reads
  // against a canonical finding's `${path}:${line}`.
  droppedPathLines: Set<string>;
  // Canonical `Finding.id` values (e.g. "B-1"), NOT narrator row labels
  // ("B1"). A narrator label here compiles cleanly but never matches the
  // fold computation's canonical id, silently reclassifying a reconciler
  // drop as a narrator fold. This set must hold canonical Finding.id
  // values.
  reconcilerDroppedIds: Set<string>;
  // The Finding objects the posted summary represents under the
  // "Adjacent observations" section, by object identity (BOOP-361).
  adjacentFindings: Set<Finding>;
  // The Finding objects the posted summary represents under the
  // "Findings in earlier stack PRs" section, by object identity (#1366).
  earlierStackFindings?: Set<Finding>;
};

// recordKept records a kept row and the canonical finding it represents,
// so the fold computation does not count that finding as folded.
function recordKept(ledger: ReconcileLedger, narratorId: string, finding: Finding): void {
  ledger.keptRowList.push({ narratorId, path: finding.path as string });
  ledger.keptCanonicalFindings.add(finding);
}

// recordDropped records the reconciler's own drop of a row that resolved
// to a canonical finding, or claimed that finding's exact path:line with
// an unresolvable id. The fold computation uses it to attribute the gap
// to the reconciler rather than to the narrator's prose choice.
//
// `canonicalId` is the finding's own id, not the narrator's row label
// (`InlineProjection.narratorId`).
function recordDropped(ledger: ReconcileLedger, pathLine: string, canonicalId: string): void {
  ledger.droppedPathLines.add(pathLine);
  ledger.reconcilerDroppedIds.add(canonicalId);
}

// EmptyTableSlot: where a walked Findings table that kept no row ended,
// so synthesized rows can be spliced in. The insert position and whether
// the table carried a `|---|` row describe one fact, so they travel
// together.
type EmptyTableSlot = { insertAt: number; hadSeparator: boolean };

// backfillFromInlines is step 6: when the walked table kept no row — every
// row dropped — the inline comments become the posted Findings table. A
// comment already carries the path:line it posts at, so the table mirrors
// the diff. `keptRowCount` is seen-minus-dropped, so a copy-through
// (unparseable) data line also suppresses the backfill even though the
// ledger records no row for it. Inlines without a usable path:line are
// skipped: the row must anchor to the diff to be worth anything.
//
// Returns the number of synthesized rows. The ledger is written after
// the rows are placed, which keeps the bookkeeping behind the comment if
// placement throws — it does not guard against a future early return
// inside placement. A synthesized row IS a comment row for that finding,
// and the fold computation must not record it as folded (2026-09-16
// review, F1). A synthesized comment whose canonical finding is out of
// scope (BOOP-361) becomes an adjacent bullet instead: it is collected
// into the caller's `adjacent` list and its finding into the ledger's
// adjacent set, and it never becomes a tiered row.
function backfillFromInlines(args: {
  findings: Finding[];
  inlineComments: InlineProjection[] | undefined;
  keptRowCount: number;
  ledger: ReconcileLedger;
  out: string[];
  emptyTable: EmptyTableSlot | null;
  changedFiles: string[] | undefined;
  adjacent: AdjacentEntry[];
}): number {
  const { findings, inlineComments, keptRowCount, ledger, out, emptyTable } = args;
  if (keptRowCount !== 0 || !inlineComments || inlineComments.length === 0) return 0;
  const synth = synthesizeRowsFromInlines(
    findings,
    inlineComments,
    args.changedFiles,
    // The walk's adjacent + earlier-stack ledger: a finding already
    // demoted to a runner-owned section must not be re-rendered here.
    new Set([
      ...args.ledger.adjacentFindings,
      ...(args.ledger.earlierStackFindings ?? []),
      ...ancestorAttributedFindings(findings),
    ]),
  );
  if (synth.rows.length === 0 && synth.adjacent.length === 0) return 0;
  if (synth.rows.length > 0) placeSynthesizedRows(out, synth.rows, emptyTable);
  for (const finding of synth.canonicalFindings) ledger.keptCanonicalFindings.add(finding);
  for (const finding of synth.adjacentFindings) ledger.adjacentFindings.add(finding);
  ledger.keptRowList.push(...synth.keptRows);
  args.adjacent.push(...synth.adjacent);
  return synth.rows.length;
}

// placeSynthesizedRows inserts the synthesized Findings rows into `out`:
// at the slot of a walked table that kept no row, under an existing
// `## Findings` heading, or as a fresh section. The caller records the
// ledger only after this returns. That ordering is throw-safe, not
// placement-proof: an early return added here would still be followed by
// the ledger write.
function placeSynthesizedRows(
  out: string[],
  rows: string[],
  emptyTable: EmptyTableSlot | null,
): void {
  if (emptyTable != null) {
    out.splice(
      emptyTable.insertAt,
      0,
      // A walked table without a `|---|` row would leave the synthesized
      // data rows floating under a bare header — invalid GFM. Insert the
      // canonical separator with them.
      ...(emptyTable.hadSeparator ? [] : [SYNTH_TABLE_SEPARATOR]),
      ...rows,
    );
    return;
  }
  const headingAt = out.findIndex((l) => /^##\s+Findings\s*$/.test(l.trim()));
  if (headingAt >= 0) {
    const nextLine = out[headingAt + 1] ?? "";
    const needBlank = nextLine.trim() !== "";
    // When a blank line already separates the heading from what follows,
    // keep it between the heading and the table (insert after it). When
    // the heading runs straight into prose, add the blank.
    out.splice(
      headingAt + 1 + (needBlank ? 0 : 1),
      0,
      ...(needBlank ? [""] : []),
      SYNTH_TABLE_HEADER,
      SYNTH_TABLE_SEPARATOR,
      ...rows,
    );
    return;
  }
  out.push(
    "",
    "## Findings",
    "",
    SYNTH_TABLE_HEADER,
    SYNTH_TABLE_SEPARATOR,
    ...rows,
  );
}

// computeCanonicalFolded derives the dedupe record: the canonical
// findings the posted table no longer represents. A finding absent from
// the ledger has no row; if the kept rows include exactly ONE row on the
// same path, that row is the recorded merge target. Findings without a
// path:line never enter the index, so they are prose-native by contract
// and never appear here.
//
// An adjacent finding (BOOP-361) is excluded: it IS rendered — under the
// "Adjacent observations" section — so a fold entry would misreport a
// scope move as a narrator merge.
//
// `method` separates the two ways a finding can lose its row:
//   - "narrator-fold"    — the narrator never gave it a row
//                          (merged into a sibling / prose).
//   - "reconciler-drop"  — the narrator DID emit a row for it
//                          (the row resolved to this finding, or
//                          claimed its exact path:line with an
//                          unresolvable id) and the walk dropped it.
//
// Exported as the seam a direct ledger test uses; see ReconcileLedger.
// It takes the findings and indexes them itself so a caller outside the
// module does not need the module-private Severity buckets.
export function computeCanonicalFolded(
  findings: Finding[],
  ledger: ReconcileLedger,
): DedupeRecordEntry[] {
  const index = indexBySeverity(findings);
  const canonicalFolded: DedupeRecordEntry[] = [];
  const tierOrder: Severity[] = ["blocking", "follow-up", "optional", "info"];
  for (const tier of tierOrder) {
    for (const f of index[tier] || []) {
      if (!f || ledger.keptCanonicalFindings.has(f)) continue;
      if (ledger.adjacentFindings.has(f)) continue;
      if (ledger.earlierStackFindings?.has(f)) continue;
      const siblingIds = new Set(
        ledger.keptRowList.filter((r) => r.path === f.path).map((r) => r.narratorId),
      );
      const reconcilerDropped =
        ledger.reconcilerDroppedIds.has(f.id) ||
        ledger.droppedPathLines.has(`${f.path}:${f.line}`);
      canonicalFolded.push({
        id: f.id,
        path: f.path as string,
        line: f.line as number,
        foldedInto: siblingIds.size === 1 ? (siblingIds.values().next().value as string) : null,
        method: reconcilerDropped ? "reconciler-drop" : "narrator-fold",
      });
    }
  }
  return canonicalFolded;
}

// emptySeverityClaims is the zero report used before the TL;DR gate
// has run. Every return path carries one so readers never have to
// treat the field as optional.
function emptySeverityClaims(): SeverityClaimReport {
  return {
    canonicalBlocking: 0,
    claims: [],
    countRewritten: 0,
    headerRewritten: 0,
    rowsAppended: 0,
    appendedIds: [],
    appendedRows: [],
    gaps: [],
  };
}

// SeverityClaimPassOptions keeps the scope and inline lookups named at
// the call site. A missing inline map is meaningful (the early paths
// have no inline index), but it must not be confused with a missing
// scope by position.
type SeverityClaimPassOptions = {
  scope?: ReadonlySet<string> | null;
  inlineById?: ReadonlyMap<string, InlineProjection> | null;
};

// claimAnchor is the one membership anchor for the TL;DR gate. The
// table walk uses a snippet-backed inline's resolved path; the count
// and the appended-row routing must use it too, or a renamed-file
// blocker can count as a blocker yet render as an Adjacent bullet.
function claimAnchor(
  index: Record<Severity, Finding[]>,
  finding: Finding,
  inlineById: ReadonlyMap<string, InlineProjection> | null | undefined,
): { path: string; line: number } {
  const inline = inlineById?.get(idFromFinding(index, finding));
  const path = adjacentAnchorPath(finding, inline);
  const anchored =
    inline?.existingCode?.trim() && typeof inline.path === "string"
      ? inline
      : undefined;
  return {
    path: typeof path === "string" ? path : "",
    line:
      anchored && Number.isInteger(anchored.line)
        ? anchored.line
        : typeof finding.line === "number"
          ? finding.line
          : 0,
  };
}

// severityClaimPass runs the BOOP-80 TL;DR gate against the same
// canonical index the table walk used. The caller owns the rows: this
// helper only reports what the prose named, so the walk's ledger stays
// the one owner of "what the posted table represents".
function severityClaimPass(
  summary: string,
  findings: Finding[],
  index: Record<Severity, Finding[]>,
  ledger: ReconcileLedger | null,
  options: SeverityClaimPassOptions = {},
): {
  summary: string;
  report: SeverityClaimReport;
  append: SeverityClaimAppend[];
} {
  const scope = options.scope ?? null;
  const inlineById = options.inlineById ?? null;
  const result = reconcileSeverityClaims(summary, findings, {
    canonicalBlocking: index.blocking.filter((f) => {
      const anchor = claimAnchor(index, f, inlineById).path;
      return isCountedBlockerAt(f, anchor) && (!scope || scope.has(anchor));
    }).length,
    tagByFinding: narratorTagIndex(findings),
    represented: ledger?.keptCanonicalFindings ?? new Set<Finding>(),
    adjacent: ledger?.adjacentFindings ?? new Set<Finding>(),
    anchorPath: (finding) => claimAnchor(index, finding, inlineById).path,
  });
  return {
    summary: result.summary,
    report: result.report,
    append: result.append,
  };
}

// appendedFindingsRow renders a row the TL;DR gate asked for. The
// shape is the Findings table's own four cells; the id is the
// narrator's canonical label, the tier the finding's canonical
// severity, and the anchor the ledger's path:line. The summary cell
// falls back to the body's first line when the finding has no title.
function appendedFindingsRow(
  narratorId: string,
  f: Finding,
  anchor: { path: string; line: number },
): string {
  const cell = escapeCellText(severityClaimRowTitle(f)) || "—";
  return (
    `| ${narratorId} | ${SEVERITY_TIER[f.severity]} | ` +
    `\`${anchor.path}:${anchor.line}\` | ${cell} |`
  );
}

// appendClaimRows adds the gate's rows at the end of the last Findings
// table. With no table it uses the same synthesis path the inline
// backfill uses, so the row lands under `## Findings` (or a fresh
// section) in the canonical grammar.
function appendClaimRows(out: string[], rows: string[]): void {
  if (rows.length === 0) return;
  const at = afterLastFindingsTable(out);
  if (at != null) {
    out.splice(at, 0, ...rows);
    return;
  }
  placeSynthesizedRows(out, rows, null);
}

export function reconcileSummary(
  summary: string,
  findings: Finding[],
  inlineComments?: InlineProjection[],
  changedFiles?: string[],
): ReconcileResult {
  if (!summary) {
    return {
      summary: "",
      report: {
        rowsSeen: 0,
        rowsPatched: 0,
        rowsDropped: 0,
        droppedSamples: [],
        rowsPatchedNoInline: 0,
        rowsPatchedNoInlineSamples: [],
        rowsSynthesized: 0,
        rowsAdjacent: 0,
        adjacentRows: [],
        nonIssuesRendered: 0,
        severityClaims: emptySeverityClaims(),
        appendedRows: [],
        canonicalFolded: [],
      },
    };
  }
  if (!findings || findings.length === 0) {
    // No ledger to compare against, but the TL;DR can still claim a
    // blocking count. The pass rewrites the number and records what
    // it could not resolve; there is nothing to append.
    const claims = severityClaimPass(summary, [], indexBySeverity([]), null);
    return {
      summary: claims.summary,
      report: {
        rowsSeen: 0,
        rowsPatched: 0,
        rowsDropped: 0,
        droppedSamples: [],
        rowsPatchedNoInline: 0,
        rowsPatchedNoInlineSamples: [],
        rowsSynthesized: 0,
        rowsAdjacent: 0,
        adjacentRows: [],
        nonIssuesRendered: 0,
        severityClaims: claims.report,
        appendedRows: [],
        canonicalFolded: [],
      },
    };
  }
  const index = indexBySeverity(findings);
  const totalIndexed =
    index.blocking.length + index["follow-up"].length + index.optional.length + index.info.length;
  if (totalIndexed === 0) {
    // No tiered findings — but the run may still have verified
    // non-issues (BOOP-360) or ancestor-attributed stack findings (#1366):
    // indexBySeverity excludes non-issues and line-less ancestor findings
    // on purpose, so an otherwise-empty run must not swallow those sections.
    const nonIssues = collectNonIssues(findings);
    let rendered =
      nonIssues.length > 0 ? renderNonIssuesSection(summary, nonIssues) : summary;
    const earlierBlock = renderEarlierStackSection(findings);
    if (earlierBlock && !hasEarlierStackSection(rendered)) {
      const outLines = rendered.split("\n");
      const entries = ancestorAttributedFindings(findings)
        .map(earlierStackEntryFromFinding)
        .filter((e): e is EarlierStackEntry => e !== null);
      placeEarlierStackSection(outLines, entries);
      rendered = outLines.join("\n");
    }
    const claims = severityClaimPass(rendered, findings, index, null);
    return {
      summary: claims.summary,
      report: {
        rowsSeen: 0,
        rowsPatched: 0,
        rowsDropped: 0,
        droppedSamples: [],
        rowsPatchedNoInline: 0,
        rowsPatchedNoInlineSamples: [],
        rowsSynthesized: 0,
        rowsAdjacent: 0,
        adjacentRows: [],
        nonIssuesRendered: nonIssues.length,
        severityClaims: claims.report,
        appendedRows: [],
        canonicalFolded: [],
      },
    };
  }
  // BOOP-361: the scope's changed-file set is the adjacent bucket's
  // definition — a finding whose path is outside it is not this PR's
  // code and cannot carry a PR tier (ADR-RETRO-C-03). Absent or empty,
  // the set says nothing about membership (the same rule the validator's
  // mechanical pass applies: doubt reviews more), so every finding
  // tiers as before and no section is rendered.
  const scopeSet =
    changedFiles && changedFiles.length > 0 ? new Set(changedFiles) : null;
  const inlineById = buildInlineIndex(findings, inlineComments);

  const lines = summary.split("\n");
  let out: string[] = [];
  let cursor = 0;
  let rowsSeen = 0;
  let rowsPatched = 0;
  let rowsDropped = 0;
  let rowsPatchedNoInline = 0;
  const droppedSamples: Array<{ narratorId: string; pathLine: string }> = [];
  const rowsPatchedNoInlineSamples: Array<{ narratorId: string; expected: string }> = [];
  // The adjacent bucket the walk and the synthesis pass fill, and the
  // section placement reads. See AdjacentEntry for the shape.
  const adjacent: AdjacentEntry[] = [];
  const adjacentRows: Array<{ narratorId: string; path: string }> = [];
  const earlierStack: EarlierStackEntry[] = [];
  let earlierStackRowCount = 0;
  // The ledger the walk and the synthesis pass accumulate, and the fold
  // computation reads. See ReconcileLedger for what each set owes the
  // dedupe record.
  const ledger: ReconcileLedger = {
    keptRowList: [],
    keptCanonicalFindings: new Set<Finding>(),
    droppedPathLines: new Set<string>(),
    reconcilerDroppedIds: new Set<string>(),
    adjacentFindings: new Set<Finding>(),
    earlierStackFindings: new Set<Finding>(),
  };
  // Position in `out` just after the first table that kept zero
  // rows — where synthesized rows go when the whole table came
  // up empty (step 6). Null when every table kept a row.
  // hadSeparator records whether that table carried a `|---|`
  // row: a header-only table (a shape the walk explicitly
  // anticipates) needs the separator inserted with the
  // synthesized rows, or the table renders as plain text.
  let firstEmptyTable: EmptyTableSlot | null = null;

  for (const span of findingsTableSpans(lines)) {
    for (; cursor < span.headerIndex; cursor += 1) {
      out.push(lines[cursor] ?? "");
    }
    out.push(lines[span.headerIndex] ?? "");
    if (span.separatorIndex != null) out.push(lines[span.separatorIndex] ?? "");
    const tableInsertAt = out.length;
    let keptThisTable = 0;
    for (let j = span.rowStartIndex; j < span.rowEndIndex; j += 1) {
      const dataLine = lines[j] ?? "";
      rowsSeen += 1;
      const row = parseFindingsRow(dataLine);
      if (!row) {
        out.push(dataLine);
        keptThisTable += 1;
        continue;
      }
      const rowNarratorId = row.id;
      const pathLine: string = row.line ? `${row.path}:${row.line}` : row.path;
      const matched = row.idPrefix && row.idNumber
        ? lookupById(index, row.idPrefix, Number(row.idNumber), inlineById)
        : undefined;
      if (!matched) {
        rowsDropped += 1;
        // The dropped row's claimed anchor: if a canonical
        // finding lives at this exact path:line and ends up
        // unrepresented, the gap is the reconciler's drop,
        // not a narrator fold (2026-09-16 review, F1).
        ledger.droppedPathLines.add(pathLine);
        if (droppedSamples.length < 5) {
          droppedSamples.push({ narratorId: rowNarratorId, pathLine });
        }
        continue;
      }
      const expectedTier = SEVERITY_TIER[matched.finding.severity];
      if (
        typeof matched.finding.path !== "string" ||
        !Number.isInteger(matched.finding.line)
      ) {
        // Defensive: indexBySeverity already filtered these out,
        // but a future caller might pass raw findings. Drop the
        // row rather than emit `path:undefined`. The row DID
        // resolve to a canonical finding, so the fold
        // computation must attribute the gap to the reconciler.
        rowsDropped += 1;
        recordDropped(ledger, pathLine, matched.finding.id);
        continue;
      }
      // Prefer the inline's path:line over the expert's.
      // The author sees the inline on the diff; the table
      // must mirror that, otherwise postReview's placement
      // check strips the cell (boop-210-5 incident).
      // When no inline matches this row's position, fall
      // back to the expert's pin (the canonical truth) but
      // surface it in `rowsPatchedNoInline` so the run log
      // makes the "table cell will be stripped" outcome
      // visible.
      const expectedPathLine =
        matched.inlinePathLine ||
        `${matched.finding.path}:${matched.finding.line}`;
      // BOOP-361: a finding whose row's anchor sits outside the run's
      // changed-file set cannot carry a PR tier (ADR-RETRO-C-03): it is
      // not this PR's code, so the row leaves the Findings table and
      // renders under "Adjacent observations" — no tier cell, no
      // tier-prefixed id. The bullet carries the canonical pin (path +
      // body), not the narrator's possibly-misrouted cells.
      //
      // The membership check reads the row's ANCHOR through the shared
      // helper, not a literal lookup on the canonical path (BOOP-361
      // review round 1, F2): the anchoring layer resolves a
      // snippet-carrying inline rename-followed or re-filed onto a
      // changed line, so a finding pinned at a renamed file's old path
      // keeps its tier when its inline anchors there — demoting it
      // would post an inline on a changed line beside a bullet calling
      // the file unchanged. Without a judged anchor the canonical pin
      // is the only membership signal.
      // #1366: a finding positively attributed to an earlier PR in the
      // stack leaves the Findings table and renders under the runner-owned
      // "Findings in earlier stack PRs" section naming the owning PR.
      const earlierEntry = earlierStackEntryFromFinding(matched.finding);
      if (earlierEntry) {
        if (!ledger.earlierStackFindings!.has(matched.finding)) {
          ledger.earlierStackFindings!.add(matched.finding);
          earlierStack.push(earlierEntry);
        }
        earlierStackRowCount += 1;
        continue;
      }
      const anchorPath = adjacentAnchorPath(matched.finding, matched.inline);
      if (scopeSet && !scopeSet.has(anchorPath)) {
        ledger.adjacentFindings.add(matched.finding);
        adjacentRows.push({ narratorId: rowNarratorId, path: matched.finding.path });
        adjacent.push({
          path: matched.finding.path,
          body: (matched.finding.body || "").trim(),
        });
        continue;
      }
      const expectedNarratorId = matched.narratorId;
      const tierOk = row.tierCell.trim() === expectedTier;
      const pathLineOk = pathLine === expectedPathLine;
      const idOk = rowNarratorId === expectedNarratorId;
      if (idOk && pathLineOk && tierOk) {
        out.push(dataLine);
        keptThisTable += 1;
        recordKept(ledger, expectedNarratorId, matched.finding);
        continue;
      }
      rowsPatched += 1;
      if (!matched.inlinePathLine) {
        rowsPatchedNoInline += 1;
        if (rowsPatchedNoInlineSamples.length < 5) {
          rowsPatchedNoInlineSamples.push({
            narratorId: expectedNarratorId,
            expected: expectedPathLine,
          });
        }
      }
      const newRow =
        `| ${expectedNarratorId} | ${expectedTier} | ` +
        `\`${expectedPathLine}\` | ${row.summary.trim()} |`;
      out.push(newRow);
      keptThisTable += 1;
      recordKept(ledger, expectedNarratorId, matched.finding);
    }
    if (keptThisTable === 0 && firstEmptyTable === null) {
      firstEmptyTable = {
        insertAt: tableInsertAt,
        hadSeparator: span.separatorIndex != null,
      };
    }
    cursor = span.rowEndIndex;
  }
  for (; cursor < lines.length; cursor += 1) {
    out.push(lines[cursor] ?? "");
  }

  // Step 6: backfill from the inline comments when the walked table kept
  // no row — see backfillFromInlines. The kept count excludes the rows
  // the walk moved to the adjacent bucket: a table whose every row moved
  // (or dropped) is still empty as far as the posted table is concerned,
  // so the inline comments still backfill it.
  const keptRowCount = rowsSeen - rowsDropped - adjacent.length - earlierStackRowCount;
  const rowsSynthesized = backfillFromInlines({
    findings,
    inlineComments,
    keptRowCount,
    ledger,
    out,
    emptyTable: firstEmptyTable,
    changedFiles,
    adjacent,
  });

  // #1366: collect any ancestor-attributed findings not yet added from a
  // table row (e.g. line-less or narrator-omitted ancestor findings) and
  // render "Findings in earlier stack PRs" only when non-empty.
  for (const f of ancestorAttributedFindings(findings)) {
    if (ledger.earlierStackFindings!.has(f)) continue;
    const entry = earlierStackEntryFromFinding(f);
    if (entry) {
      ledger.earlierStackFindings!.add(f);
      earlierStack.push(entry);
    }
  }
  if (earlierStack.length > 0) {
    placeEarlierStackSection(out, earlierStack);
  }

  // Step 7: the Adjacent observations section (BOOP-361). Rendered only
  // when the move collected something, merged into the narrator's own
  // section when the prompt-compliant narrator already wrote one. The
  // insert position derives from the rebuilt body's own Findings table,
  // so the backfill's splice is already accounted for — one derivation
  // for both the walk and the route (BOOP-361 review round 2, O4: the
  // hand-tracked offset plus shift folded into the shared helper).
  if (adjacent.length > 0) {
    placeAdjacentSection(out, adjacent, null);
  }

  // Step 8: the Non-Issues section (BOOP-360, ADR-RETRO-C-04). Verified
  // non-issues never enter the severity index, so no walk can table one
  // and no fold can lose one; the section is where the author reads
  // them. Rendered only when the run emitted one, merged into the
  // narrator's own section when the narrator already wrote it.
  const nonIssues = collectNonIssues(findings);
  if (nonIssues.length > 0) {
    placeNonIssuesSection(out, nonIssues);
  }

  // Step 9: the TL;DR severity-claim gate (BOOP-80). The table walk's
  // output is the input: the gate fixes a numeric blocking count that
  // disagrees with the canonical index, and appends a canonical row for
  // a finding the prose names as blocking that the table does not
  // represent. A claim it cannot resolve is recorded for the narrate
  // stage, which mirrors it into coverage.gaps and the run log. The
  // appended rows go through recordKept, so computeCanonicalFolded and
  // the BOOP-82 overflow section see them exactly like any kept row.
  const claims = severityClaimPass(
    out.join("\n"),
    findings,
    index,
    ledger,
    { scope: scopeSet, inlineById },
  );
  if (claims.summary !== out.join("\n")) {
    out = claims.summary.split("\n");
  }
  // BOOP-361 applies to the TL;DR gate too: a named finding whose
  // canonical path sits outside the changed-file set cannot carry a PR
  // tier. It routes to Adjacent observations instead of the Findings
  // table, the same treatment the table walk gives an out-of-scope row.
  const anchoredEntries = claims.append.map((entry) => ({
    entry,
    anchor: claimAnchor(index, entry.finding, inlineById),
  }));
  const tableEntries = anchoredEntries.filter(
    ({ entry, anchor }) =>
      entry.finding.stackOrigin?.kind !== "ancestor" &&
      (!scopeSet || scopeSet.has(anchor.path)),
  );
  const adjacentEntries = anchoredEntries.filter(
    ({ entry, anchor }) =>
      entry.finding.stackOrigin?.kind !== "ancestor" &&
      Boolean(scopeSet && !scopeSet.has(anchor.path)),
  );
  if (tableEntries.length > 0) {
    appendClaimRows(
      out,
      tableEntries.map(({ entry, anchor }) =>
        appendedFindingsRow(entry.narratorId, entry.finding, anchor),
      ),
    );
    for (const { entry } of tableEntries) {
      recordKept(ledger, entry.narratorId, entry.finding);
    }
  }
  if (adjacentEntries.length > 0) {
    for (const { entry } of adjacentEntries) {
      ledger.adjacentFindings.add(entry.finding);
      adjacentRows.push({
        narratorId: entry.narratorId,
        path: entry.finding.path as string,
      });
      adjacent.push({
        path: entry.finding.path as string,
        body: (entry.finding.body || "").trim(),
      });
    }
    placeAdjacentSection(
      out,
      adjacentEntries.map(({ entry }) => ({
        path: entry.finding.path as string,
        body: (entry.finding.body || "").trim(),
      })),
      null,
    );
  }
  // The gate's report counts the rows that reached the Findings table.
  // An out-of-scope finding is rendered as an Adjacent bullet, not a
  // tiered row, so it must not inflate rowsAppended or the summary
  // stage's placement-check key set. The anchors are the same resolved
  // anchors the routing used.
  claims.report.rowsAppended = tableEntries.length;
  claims.report.appendedIds = tableEntries.map(({ entry }) => entry.finding.id);
  claims.report.appendedRows = tableEntries.map(({ anchor }) => anchor);

  // Canonical findings the summary folded away — see computeCanonicalFolded.
  const canonicalFolded = computeCanonicalFolded(findings, ledger);

  return {
    summary: out.join("\n"),
    report: {
      rowsSeen,
      rowsPatched,
      rowsDropped,
      droppedSamples,
      rowsPatchedNoInline,
      rowsPatchedNoInlineSamples,
      rowsSynthesized,
      rowsAdjacent: adjacent.length,
      adjacentRows,
      nonIssuesRendered: nonIssues.length,
      canonicalFolded,
      severityClaims: claims.report,
      appendedRows: claims.report.appendedRows,
    },
  };
}
