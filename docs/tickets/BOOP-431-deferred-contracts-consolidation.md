# BOOP-431: runner+receiver — the named deferred contracts (202 / 222d / 289j / 292)

## Goal

Give numbers and land the four small contracts the landed stack named
as deferred follow-ups and never drafted: the runner retry-budget
contract (BOOP-202), the artifact JSONL wire format (BOOP-222d), the
session refresh endpoint (BOOP-289), and the `pr_type_experts` +
custom-lenses move (BOOP-292).

## Background

The audit of 2026-10-12 (G6) found these four named in landed tickets
with no ticket of their own. Each is small; together they are one
reviewable chain of small commits.

## Scope

1. **Retry/backoff contract (from BOOP-202).** Pin the budget and
   backoff formula at `setup.ts` as the public `.boop/setup.yaml`
   contract — defaults documented, one test per bound.
2. **JSONL wire format (from BOOP-222d).** The 222 deviation landed
   one JSON artifact per invocation; the append-shaped `jsonl` wire
   format was deferred. Either land it as a `kind` on the artifact
   endpoints (kind-whitelisted both sides, per the BOOP-387/388
   precedent) or record the deviation as final. Decision with the
   maintainer — it changes an on-disk artifact shape.
3. **Session refresh endpoint (from BOOP-289j).** The CLI ticket names
   `/auth/tenant/<slug>/refresh` as "a 10-line addition"; no ticket
   defines it. Land it behind `RequireSession` with the same mint path
   (`SessionManager`, `BOOP_SESSION_JWT_SECRET`), or delete the
   reference from BOOP-289 if refresh-on-use covers the CLI.
   Decision first.
4. **`pr_type_experts` table + custom lenses v2 (from BOOP-292d/i).**
   Move the Go map to a seeded store table on the 291/292 pattern;
   custom lenses v2 is a separate, larger feature — split it into its
   own future ticket rather than landing it here.

## Non-goals

- No Stripe work (BOOP-432), no legacy webhook removal (BOOP-433).
- Item 4's custom-lenses half is drafted, not landed here.

## Acceptance

- Each of the four has either landed with its tests or carries a
  Status section recording the maintainer's decision and the new
  ticket number where the work moved.
- `grep -rn "TBD ticket\|left for a follow-up\|future ticket" docs/tickets/BOOP-202*.md docs/tickets/BOOP-222*.md docs/tickets/BOOP-289*.md docs/tickets/BOOP-292*.md` returns only closed markers pointing at real tickets.

## Depends on

Nothing; items land independently in the order above.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G6.