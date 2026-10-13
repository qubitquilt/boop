# BOOP-366: web-tenant — signup copy for the deactivated flow

## Status

Landed on `brave-toucan` (`3d4357b`), merged to main via PR #377 (`06dc000`). Exit-criterion verification: not recorded.


## Goal

Rewrite `/signup` so it describes what now happens: install
creates the tenant, an operator reviews it, you get an email
when it goes live. Today the page says the opposite.

## Background

`apps/web-tenant/src/app/signup/page.tsx` renders a
`closed` branch off `process.env.BOOP_SIGNUP_MODE` and
carries a comment naming the allowlist as the invite
mechanism (`:78-86`):

```
Boop is in a closed beta right now — signup is invite only.
Have an invite? Install below and your tenant goes live. ...
If not, ping us at hello@booppr.com.
```

BOOP-365 deletes that env var, so the branch has no input and
the page has no beta state left to render.

More importantly the copy is now wrong in substance:

- **"Have an invite?"** — there is no invite. Anyone can
  install; the gate is an operator reviewing the queue.
- **"your tenant goes live"** (`:103`, step 2) — it does not,
  not automatically, and not in about a minute. The tenant
  lands deactivated and waits.
- **"ping us at hello@booppr.com"** — the flow no longer
  needs a mailbox. Installing *is* the contact; the admin
  tenant list is the queue. BOOP-365's acceptance criterion
  promises the install creates the tenant, so the page should
  say so.

## Scope

1. Delete the `closed` branch and the `BOOP_SIGNUP_MODE`
   read (`:78-99`). One banner, no env dependency — which also
   removes the last reader of that var from the web-tenant
   Deployment (`apps/k8s/base/web-tenant.yaml:57-61`, deleted
   in BOOP-365).
2. Rewrite step 2 of the ordered list (`:103`) to match the
   real sequence: GitHub confirms the install, your tenant is
   created and queued for review, we email you when it is
   live.
3. Replace the invite/mailto banner with the three-step
   expectation: install → we review → email. Keep it to one
   sentence; the ordered list carries the detail.
4. Leave `/signup/done` alone. Its polling behaviour is
   unchanged by BOOP-365 — the row lands faster now (no
   allowlist to reject it), so the 5-minute
   `POLL_MAX_MS` ceiling has more headroom, not less.

## The email promise

The copy will say an operator emails on activation. Nothing
sends it yet — BOOP-365's non-goals defer it. Either wire the
notification before this lands, or treat the sentence as the
beta's stated policy and track the gap. Flagging it here
because a public promise with no sender is the kind of thing
that quietly becomes a support burden.

## Non-goals

- No change to the polling logic, the proxy rewrites, or the
  OAuth hand-off.
- No pricing, billing, or plan copy. `signupUrl(plan)` in
  `apps/web-site` appends a `?plan=` this page never reads;
  that is BOOP-367's cleanup.
- No admin-side copy.

## Acceptance

- `pnpm --filter @boop/web-tenant lint`, `typecheck`, and
  `test` pass.
- `grep -rn "BOOP_SIGNUP_MODE" apps/` returns nothing.
- Every factual claim on the page matches BOOP-365: the
  install creates the tenant, activation is operator-driven,
  and nothing runs before then.

## Risk

Docs-shaped: server-rendered copy with no logic behind it
once the branch is gone. Narrow validation; no suite beyond
the package's own three.

## Related

- BOOP-365 — the behaviour this describes. Land first.
- BOOP-241 — the setup_url redirect that lands on
  `/signup/done`.
- BOOP-367 — the marketing-site trim, including the
  `?plan=` parameter this page ignores.