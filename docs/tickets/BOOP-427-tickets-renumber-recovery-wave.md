# BOOP-427: tickets — renumber the recovery wave off the 371–374 collision

## Status

Executed 2026-10-13 as **PR #411** (after the numbering claim landed
as PR #410). Legacy: the audit drafted this at target 407–410, but
the auto-fix wave took those numbers mid-audit, so this renumber
waited for the claimed block (422–440) and moved 371–374 to
**422–425**, the fileless 370 to **426**. Acceptance greps ran
clean: no `BOOP-37[1-4]` references remain outside the PR-entity
wave, the audit log's collision record, and the moved files' own
old-number notes.

## Goal

Give the 2026-10-11 recovery-wave tickets numbers that do not collide
with the landed PR-entity wave. Today `BOOP-371`, `372`, `373`, `374`
each name two unrelated tickets, because the recovery wave was
numbered before `main` landed BOOP-370 → 382.

## Background

The PR-entity wave landed through BOOP-382 (PR #380). The recovery
wave — drafted the same week from the qubitquilt/boop#377 incident —
reused 371–374. Both sets of files exist. The landed numbers win, per
the repo's own renumbering precedent (`eda9332`): main's numbering is
landed, so the open branch moves.

## Scope

1. Rename, preserving content verbatim:
   - `BOOP-371-runner-zero-expert-placeholder-review.md` → `BOOP-422-runner-zero-expert-placeholder-review.md`
   - `BOOP-372-artifacts-response-bytes-and-missing-objects.md` → `BOOP-423-artifacts-response-bytes-and-missing-objects.md`
   - `BOOP-373-runner-stdout-truncation.md` → `BOOP-424-runner-stdout-truncation.md`
   - `BOOP-374-github-app-reactions-permission.md` → `BOOP-425-github-app-reactions-permission.md`
2. Update every cross-reference: the recovery-wave prose in
   `docs/tickets/README.md` (lines ~786–830, where 368/369 cite
   371–374), the Future-list entries (lines ~501–507), and any
   `Depends on` lines inside the four moved tickets themselves.
3. Add a one-line note at the top of each moved file recording the
   old number, matching the CodeGraph wave's renumbering notes.
4. Draft the recovery wave's missing BOOP-370 (admin resume returns
   before provisioning — async pass; review #377 O1) as **BOOP-426**.
   It has no file — only the Future-list line in the README — and
   the number 370 is taken by the landed PR-entity ticket, while
   407–410 go to the four renames above.

## Non-goals

- No content changes to the four moved tickets beyond the number, the
  note, and cross-references.
- BOOP-368 / 369 keep their numbers; they do not collide.

## Acceptance

- `ls docs/tickets/BOOP-37[1-4]*` returns only the four PR-entity
  files.
- `grep -rn "BOOP-37[1-4]" docs/` returns only PR-entity-wave
  references, the audit log's own record of the collision, and the
  moved tickets' old-number notes.
- The README recovery-wave block reads 368, 369, 407–410, 419.
- `docs/tickets/BOOP-426-*.md` exists with the async-resume scope and
  cites its origin (the README Future line and review #377 O1).

## Depends on

Nothing. Pure bookkeeping.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G1, the collision.