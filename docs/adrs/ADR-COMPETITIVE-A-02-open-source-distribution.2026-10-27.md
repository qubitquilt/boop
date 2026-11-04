# ADR-COMPETITIVE-A-02 — Open-source distribution

> Status: `Proposed`
> Thread: A (`BOOP-296` competitive adoption; `BOOP-331` pricing; `BOOP-435` OSS readiness)
> Source: maintainer direction 2026-10-27; backlog audit 2026-11-04
> References: `docs/plans/2026-10-27-oss-readiness.md` (the readiness audit); `BOOP-435`; `docs/competitive-landscape.md`; `docs/adrs/NAMING.md`

---

## Context

The repository is private and the product is sold as a hosted service. The competitive analysis (`docs/competitive-landscape.md`) found the differentiation to be self-hosting, per-tenant isolation, BYOK, and pipeline depth: the things vendor-cloud competitors cannot sell to the audience that wants them. Per-review compute is a planning estimate, not yet validated against recorded runs (`docs/pricing.md`), and the tenant's key pays the model bill.

The blocker to publishing is hygiene, not product: no license, no `CONTRIBUTING`/`SECURITY`/code of conduct/issue templates, internal hostnames in the base kustomization, a billing stub and an MRR field, an internal credential inventory, and one internal cluster overlay. `BOOP-435` carries that work and cites this ADR, which had never been committed.

## Decision

BoopPr is open source in full and installs on the user's own Kubernetes cluster. The hosted instance stays as the reference deployment: the same artifact, operated by us, not a different product tier. The project targets serious self-hosted use, not competition with vendor clouds on their terms.

This covers distribution and positioning only. It does not change the pricing ladder (`BOOP-331`), the tenancy model, or the GitHub App shape. It does not require publishing the reference overlay's operational details, which are scrubbed rather than shipped.

## Affected threads and tickets

| Thread | Ticket(s)                       | How this decision affects it                                                        |
| ------ | ------------------------------- | ----------------------------------------------------------------------------------- |
| A      | `BOOP-435`                      | Blocked on the three open questions below (license, default install, billing)       |
| A      | `BOOP-331`, `332`, `333`, `335` | Positioning and the free/OSS tier now describe a self-hostable product, not a cloud |
| A      | `BOOP-177`                      | Billing stays hosted-only; the self-hosted install has no payment path              |

## Consequences

### Positive

- The differentiation becomes purchasable by the audience it was built for: install it, bring your own key.
- Distribution stops depending on sales, which the project does not have.
- The repository must pass its own hygiene bar, which also removes internal hostnames and a credential inventory from the codebase.

### Negative / Trade-offs

- Every future capability ships with a self-host story: migrations, secrets, and upgrade paths become public API.
- The reference overlay's operational details can no longer be assumed private; scrubbing is permanent work, not a one-time pass.
- Support load arrives before revenue, and the free tier (`BOOP-335`) has no natural cost gate other than BYOK.

## Open questions

All three block settlement. Each carries a recommendation for the maintainer to accept or overrule in the `BOOP-435` PR review.

1. **License.** Recommend Apache-2.0. It carries an explicit patent grant, which matters for a tool that reads and rewrites other people's source, and it matches the two nearest open-source competitors in the comparison table. MIT is the simpler alternative if maximal permissiveness matters more than the patent clause.
2. **Default install contents.** Recommend the Helm chart plus the receiver, a Postgres database, and the runner configuration, with the reference overlay excluded and the runner image pulled from the published registry. The pieces exist but are not yet assembled into one self-hosted shape: the chart defaults to the `pugquilt` reference overlay, its native template path still deploys SQLite (`DB_PATH`) rather than the Postgres database the base uses, and only the kustomize base carries the runner-config ConfigMap. That parity work belongs in `BOOP-435`. The remaining question is whether the overlay ships as an example or not at all.
3. **Billing exposure.** The receiver carries an `mrr` field and a plan ladder with list prices, and the billing page renders a Stripe stub. Recommend keeping the ladder and documenting the stub as sample code, while removing `mrr` from the public tree: a self-hosted install has no merchant-of-record relationship, so the field only reads as a commercial backend that is not there. The alternatives are extracting the whole billing path behind a build flag, or leaving it with a README note.

## References

- `BOOP-435` — the readiness work this decision unblocks, including the scrub list
- `docs/competitive-landscape.md` — §3.1 and §3.2 comparison tables, §12 pricing
- `docs/pricing.md` — the per-review compute estimate and its validation caveat
- `docs/adrs/ADR-COMPETITIVE-A-01-tier-three-decisions.2026-10-16.md` — the tier gates that constrain `BOOP-331`
- `docs/agents/change-discipline.md` — a product decision is settled before code
- `docs/adrs/NAMING.md` — filename convention
