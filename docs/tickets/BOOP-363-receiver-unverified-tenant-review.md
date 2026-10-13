# BOOP-363: receiver — refuse reviews for an unresolved tenant

## Status

Landed on `brave-toucan` (`e4f5d20`), merged to main via PR #377 (`06dc000`). Exit-criterion verification: not recorded.


## Goal

Close the two paths that let a webhook with **no tenant row**
schedule a review Job. This is a security fix, not a cleanup:
it is worth landing on its own merits, ahead of any signup
work, and it does not depend on BOOP-364 or BOOP-365.

## Background

`resolveTenantForJob` (`handler.go:2737`) resolves a tenant
from `installation.id`. When no row matches it returns
`("", "")` and the delivery continues. Three consequences
compound, and all three are reachable by anyone who installs
the platform GitHub App:

1. **The daily cap does not apply.** `tenantDailyCapSnapshot`
   returns `(0, 0)` for an empty tenant (`handler.go:2809`),
   and `checkDailyCapWith` short-circuits on `tenantID == ""`
   (`handler.go:2781`). `dailyLimit <= 0` reads as "no cap",
   so the BOOP-231 ladder never engages.
2. **The platform pays.** `TenantOpenRouterKey` returns `""`
   for an unknown tenant (`ErrUnknownTenantSecret` →
   `("", nil)`, `tenant_secrets_api.go:201`), so the Job runs
   on the platform OpenRouter key. Unattributed spend.
3. **No record.** `UpsertRun` writes `tenant_id = ""`, so the
   run is invisible to the admin console and to per-tenant
   metering.

There is already a hard-refusal branch for the *related*
case — a delivery that verifies for one tenant but resolves
to another is `outcomeRefused` with `tenant_mismatch`
(`handler.go:1702-1713`). An empty resolution is the same
class of problem: the receiver cannot attribute the work, so
it should not do the work.

The second path is the env-var fallback. `handler.go:701-719`
falls back to `cfg.WebhookSecret` when no tenant matches an
`installation.id`. That fallback is gated on
`h.cfg.WebhookSecret == ""` — **not** on
`KeepLegacyWebhookSecret`.

## The inert flag

`KeepLegacyWebhookSecret` is documented as the migration-window
toggle ("main.go flips this off ... on the rollout day",
`handler.go:128-137`), and it is read into `Config`
(`main.go:207`). It is not read by any decision. Every
non-test reference is the struct field, the assignment, and
one boot log line (`main.go:346`):

```
$ grep -rn "KeepLegacyWebhookSecret" --include="*.go" . | grep -v _test.go
./cmd/receiver/main.go:200    (comment)
./cmd/receiver/main.go:207    (assignment from env)
./cmd/receiver/main.go:346    (if !cfg.KeepLegacyWebhookSecret { logger.Info })
./internal/webhook/handler.go:128  (comment)
./internal/webhook/handler.go:137  (field declaration)
```

The flag reads as a closed door in the log and in the
manifest while the door is open. `WEBHOOK_SECRET` is
populated from `boop-secrets` (`apps/k8s/base/deployment.yaml:164`),
so the fallback is live in production today.

## Scope

1. **`resolveTenantForJob` refuses instead of degrading.**
   An `ErrUnknownTenant` resolution becomes `outcomeRefused`
   with `ResetReason` / `Detail` naming `no_tenant`, not an
   empty tenant and a passing review. Keep the existing
   transient-store-error path fail-open — a KMS or Postgres
   blip must not 500 every delivery — but distinguish it in
   the log from the genuine "no such tenant" case, which
   refuses.
2. **Wire `KeepLegacyWebhookSecret`.** Gate the
   `handler.go:713` fallback on the flag as well as on the
   empty-string check. Semantics become genuinely opt-in:
   `BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1` keeps the old
   behaviour, and its absence closes it.
3. **Correct the comments** at `handler.go:128-137` and
   `main.go:200-207` so they describe what the flag now does.
   The current text ("main.go flips this off ... =1") is
   inverted relative to what the code will do.

## Pre-flight check (do this before merging)

Closing the fallback is a live behaviour change. The
migration window it protected was the homelab tenant seed
(`seedHomelabTenant`, `main.go`). Before wiring the flag,
confirm read-only that the seeded tenant exists and carries a
decryptable `webhook_secret_enc`; a tenant whose row is
missing or whose secret is unreadable would 401 every
delivery the moment the fallback closes.

```sh
kubectl get deploy boop-receiver -n dev-tools -o json \
  | jq -r '.spec.template.spec.containers[0].env[].name' | grep -i webhook
```

Per `AGENTS.md` the `pugquilt` cluster is live: inspect
read-only, and do not apply or restart anything without an
explicit request.

Ran once against `pugquilt` on 2026-10-11 (read-only):
`WEBHOOK_SECRET` is set on the receiver Deployment from
`boop-secrets`, `BOOP_KEEP_LEGACY_WEBHOOK_SECRET` is absent,
and the boot log carries `legacy webhook secret fallback
disabled (BOOP_KEEP_LEGACY_WEBHOOK_SECRET!=1); webhooks for
unknown tenants will be rejected` beside `homelab seed
skipped: tenants table is non-empty (count 2)`. So the
inert-flag finding is live — the log says rejected while the
env says the fallback will verify — and two tenant rows exist.
Still unconfirmed: whether the homelab row's
`webhook_secret_enc` decrypts. No 401s or decrypt errors in
the pod's 72h log window, but the pod is young with no
deliveries to prove it; the implementer should re-check after
a real delivery or with a read-only DB + KMS read.

## Non-goals

- No change to the paused / activation model. That is
  BOOP-365.
- No change to the per-tenant `/webhook/{slug}` path, which
  already 404s on an unknown slug before any crypto.
- Deleting `KeepLegacyWebhookSecret` outright. It is a real
  escape hatch for a deployment mid-migration; it just has to
  actually gate.

## Acceptance

- A `pull_request` delivery whose `installation.id` resolves
  to no tenant is refused with `no_tenant`; no Job, no run
  row, no `claimJobSlot` claim burned.
- The same delivery against a tenant row that exists but whose
  secret is unreadable keeps the existing retryable 503
  contract (`verifySecretUnavailable`), not a refusal.
- With `BOOP_KEEP_LEGACY_WEBHOOK_SECRET` unset, a legacy-path
  delivery for an unknown installation is rejected. With it
  set to `1`, the fallback still verifies.
- `make -C apps/receiver test` and `make -C apps/receiver vet`
  pass.

## Risk

The fallback closure is the sharp edge: a deployment relying
on it for a tenant the seed has not covered will start
receiving 401s. The pre-flight check exists for that. The
`resolveTenantForJob` refusal refuses work the receiver
already cannot attribute, so it removes spend rather than
adding failure modes.

## Related

- BOOP-241 — per-tenant onboarding, the path whose tenants
  this gate is measured against.
- BOOP-231 — the daily cap whose `(0, 0)` empty-tenant result
  this removes from the review path.
- BOOP-365 — signup lands tenants deactivated; this ticket is
  what makes the pre-signup window inert rather than merely
  unmetered.