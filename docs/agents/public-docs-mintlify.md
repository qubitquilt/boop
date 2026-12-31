# Public docs on Mintlify (maintainer automation)

Unpublished. This doc is the operator-side automation note for the
public documentation site. It is not part of the published pages and
must never be moved under the public content directory.

## What exists in this repo

- `public-docs/docs.json` — the Mintlify configuration. Current
  Mintlify config is `docs.json` (`mint.json` is deprecated; running
  the dev command once migrates it). Page paths resolve relative to
  the directory containing `docs.json`.
- `public-docs/**/*.mdx` — public content, separate from internal
  `docs/`. Internal docs are never published verbatim; reuse is
  sanitized and traced to code.
- Nothing else. No Mintlify workflow file is committed yet: creating
  one claims a Mintlify site, which is the maintainer's external step
  below.

## Local preview and validation

From the content directory:

```sh
cd public-docs
npx mint dev --no-open     # preview at http://localhost:3000
npx mint validate          # strict build; checks referenced specs
npx mint broken-links      # after moving or renaming pages
npm i -g mint              # optional global install (sudo on permission errors)
```

`mint validate` builds in strict mode and exits non-zero on errors.
Run it before every docs commit that touches `public-docs/`.

## Connecting the repo (maintainer step, needs accounts)

Platform facts below were verified against current Mintlify docs
(ctx7, `mintlify/docs`) at creation time. Re-check if Mintlify changes
its dashboard before connecting.

1. In the Mintlify dashboard, create or open the BoopPr docs project.
2. **Settings → Git**: connect this GitHub repository and install the
   Mintlify GitHub App. Mintlify auto-deploys when changes push to the
   deployment branch (the default branch). Set the deployment branch
   to the branch that should publish production docs.
3. **Monorepo path**: enable the toggle that says the config file is in
   a subdirectory, and enter `/public-docs` (no trailing slash). Saving
   triggers a deployment from that path. This repo is a monorepo:
   `apps/`, `packages/`, and internal `docs/` stay unpublished because
   only the configured content directory is deployed.
4. Push to the deployment branch to publish. A failed strict build
   fails the deployment; fix `docs.json` or page errors and push again.

Alternative CLI flow (also verified): from the repo root, with a GitHub
origin remote and the GitHub CLI signed in,
`mint deploy --github --subdomain <name>` provisions/reuses the site,
trusts the repository, and writes a GitHub Actions workflow that
deploys on push. Add `--directory public-docs` when docs live in a
subfolder. Do not run this speculatively: it claims a subdomain.
Prefer the dashboard flow above unless the maintainer chooses the
workflow variant.

## Preview deployments

- A pull request targeting the deployment branch gets an automatic
  preview deployment, linked by the Mintlify bot in the PR. The preview
  rebuilds on every push to the PR branch and is deleted on merge,
  close, or branch deletion. Preview URLs combine project subdomain
  and branch name and are public by default.
- Preview deployments require a paid Mintlify plan (verified in current
  docs). Restricting preview access needs Enterprise.
- Manual previews for any branch: dashboard **Previews → Create custom
  preview**. A user with write access can also build a preview on
  demand for other-branch PRs via the skipped check.
- Custom domains apply to production only, never to previews.

## Custom domain: docs.booppr.com (maintainer step, needs Cloudflare)

Mintlify dashboard custom-domain flow for a subdomain. The dashboard
prints the exact record values for this site; the targets below are
the verified shapes. Do not invent the TXT values.

1. In the Mintlify dashboard, add the custom domain `docs.booppr.com`.
   The dashboard displays, for a subdomain:

   ```text
   TXT    _acme-challenge.docs   <value shown in your dashboard>
   TXT    _cf-custom-hostname.docs   <value shown in your dashboard>
   CNAME  docs   cname.mintlify.builders
   ```

   The verified CNAME target is `cname.mintlify.builders` (EU hosting:
   `cname.eu.mintlify.builders`; apex domains get an `A` record instead
   — not applicable to `docs.`).

2. At the DNS provider (Cloudflare), add the two `TXT` records first.
   Wait until both show verified (green check) in the dashboard. The
   dashboard verifies TXT records before certificate provisioning can
   complete.
3. Only then add (or update) the `CNAME`:

   ```text
   type: CNAME
   name: docs
   target: cname.mintlify.builders
   ```

4. Allow propagation (dashboard polls DNS in the background; plan for
   minutes to hours). TLS provisions after TXT verification.

### Cloudflare-proxied caveat

If the `docs` record is proxied through Cloudflare (orange cloud), the
TXT records cannot show verified before the CNAME points at Mintlify,
even when `dig` resolves them correctly. For a proxied record: add the
TXT records, switch the CNAME immediately without waiting, and expect
a brief invalid-certificate window during provisioning. For zero
downtime during migration, set the record to DNS only (gray cloud) so
pre-validation completes first, then enable the proxy if desired.
On Cloudflare DNS itself, keep SSL/TLS mode "Full (strict)" and leave
"Always Use HTTPS" off for this record; any CAA records must allow
Let's Encrypt issuance, and never redirect the ACME challenge path.

## What this change deliberately did not do

- No Mintlify account connection, no subdomain claim, no workflow file
  committed, no DNS change, no cluster change. The site is buildable
  and previewable locally only.
- No internal doc moved, renamed, or published. `docs/receiver.md`,
  `docs/runner.md`, and `docs/secrets.md` were not edited; public pages
  follow their truth and flag drift instead of rewriting it.

## Audit classification (creation-time summary)

- **Publish, sanitized:** root README product description, product
  surface doc, CLI doc, architecture flow, deployment GitHub App setup
  (permissions/events/URLs), pricing ladder limits from code, receiver
  and runner READMEs (env, commands), package READMEs (contrasts and
  regeneration), chart README shape, web app routes and middleware.
- **Rewrite against code:** env tables (traced to boot/consumer code),
  route surface (traced to mux registrations and the OpenAPI spec),
  install versions (traced to `go.mod`, `package.json`, Dockerfiles,
  Compose), tenant/admin guides (traced to routes and gates).
- **Omit internal:** operations runbooks, secrets inventory values and
  wiring specifics, infrastructure map, release runbook, competitive
  landscape, speed/change discipline, design docs, ticket material,
  live-cluster specifics (hosts, digests, namespaces beyond generic
  defaults), commercial prices, and any credential-shaped example.
