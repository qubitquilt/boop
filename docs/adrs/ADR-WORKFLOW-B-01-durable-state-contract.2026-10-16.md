# ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md

## Status

- `Settled`: 2026-10-16, under BOOP-367 and the Wave B execution plan.
- The record was written on 2026-11-16. The decision was not taken then; the
  filename was reserved in `docs/adrs/NAMING.md` on 2026-10-16 and the file
  was never written, so `docs/workflow-contract.md` referred to a section of a
  record that did not exist.

---

## Context

BOOP-367 asked for a durable workflow engine contract: ordered stages with
criteria gates, a retrigger cascade, durable stage state, a durable retry
budget, stage observability, verdict evaluation, a failure budget, stage
visualization, frozen prompt inputs, and an immutable review attempt.

The contract landed as `docs/workflow-contract.md`, clauses C1 through C11.
The naming table reserved a sequence number for it —
`ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md` — and the record was
never written. `docs/workflow-contract.md` then cited "ADR-WORKFLOW-B-01 §6"
for the gap list, a citation that resolved to nothing.

The later records in this sequence (`B-02`, `B-03`, `B-04`) took 2026-11-16 and
are unaffected.

---

## Decision

**The durable state contract is `docs/workflow-contract.md`.** It is the
record. No separate ADR carries the clauses, and this file does not restate
them.

The gap list that the freeze section cites is **clause C10's gap assertion**,
in `docs/workflow-contract.md`: every input marked live (`frozen: false`) must
have a `KNOWN_GAPS` entry with an owner, and the contract test fails when one
does not.

`docs/workflow-contract.md` cites this record so the citation resolves, and
names C10 as the clause that holds the list.

---

## Consequences

- The dangling citation in the contract resolves, and the naming table's
  reserved filename now exists.
- The clauses stay in one place. A reader who wants the durable state
  contract reads one document, not an ADR that points at a document.
- This record exists to hold the pointer, not the content. It is short by
  design.

---

## Affected threads and tickets

| Thread | Tickets                      | How this decision affects it                                                  |
| ------ | ---------------------------- | ----------------------------------------------------------------------------- |
| B      | BOOP-367 to BOOP-375         | The contract's clauses are the durable state contract; this record names them |
| B      | BOOP-370, BOOP-373, BOOP-374 | Durable stage state, frozen inputs, and the gap assertion C10 enforces        |

---

## References

- `docs/workflow-contract.md`: the contract itself, clauses C1 to C11.
- `docs/adrs/NAMING.md`: the naming convention and the reserved filename.
- `docs/references/2026-11-16-orchestration-plan.md`: the later plan.
