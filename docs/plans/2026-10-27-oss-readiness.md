# OSS readiness — analysis and checklist

> Serves [ADR-COMPETITIVE-A-02-open-source-distribution.2026-10-27](../adrs/ADR-COMPETITIVE-A-02-open-source-distribution.2026-10-27.md)
> (status: Proposed — the license, default-install, and billing-exposure
> questions are open there). This document is the readiness audit of the
> repository as it stands on 2026-10-27, and the sequenced work to make
> the flip safe. It never replaces the ADR's exit criteria.

## Verdict

The repository is **architecturally ready and hygienically not**. The
hard part of an OSS release — a working, documented, tested product
with an install path — exists: the Helm chart and kustomize base ship,
`docker-compose` provides a one-command dev database, the docs are
unusually complete (`receiver.md`, `runner.md`, `operations.md`,
`development.md`), CI runs the validation matrix, and the review
pipeline has been proven against its own repository for three weeks.

What blocks the flip is a short list of hygiene items: no license, no
CONTRIBUTING/SECURITY/issue templates, internal hostnames baked into
the base kustomization, a billing stub and an MRR field that read as a
commercial backend, a credential-inventory doc, and an internal
cluster overlay. None of these are deep — all are listed below with
their verdicts.

## Findings

### Blockers (must resolve before the flip)

| #   | Finding                                                                                    | Evidence                                                                                                                                                                                                                                                                                | Verdict                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **No LICENSE file; repository is private**                                                 | `gh repo view`: `visibility: PRIVATE`, `licenseInfo: null`                                                                                                                                                                                                                              | Add the license (choice open in the ADR); flip visibility last                                                                                                               |
| 2   | **No CONTRIBUTING.md, SECURITY.md, CoC, or issue templates**                               | root and `.github/` scans                                                                                                                                                                                                                                                               | Write all four; SECURITY.md carries the responsible-disclosure address                                                                                                       |
| 3   | **Base kustomization hardcodes internal domains; chart defaults to the reference overlay** | `apps/k8s/base/{deployment,config,kustomization}.yaml` reference `qubitquilt.dev`; `overlays/pugquilt/` is the internal cluster; `chart/boop/values.yaml` defaults `kustomizeOverlay: pugquilt`, and its native templates deploy SQLite (`DB_PATH`) without the runner-config ConfigMap | Parameterize base (values/hostname); make `overlays/pugquilt` clearly the reference overlay or move it out; bring the chart's native path to Postgres + runner-config parity |
| 4   | **Billing stub and MRR field read as a commercial backend**                                | `apps/receiver/internal/store/admin.go` (`mrr` field, plan ladder list price); Stripe stub in billing                                                                                                                                                                                   | Either extract behind a build flag/document as sample code, or leave with a README note; maintainer call (ADR open question 3)                                               |
| 5   | **`docs/secrets.md` publishes the credential inventory**                                   | names, storage locations, consumption points — no values                                                                                                                                                                                                                                | Genericize to "shape + how BoopPr resolves secrets" or move to the private ops repo; maintainer call                                                                         |

### Should-fix (strongly recommended, not blocking)

| #   | Finding                                                                                         | Verdict                                                                                 |
| --- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 6   | **README is charming but thin** — no feature list, install, screenshot, or architecture diagram | Expand: what it does, the pipeline shape, install in five commands, a review screenshot |
| 7   | **No receiver env example**                                                                     | `apps/runner/.env.local.example` exists; add the receiver's equivalent                  |
| 8   | **`audits/` carries internal evaluation artifacts**                                             | Move to the private ops store or clearly mark as historical eval data                   |
| 9   | **`docs/operations.md` references internal runbooks/hosts**                                     | Trim to the generic operator story                                                      |
| 10  | **`e2e/` + `e2e-codecept/` need a public runner story** (mock receiver exists — document it)    | The mock receiver is the OSS contributor's friend; document running e2e locally         |

### Already ready (no work)

- `chart/boop` + `apps/k8s/base` — the install skeleton exists, though the chart still needs the parity work in finding 3.
- `docker-compose.yml` — one-command local Postgres (`make -C apps/receiver dev-db`, or `make dev-db` from inside `apps/receiver`).
- Docs culture: ADRs, plans, retros, per-surface guides.
- CI: per-surface builds, api-drift, the docs-claims guard (BOOP-432),
  the stranded-stack guard (BOOP-426).
- The review pipeline itself — 21 tickets landed and dogfooded.

## Sequenced checklist

1. **Settle the ADR's open questions** (license; default install
   contents; billing exposure). Everything else sequences behind these.
2. **License + metadata**: LICENSE file, repo description, topics.
3. **Hygiene set**: CONTRIBUTING.md, SECURITY.md, CoC, issue templates.
4. **Scrub pass** per findings 4, 5, 8, 9 — each item gets its own
   small PR so the diff is reviewable.
5. **Install parameterization** per finding 3: base values, hostname
   handling, the single-tenant-mode decision applied to the chart.
6. **Public README + receiver env example + e2e docs** per findings
   6, 7, 10.
7. **Flip visibility last**, with the demo screenshot and the first
   tagged release (`v0.1.0`).

## Cost estimate

Items 2–6 are documentation and configuration work: roughly one to two
focused sessions total, no pipeline code. The single-tenant-mode
decision (if taken) is the one item with real engineering scope — it
touches the receiver's tenancy assumptions and the chart's values, and
should get its own ticket and plan before anyone builds it.
