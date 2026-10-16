# ADR Naming Convention

> Format: `ADR-<category>-<thread>-<seq>-<slug>.<date>.md`

Every Architecture Decision Record uses a structured filename that carries more than date: the decision domain, which independent planning thread it serves, its sequence within that domain, a descriptive slug, and the decision date.

---

## Filename anatomy

```
ADR-WORKFLOW-A-01-durable-state-contract.2026-10-16.md
│   │         │ │  │ │            │              │
│   │         │ │  │ │            │              └── Decision date (UTC, always present)
│   │         │ │  │ │            │
│   │         │ │  │ │            └── Short slug (2-4 words, kebab-case, describes the decision outcome)
│   │         │ │  │ │
│   │         │ │  │ └── Sequence number (01, 02...) within the category-thread pair; resets per (category, thread)
│   │         │ │  │
│   │         │ │  └── Planning thread the decision serves (A = competitive/adoption BOO-296, B = workflow redesign BOOP-367-375, C = retro pipeline BOOP-514-521)
│   │         │ │
│   │         │ └── Domain category — one of: WORKFLOW, COMPETITIVE, RETRO, INFRA, PRICING, SECURITY, OBSERVABILITY
│   │         │
│   │         └── Category — from the list above; must match the epic or surface it affects
│   │
│   └── Fixed prefix: ADR (Architecture Decision Record)
```

---

## Category definitions

| Category        | Thread reference        | Source                                                                          | Example filename                                              |
| --------------- | ----------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `WORKFLOW`      | B (`BOOP-367`–`375`)    | Durable engine, retrigger, observable stages, Jev, retry, UI                    | `ADR-WORKFLOW-B-01-durable-state-contract.2026-10-16.md`      |
| `COMPETITIVE`   | A (`BOO-296` + pricing) | Competitive-parity backlog, depth tiers, pricing ladder, multi-platform         | `ADR-COMPETITIVE-A-01-file-selection-mechanism.2026-10-16.md` |
| `RETRO`         | C (`BOOP-514`–`521`)    | Pipeline fixes from `#25551`: scope, anchor, artifacts, clone, verdict, tiering | `ADR-RETRO-C-01-unscopable-base-refuse.2026-10-16.md`         |
| `PRICING`       | A (`BOO-331`)           | Flat tier, BYOK, retention, depth-to-price mapping                              | `ADR-PRICING-A-01-flat-tier-ladder.2026-10-14.md`             |
| `INFRA`         | Any (cross-thread)      | Cluster, CI, cache, deployment, secrets                                         | `ADR-INFRA-B-01-k8s-overlay-change.2026-10-15.md`             |
| `SECURITY`      | Any                     | Auth, session, webhook HMAC, prompt-injection guard                             | `ADR-SECURITY-C-01-collision-safe-delimiter.2026-10-16.md`    |
| `OBSERVABILITY` | Any                     | Telemetry, artifacts, stage-scoped metrics, UI visibility                       | `ADR-OBSERVABILITY-B-01-stage-telemetry-scope.2026-10-16.md`  |

---

## Thread letter mapping

- `A` — Competitive adoption epic (`BOO-296`) and pricing epic (`BOO-331`); session `ses_ec8b0d2efffe`
- `B` — Workflow redesign (`BOOP-367`–`375`); session `ses_ebb06928`
- `C` — Retro pipeline fix (`BOOP-514`–`521`); session `ses_ebe58b63`

A single ADR can reference multiple threads in its body (`Affected threads: A, B, C`) but the filename uses the primary thread that owns the decision.

---

## Sequence rules

- Sequence resets per `(category, thread)` pair. `ADR-WORKFLOW-B-01` and `ADR-WORKFLOW-B-02` are sequential; `ADR-RETRO-C-01` is independent of `B-02`.
- Gaps in sequence are intentional: skipped numbers mean a planned decision was settled differently (merged into another ADR, deferred, or resolved by maintainer without a record).
- The sequence number is not the Kaneo ticket number. `ADR-WORKFLOW-B-01` may serve `BOOP-367`, `BOOP-368`, `BOOP-369` together; the ADR is the decision container, not a single ticket replacement.

---

## Slug conventions

- 2–4 words maximum, kebab-case.
- Starts with a noun describing the outcome (`durable-state-contract`, `unscopable-base-refuse`, `file-selection-mechanism`).
- Must contain at least one word from the decision's observable behavior (what a user or operator sees).
- Never includes a ticket number (`durable-state-370` is wrong); the Kaneo reference lives in the ADR body.

---

## Migration note

The previous decision file (`docs/plans/2026-10-16-decisions.md`) is superseded by the ADR directory. Each entry in that file maps to an ADR filename:

| Previous entry                         | ADR filename (proposed)                                      |
| -------------------------------------- | ------------------------------------------------------------ |
| A Wave 0 — 304/311/312/313/324/329/330 | `ADR-COMPETITIVE-A-01-tier-three-decisions.2026-10-16.md`    |
| C D1 — unscopable base: refuse         | `ADR-RETRO-C-01-unscopable-base-refuse.2026-10-16.md`        |
| C D2 — static-analysis stage           | `ADR-RETRO-C-02-static-stage-mechanical.2026-10-16.md`       |
| C D3 — adjacent observations           | `ADR-RETRO-C-03-adjacent-observations-section.2026-10-16.md` |
| C D4 — structured non-issues           | `ADR-RETRO-C-04-structured-non-issues.2026-10-16.md`         |
| C D5 — validatorVerdict semantics      | `ADR-RETRO-C-05-verdict-semantics-bugfix.2026-10-16.md`      |
