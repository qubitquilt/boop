# BOOP-282: web-tenant — settings (persona, models, lenses)

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

The three highest-value tenant-admin configuration screens.
Together they cover the persona, per-stage model + temperature,
and lens enable / disable / custom-prompt use cases the user
specified.

## Sub-tickets

- 282a: `/t/[slug]/settings/persona`. Form for
  `{name, voice, signature, vocabulary, sample_lines}`. Live
  preview pane shows "Here's what 'good catch' would sound
  like with this persona." PATCHes
  `tenant_config.persona` via BOOP-273a.
- 282b: `/t/[slug]/settings/models`. Table per stage
  (walkthrough, classify, experts:code-quality through
  experts:deep, narrate, ste-polisher). Each row: model
  dropdown + temperature slider + max-tokens input. "Test
  connection" button per row calls OpenRouter with the chosen
  model. "Use defaults" reset. PATCHes
  `tenant_config.models`.
- 282c: `/t/[slug]/settings/lenses`. List of platform lenses
  with enable/disable toggle + custom-prompt textarea per
  lens. "Add custom lens" button opens a form. PATCHes
  `tenant_config.default_lens_set` and `custom_lenses`.

## Files

- `apps/web-tenant/src/app/t/[slug]/settings/persona/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/models/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/lenses/page.tsx`

## Exit criterion

A tenant admin edits the persona; the form saves; the next
runner Job picks up the new persona. They change the
walkthrough model from the default to
`anthropic/claude-3.5-sonnet`; the test-connection call
returns a 200. They disable the `deep` lens; the next runner
Job skips it.

## Depends on

- BOOP-273, BOOP-280, BOOP-278

## Stack slot

34.