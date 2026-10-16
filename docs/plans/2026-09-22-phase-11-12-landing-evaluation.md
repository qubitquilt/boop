# Landing evaluation: Phase 11 + 12 vs the plans

Date: 2026-09-22 · Evaluator: session review · Subject: the
wave landings

- `164a283` (#265) — Phase 10: BOOP-34, BOOP-35
- `43d5da9` (#267) — Phase 11 admin wave: BOOP-36, 286, 287
- `641ba67` (#268) — Phase 12 tenant wave: BOOP-37..42,
  plus a Boop-review fix-up commit (B1, B2, F1–F6)

Method: commit-message review plus code-level spot checks
(migrations, spec paths, middleware, package pins, the
runner flags accessor). The cluster-level exit criteria were
live-smoked inside the landing PRs; this evaluation
re-verifies the code-level claims only.

## Verdict table

| Ticket                        | Landed | Plan followed            | Deviations                                                                          |
| ----------------------------- | ------ | ------------------------ | ----------------------------------------------------------------------------------- |
| 279 admin SSO + tenants list  | ✓      | D1–D8 all honored        | none beyond the pre-flagged ones                                                    |
| 286 admin tenant detail       | ✓      | D1–D6 with rework on two | offboard: direct deletes + 409 drain, no cleanup Job; override badges audit-derived |
| 287 platform views + flags    | ✓      | D1–D9 all honored        | none; 287f deferred as planned                                                      |
| 280 tenant auth + home + runs | ✓      | D1–D7 all honored        | none                                                                                |
| 281 run detail                | ✓      | D1–D6 honored            | +Boop-review fix (run response fields)                                              |
| 282 settings config           | ✓      | D1–D7 honored            | skills catalog from `skillvolumes_gen.go`                                           |
| 283 settings infra            | ✓      | D1–D6 honored            | tenant_secrets = v19 (renumbered, not v16)                                          |
| 284 settings mgmt + audit     | ✓      | D1–D6 honored            | invite lookup via the tenant's App installation                                     |
| 285 reports + PRs + billing   | ✓      | D1–D5 honored            | none                                                                                |

## Per-ticket detail

### BOOP-36 (admin SSO + tenants list)

Everything the plan named landed: migration v16
(`platform_admins`), `internal/auth/admin.go` with the
OIDC login/callback/logout flow, non-admin 403 rendered
receiver-side, `boop_admin_session` under
`BOOP_ADMIN_SESSION_JWT_SECRET`, the `RequireSession`
fallback for `/api/admin/*` (no refresh-on-use), spec
paths for both auth routes, the same-origin proxy
rewrites, the `jose` middleware gate with
`/login?return=`, `admin.ts` typed wrappers, and the
`/tenants` page. Both pre-flagged deviations held: no
Next-side callback (D6), `<DataTable>` + `csv.ts` instead
of `<CostTable>` on the tenants list (D7) — DataTable also
ended up feeding `CostTable`'s export, which the plan
suggested might happen. The 287 admins endpoints
resolved D2's interim (env stamp stays bootstrap; the
table is now store-first managed).

### BOOP-43 (admin tenant detail)

D3 landed as written: the mirrors mount the tenant handlers
verbatim behind `RequirePlatformAdmin`. Two real
deviations, both documented in the landing commit:

1. Offboard (`DELETE /api/admin/tenants/{id}`) deletes the
   IngressRoute CR + PVCs/Leases directly and pauses the
   tenant — no scheduled cleanup Job. The Lease wait-out
   the plan sketched became a drain-first 409 refusal
   while runs are in flight. Simpler and honest; the
   operator retry loop replaces the async Job.
2. The "platform override" badge is derived from audit
   rows (`admin.config.<field>.override`), not a two-value
   diff — a single config row cannot express both values.
   The plan's two-fetch diff was wrong; the audit is the
   only record of the pre-override value.

Also per plan: v17 offboard stamps (`offboarded_at/by`),
pause now acks the webhook path with the `rate_limited`
class (the verify-or-wire from D2 got wired, with a
`pausedReason` split), and 409 while runs are in flight.

### BOOP-44 (metrics + audit + billing + settings)

Followed D1–D8 nearly line for line: v18 `feature_flags`
((tenant_id, flag_key) PK, enabled, rollout_pct) with the
homelab `sample` seed; GET/PUT flags audited `flag.update`;
admins GET/POST/DELETE audited `admin.grant`/`admin.revoke`
(store-first email seeding); `GET
/api/admin/settings/secret-rotation` — fingerprints only,
and the spec description literally cites "BOOP-44 D8";
model-mix `GET /api/admin/metrics/models` (30d default,
D3); `submitJob` resolves flags via a `user % 100` bucket
after the cap gates and before the spec build, stamping
`BOOP_FEATURE_FLAGS_JSON`; runner `src/lib/flags.ts`
accessor with malformed-stamp-fails-empty semantics and
bun tests. `/metrics`, `/metrics/series`, `/metrics/errors`,
`/audit`, `/billing`, `/settings/{admins,feature-flags,
secret-rotation}` all landed. 287f (persona preview)
absent — deferred to BOOP-48 per D9.

### BOOP-37 (tenant auth + home + runs)

Receiver-side 280a stayed landed-only (BOOP-24), as the
plan asserted. Middleware verifies with the shared
`BOOP_SESSION_JWT_SECRET` (claim snapshot + live
`/api/me/tenants` fallback — D2). The ticket's
`X-Tenant-Id` header is absent (D3's deviation held; the
spec carries the tenant in paths). `tenant.ts` +
`TenantSwitcher`, the no-tenants login state, the home
page's parallel fetches into four `<KpiCard>`s, and the
cursor-paginated runs list with
repo/status/mine/triggered_by filters all match D3–D7.
No `auth/[slug]` routes in web-tenant — the receiver owns
the flow, matching the 279 precedent.

### BOOP-38 (run detail)

The three receiver additions landed as planned (D1): single
run GET, `.../findings`, `.../telemetry`, all member-gated
store reads with `assertRunInTenant` scoping — cross-tenant
ids 404, never 403, exactly the plan's call. A Boop review
fix corrected `newTenantRunResponse` to actually carry
`total_tokens`/`cost`/`step_count` it had projected but
zeroed. History-from-runs-list (D2), summary deep-link +
narrate artifact (D3), click-to-presign artifacts (D4),
feedback tab over the 278 form (D5) all landed.

### BOOP-39 (persona, models, skills)

Built against the spec vocabulary (`default_skill_set`,
`custom_skills` — D1). `POST .../models/test` probes with
the receiver-held platform key, 503 when unset (D3).
`GET /api/skills` serves the catalog from
`skillvolumes_gen.go` — a generated embedded catalog rather
than a runtime directory read, which answers D4's
ConfigMap-availability risk more cleanly than the plan's
sketch. Client-side persona preview (D5). The landing
commit carries the lens→skill wording note for the tickets
README.

### BOOP-40 (budget, runner, setup, secrets)

Migration v19 adds `tenant_secrets` (KMS envelope bytes +
fingerprint + rotation stamps) — the v16 the plan wanted
became v19 once 279/286/287 took v16–v18; the coordination
risk the plan flagged is exactly what happened, resolved by
renumbering. GET/PUT secret endpoints are
`RequireTenantRole(RoleAdmin)` (tenant-admin, as planned —
the commit's "admin-gated" means tenant-admin role),
audited `secret.update`, GET renders fingerprints only
(D4/D5/D6: secrets are their own resource, not config
fields). `submitJob` decrypts and stamps
`BOOP_OPENROUTER_API_KEY` with the platform key as
fallback; the runner prefers env over the mounted file
(D4 verbatim). Setup editor validates in the browser over
the extracted JSON Schema with one fixture pinned against
the runner's validator (D3's anti-fork requirement).
"Test on a sample PR" deferred as planned.

### BOOP-41 (repos, members, audit)

The six tenant-scoped endpoints landed per D1/D2 — repos
reusing the BOOP-14 onboarding core (list with stale
derivation, onboard, resync, DELETE audited `repo.remove`),
members list/invite/role/remove with the store-enforced
last-admin guard (`store.ErrLastAdmin` → 409, mirrored in
the UI). One positive deviation: invite-by-login resolves
through the **tenant's own App installation** rather than
the receiver's platform GitHub client — better isolation,
worth adopting as the pattern. The audit screen landed
with `<TimeRangePicker>` + CSV.

### BOOP-42 (reports, PRs, billing)

Chart primitives landed in `packages/ui` as planned
(`TimeSeriesChart`, `BarSeriesChart`, `DonutChart`) plus
`PrStatusBadge` (D2/D4). Reports follow the spec's
by-model/by-skill/by-user/by-repo dimensions with the
by-lens wording flagged (D1). Review now surfaces 429/409
as status text with a run link — the plan's risk note,
implemented. Billing renders plan + limits + usage bars
with the invoices empty-state and Stripe stub (D5).

## Wave-level findings

1. **Landing order inverted.** The admin wave (279, 286, 287) merged before the tenant wave (280–285) — the
   stack's 279 → 280–285 → 286/287 order didn't hold. It
   cost nothing: 286/287's receiver work was
   self-contained, and the only casualty was 286's
   ConfigForm lift, which had nothing to lift yet.
2. **Migration coordination resolved by renumbering.** v16
   `platform_admins` (279) → v17 offboard stamps (286) →
   v18 `feature_flags` (287) → v19 `tenant_secrets` (283).
3. **The plans' flagged deviations were all honored:**
   no Next-side auth callbacks, no X-Tenant-Id, DataTable
   over CostTable, lens→skill naming, 287f deferred.
4. **Boop reviewed the tenant wave**; B1/B2/F1–F6 landed
   before merge (including the run-response field fix).
5. Phase 10 landed as `164a283` with the plan's pins:
   `pnpm@12.5.1`, turbo ^2.5.8, Next 14.2.35, `jose` ^6 in
   both apps.

## Open follow-ups (still live)

- Setup "Test on a sample PR" — needs a setup-only Job
  endpoint (deferred, 283 D3).
- ConfigForm lift into `packages/ui` (286 D4) — deferred;
  the tenant screens own their forms; the admin config tab
  uses per-field JSON editing + audit-derived override
  badges. Revisit if 282's forms get a second consumer.
- Persona LLM preview (287f) — waits for BOOP-48.
- Stripe invoices/portal — stub remains (BOOP-26
  follow-up).
- CostTable's real cost-shaped consumer (run-level cost
  data) — still unowned; the admin billing page uses
  DataTable + bars.
- Install-session handoff (`X-Boop-Session-Setup` →
  cookie) — receiver-side mint confirmed; the browser-side
  conversion path was not re-verified in the landings —
  keep on the BOOP-45 checklist.

## Index

This evaluation is referenced from the plans README index;
the per-ticket plans remain the record of intent, this
document the record of what actually shipped.
