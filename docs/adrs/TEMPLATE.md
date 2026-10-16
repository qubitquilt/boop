# ADR Template

> Fill this form for every architecture decision. The filename follows `docs/adrs/NAMING.md`.
>
> A decision is a product call settled before any code lands (`docs/agents/change-discipline.md` §Always-On Constraints; `docs/agents/pr-discipline.md` §Before opening). Not a retro, not a plan, not a ticket — a durable decision record.

---

## ADR-<category>-<thread>-<seq>-<slug>.<date>

> Replace `<...>` with values from `NAMING.md`. Keep the date as `YYYY-MM-DD` of the decision settlement.
>
> Example: `ADR-RETRO-C-01-unscopable-base-refuse.2026-10-16.md`

---

## Status

- `Proposed` — decision not settled; open questions listed in §Open questions.
- `Settled` — maintainer confirmed; code can proceed.
- `Superseded` — replaced by a later ADR; link the replacement.
- `Deprecated` — decision reversed; link the reversal ADR.

---

## Context

<!-- 2–4 sentences. The problem the decision solves. Reference the session, retro, competitive analysis, or ticket that surfaced it. Must include: which thread (A/B/C) owns it; which Kaneo tickets it serves; which plan or retro it responds to. -->

---

## Decision

<!-- The settled call in one sentence. Then 1–2 paragraphs: mechanism, boundaries, what it includes and excludes. -->

---

## Affected threads and tickets

<!-- Table or list. Every Kaneo ticket that this decision unblocks or constrains. -->

| Thread | Ticket(s) | How this decision affects it |
| ------ | --------- | ---------------------------- |

---

## Consequences

### Positive

- <!-- Observable benefit -->

### Negative / Trade-offs

- <!-- Cost, limitation, or risk -->

---

## Open questions

<!-- Only for `Proposed`. Delete for `Settled`. List questions that block settlement, with the maintainer's name if assigned. -->

---

## References

- Source session / retro / plan: `path` and line range if relevant.
- `docs/agents/change-discipline.md` validation rules applied.
- `docs/agents/ticket-discipline.md` reference for any new tickets this creates.
- `docs/adrs/NAMING.md` — this ADR's filename convention.
