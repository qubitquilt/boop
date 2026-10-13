# BOOP-283: web-tenant — settings (budget, runner, setup, secrets)

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

The remaining tenant-admin configuration screens: budget,
runner image + resources, the `.boop/setup.yaml` editor, and
the secrets page. Closes the settings section.

## Sub-tickets

- 283a: `/t/[slug]/settings/budget`. Monthly USD cap input,
  alert threshold percentages, on-cap behavior enum
  (`pause`/`continue`/`continue-bill-overage`). Current usage
  progress bar reads from the billing endpoint (BOOP-285c).
  PATCHes `tenant_config.budget`.
- 283b: `/t/[slug]/settings/runner`. Image source dropdown
  (`stable`, `latest`, pinned tag) + digest display. CPU +
  memory request / limit inputs. Active deadline input. Per-
  stage timeout inputs. PATCHes
  `tenant_config.runner_image` and `runner_resources`.
- 283c: `/t/[slug]/settings/setup`. YAML editor for
  `.boop/setup.yaml`. Validate button parses + lints against
  the JSON Schema from BOOP-202. "Test on a sample PR" button
  kicks off a setup-only Job against the latest head SHA.
  PATCHes `tenant_config.setup_manifest`.
- 283d: `/t/[slug]/settings/secrets`. OpenRouter key
  `<SecretInput>` + fingerprint + last-rotated stamp. Rotate
  button generates a suggestion. GitHub App credentials shown
  read-only. Audit log of every secret write.

## Files

- `apps/web-tenant/src/app/t/[slug]/settings/budget/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/runner/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/setup/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/secrets/page.tsx`

## Exit criterion

A tenant admin sets a $50 monthly cap and `pause` on-cap
behavior; the next Job that would exceed the cap gets
`rate_limited`. They change the runner image to a pinned
digest; the next Job pulls that digest. They paste an
OpenRouter key; the runner reads it from the new secret on
the next Job.

## Depends on

- BOOP-273, BOOP-280, BOOP-278

## Stack slot

35.