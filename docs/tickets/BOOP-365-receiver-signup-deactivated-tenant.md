# BOOP-365: receiver — signup provisions a deactivated tenant

## Status

Landed on `brave-toucan` (`b1d1dcb`), merged to main via PR #377 (`06dc000`). Exit-criterion verification: not recorded.


## Goal

Replace the closed-beta allowlist with the pause flag. Anyone
may install the platform GitHub App; the install provisions a
full tenant row and a membership, then leaves the tenant
deactivated until an operator resumes it. The connection is
made immediately; nothing runs until approval.

## Background

BOOP-BETA-1 (2026-10-07) added a gate keyed on the installer's
GitHub user id. `BOOP_SIGNUP_MODE=closed` +
`BOOP_SIGNUP_ALLOWLIST` admitted two ids and made every other
install a `202 ignored` with **no tenant row at all**
(`handleLegacyInstallation`, `installation.go:544-561`).

That is a reasonable gate and the wrong shape for the goal.
A stranger who installs leaves no trace: no tenant, no
membership, no repo list, nothing in the admin console. There
is no queue to work through and no way to contact them.

`paused` is already the primitive this wants. `PauseTenant`
exists, `POST /api/admin/tenants/{id}/pause` and `/resume`
exist and are audited (`admin_tenants.go:79-121`), and
`pausedReason` already short-circuits the review pipeline
before `claimJobSlot` (`handler.go:1099`, `:1155`). A
deactivated tenant is a paused tenant that arrived paused.

The two mechanisms do not compose — they are two answers to
one question — so the allowlist goes.

## Design

```
install → installation.created → handleLegacyInstallation
   → UpsertTenant (paused = true)          ← connection made
   → UpsertMembership (installer = admin)
   → tenant_repos rows, NO PVC / Lease / init Job
   → 202 accepted
admin console → the tenant is visible, paused
POST /api/admin/tenants/{id}/resume
   → provision repos whose onboarding_state != ready
   → paused = false  → reviews flow
```

Provisioning moves to activation because `OnboardTenantRepo`
creates a PVC, a Lease, and a Kubernetes init Job that clones
the repo — per repo. A stranger who installs on a 40-repo org
would provision 40 PVCs before anyone looked at them. The
tenant row and `tenant_repos` rows carry the full repo list,
so activation never has to ask GitHub again.

## Scope

1. **Delete the allowlist.**
   - `handler.go:107-118` — drop `SignupMode`,
     `SignupAllowIDs`, and the comment block describing them.
   - `installation.go:474-491` — delete `signupClosedFor`.
   - `main.go:187-188` — delete both config lines.
     `parseInt64List` stays; `BOOP_PLATFORM_ADMIN_IDS` still
     uses it (`main.go:295`).
   - `apps/k8s/base/deployment.yaml:381-391` — delete
     `BOOP_SIGNUP_MODE` and `BOOP_SIGNUP_ALLOWLIST`.
   - `apps/k8s/base/web-tenant.yaml:57-61` — delete
     `BOOP_SIGNUP_MODE` (its only consumer was the copy
     branch, which goes in BOOP-366).
2. **Provision deactivated.** Replace the
   `installation.go:557` early-return with a
   `PauseTenant(ctx, meta.AccountLogin, true)` after the
   tenant upsert, plus an Info log naming the tenant and the
   installer so the queue is greppable.
3. **Skip repo provisioning while paused.**
   `installation.go:463-470` keeps writing the `tenant_repos`
   rows and skips the `OnboardTenantRepo` loop. Gating on the
   tenant's own paused state (not on the action) keeps the
   `installation.updated` path consistent with `created`.
4. **Provision on activation.** Extend `pauseTenant`
   (`admin_tenants.go:79`) so the `paused == false` branch
   runs `ListTenantRepos` (`store/tenants.go:586`) and calls
   `OnboardTenantRepo` for every repo whose `onboarding_state`
   is not `ready`. Idempotent for already-live tenants — their
   repos are `ready`, so the loop is a no-op and no existing
   pause/resume behaviour changes.
   Keep the `pause` direction untouched: pausing does not
   deprovision.
5. **Update the boot log.** `main.go:346` references the
   fallback flag, not this one; confirm no orphan line
   mentions signup mode after the config fields go.

## The trap this depends on

`UpsertTenant` writes `paused = excluded.paused` unguarded,
and `onboardTenantFromInstallation` never sets the field — so
every `installation.updated` rewrites it to `0`. Item 3's
gate would hold until the tenant touched their GitHub App
settings, at which point they would silently activate
themselves and the platform would start paying for their
reviews.

**BOOP-364 must land first.** It removes the column from the
conflict clause so `PauseTenant` is the only writer.

## Non-goals

- No billing. A paused tenant is free by definition; what
  they cost while paused is zero, because
  `tenantDailyCapSnapshot` short-circuits and no Job runs.
- No email or notification on activation. The public copy
  (BOOP-366) promises one; wiring it is a follow-up.
- No self-serve approval. Resume stays a platform-admin
  action, so the queue has an owner.
- No change to the `/webhook/{slug}` per-tenant path.

## Acceptance

- A `stockInstallationCreatedBody` install from an unknown
  sender produces a `tenants` row with `paused = true`, a
  `tenant_memberships` row, and one `tenant_repos` row per
  repo — and no PVC, Lease, or init Job.
- `installation.updated` against that tenant leaves
  `paused = true` and does not reprovision.
- `POST /api/admin/tenants/{id}/resume` provisions every repo
  and clears the flag; a second resume is a no-op.
- `POST /api/admin/tenants/{id}/pause` on a live tenant
  leaves its repos alone.
- A `pull_request` delivery for a deactivated tenant acks
  `rate_limited` (the pause ack class) and creates no Job.
- `grep -rn "BOOP_SIGNUP\|signupClosedFor\|SignupAllowIDs" apps/`
  returns nothing.
- `make -C apps/receiver test` and `make -C apps/receiver vet`
  pass.

Replace the two allowlist tests at
`internal/webhook/installation_legacy_test.go:66-132` — they
assert on `SignupMode` and no longer compile.

## Risk

Behaviour change on a live path: a stranger's install now
leaves a tenant row, so the admin tenant list becomes
surface that the public can write to. That is the intent —
it is the queue — but org names and repo lists appear there.

BOOP-363 must also land. On its own this ticket pauses the
tenants that arrive *with* a row and leaves the pre-row window
(BOOP-363's subject) exactly as it is today: unmetered.

## Docs

The beta gate's only doc mentions are `docs/secrets.md:246-249`
and `docs/deployment.md:505-506` — `docs/receiver.md` never
documented it, so nothing there goes stale. Both tell an
operator the Setup URL is optional "while
`BOOP_SIGNUP_MODE=closed`" — with this change a tenant always
lands and the `/signup/done` landing always has somewhere to
go, so **set the Setup URL**. Same commit, per `AGENTS.md`.

## Related

- BOOP-363 — closes the pre-row window. Land first.
- BOOP-364 — protects `paused`. Land first.
- BOOP-275g — the pause/resume endpoints this reuses.
- BOOP-241 — the per-tenant onboarding path being replaced
  on the legacy branch.
- BOOP-366 — the signup copy that describes this flow.