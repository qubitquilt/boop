# BOOP-412: tickets — status backfill on landed tickets + README reconciliation

## Goal

Make each landed ticket say it landed, with its commit and its
verification state, and fix the README passages that contradict the
record. Today only the PR-221-era tickets (200–203), 216, 220–222
(222 via a header blockquote), 230–231, 341–345, and the CodeGraph
six (357–362, `Status: shipped` with verification tables) carry
in-file status; **95** tickets the README marks landed or
implemented (counted 2026-10-12) read as unstarted plans.

## Background

The audit of 2026-10-12 (`TICKET-AUDIT-2026-10-12.md`, G2/G3) found
the status bookkeeping lives only in the README, and the README
itself has drifted in eleven places (six in the original pass, five
more on the verification pass). A reader of `BOOP-383.md` cannot
tell the wave landed; a reader of the stack-order list believes 275
and 276 are open.

## Scope

1. Add a `## Status` section to every ticket the README marks
   landed or implemented that lacks one: 210–215, 240, 241, 250,
   251, 260, 270–292 (289 already has one — a provenance note;
   extend it with the landing), 306–316, 346–356, 363–367 (awaiting
   review, on `brave-toucan`), 370–382 (PR #380), 383–395 (wave
   commit), 339 (landed Oct 9, `7d76168`), and the implemented CI
   tickets (396–403; 397 landed as PR #397). 357–362 already carry
   `Status: shipped` sections — append the awaiting-review line
   (`feat/codegraph-context`) instead of adding a section. One line
   each: commit/PR, wave, and whether the exit criterion was
   verified — "not recorded" is an acceptable value and better than
   silence.
2. README fixes, all grep-verified 2026-10-12:
   - line 376–377: add `★` to BOOP-275/276 in the stack order;
   - line 303: "BOOP-341..340" → "BOOP-341 → 345";
   - line 928: delete the stale "Untouched by design: 402–406"
     sentence (superseded by the 402/403 implemented paragraph);
   - line 1108: BOOP-405 "needs 390 verified" → "needs BOOP-403
     verified";
   - the Future list: strike everything no longer future — 305
     (closed in-file, superseded by 307), 325/326/328 (landed, line
     153), 339 (landed, `7d76168`), 341–345 (landed), 346–356
     (landed, unvalidated rubric), 357–362 (implemented, awaiting
     review) — and reconcile 336–338 with BOOP-279's landed OIDC
     admin SSO, which is BOOP-414's decision (cross-link it);
   - line ~267: "336–341 are the CodeGraph capability wave" →
     "357–362" (the sentence predates both renumbers);
   - conventions line ~1147: "(306→316 landed; the rest are still
     future)" — rewrite against the current record;
   - lines ~1332–1340: the CodeGraph landing paragraph's stale
     pre-renumber numbers ("BOOP-357 → 351"; "346 (binary pin)
     gates everything; 347 … gates 348/349/350") → 357–362;
   - line ~927: "Not started: 397" → landed (PR #397);
   - `CI-AUDIT-2026-10-12.md`: fix the old draft numbers (375/377/
     378 → 396/398/399) in prose.
3. Record in BOOP-376's file that its live-PR smoke test is
   outstanding, and in BOOP-379's that the Storybook story did not
   land (both already stated only in the commit/README).

## Non-goals

- No re-running of exit criteria here. That is BOOP-413 (rubric) and
  BOOP-418 (CI).
- No renumbering; that is BOOP-411.

## Acceptance

- Every file the README marks landed has a Status section (or, for
  357–362, a shipped section extended with the review state); a
  fresh reader can classify any ticket from the file alone.
- The README/audit-doc fixes above are in; `grep -n "341\.\.340\|Untouched by design\|needs 390\|Not started: 397\|the rest are still future\|336–341 are the CodeGraph" docs/tickets/README.md` returns nothing, and the Future list names no ticket the Status section marks landed.

## Depends on

BOOP-411 (renumber first, so the backfill references the final
numbers).

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G2, G3.