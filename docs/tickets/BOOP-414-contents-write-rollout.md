# BOOP-414: GitHub App — Contents read & write + auto_fix dogfood rollout

## Goal

The wave's external prerequisite and its first real run: flip the tenant
App's Contents permission to read & write, enable `auto_fix` for qubitquilt
at 10%, and record the numbers in the runbook.

## Background

`docs/deployment.md` pins the App at `Contents: read (clone)`. Pushing needs
`Contents: read & write` — a per-tenant GitHub App settings change
(console), possibly org-admin re-approval. It is external to the repo, which
is why it is its own ticket and not a line in 390: the code must be correct
and fail-soft before the permission exists, and the permission change must
be deliberate — it expands what a prompt injection can do from
read-the-repo to push-to-the-branch. The mitigations are structural and
already ticketed: 409's bounds, one commit, 410's read-only git for the
agent, no force-push; the commit itself is the audit record.

## Steps

1. **Console.** Each tenant App → Permissions → Contents: read & write. The
   homelab tenant's App first; the doc covers the rest.
2. **Docs** (same commit as the flag enablement): `docs/deployment.md`'s
   permission block and `docs/operations.md`'s runbook gain the permission
   note, the rollout dial (`rollout_pct`), the lease-queueing sentence (a
   fix Job plus its auto re-review serializes the repo; concurrent PRs
   500-and-retry behind it), and the dogfood numbers.
3. **Flag row.** `PUT /api/admin/settings/flags/qubitquilt/auto_fix` with
   `{enabled: true, rollout_pct: 10}` — the upsert creates the row
   (BOOP-287e's page then toggles it; it has no create form).
4. **Prerequisite:** BOOP-317 lands first. Without fix-credit, the
   re-review's prior-findings classification over-reports "still open" for
   exactly the findings Boop fixed, and the dogfood numbers mislead.
5. **Dogfood.** One real PR, end to end: review posts → fix commit lands →
   auto re-review runs with a delta of exactly the fix diff → no second fix
   commit. Record duration, LLM cost (the `autofix` lens row), skip-path
   hits, and the lease-queueing effect on a second PR in the same repo.

## Rejected alternatives (recorded so the next revisit starts from evidence)

- **Dedicated sandbox pod + tainted node pool** — real isolation; new K8s
  objects the receiver must create and clean, plus homelab-infra work.
- **Per-repo image builds** (BuildKit/kaniko) — perfect devex; minutes per
  run and a registry-push supply-chain surface grown from tenant repos.
- **Off-cluster devpod/Codespaces** — moves tenant source across the data
  boundary; fine for internal dogfooding, not for a multi-tenant product.
- **Declared verification command** (tenant config names the one test
  command) — safer than free-form `run_command`; declined for v1 devex. The
  natural fallback if the denylist posture proves insufficient.

## Non-goals

- No tenant-wide default-on — the rollout dial stays the dial.
- No pricing change — the fixer's cost rides the run's existing budget
  accounting via the lens row.
- No flag-creation UI (the PUT is the interface until the volume demands a
  form).

## Acceptance

- The App's permission reads read & write; a push that previously 414'd
  succeeds.
- One dogfooded PR meets the full chain above; the runbook row exists with
  the numbers.
- The four rejected alternatives appear in this file and in
  `docs/operations.md`'s runbook pointer.

## Effort

Mostly ops + docs; a day including the watch window.

## Related

- BOOP-412 / BOOP-413 — the code this unlocks
- BOOP-317 — the prerequisite for meaningful prior-findings numbers
- `docs/deployment.md` / `docs/operations.md` — the surfaces updated in the
  same commit
- BOOP-287e — the flag page that takes over once the row exists
