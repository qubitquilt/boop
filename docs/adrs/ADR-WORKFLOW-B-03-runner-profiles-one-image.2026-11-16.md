# ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16

## Status

- `Settled` (Phase 1 review & autofix profiles, 2026-11-18):
  - `BOOP-538` (migration v62): `profiles` table with `engine` (`opencode`)
    and `review` profile.
  - `BOOP-522` (migration v63): profile (`facet`) hashed into the bounded
    run identity `boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}`.
  - `BOOP-564` and `BOOP-565` (migration v67): receiver mints narrowed
    per-Job installation tokens into `<job-name>-github-token` Secrets
    (mounted 0400 at `/secrets/github-token`), the App private key is no
    longer mounted into runner Jobs, `review` is narrowed to
    `contents: read` + `issues/pull_requests: write` (`repository_scope:
'repo'`), `review-autofix` carries `contents: write`, and effective
    `activeDeadlineSeconds` is capped at 3300s (below the 1h token TTL).
- Open question 4 (App permission ceiling for future coding profiles)
  remains open for Phase 2 before any coding profile is added.

---

## Context

The factory needs several runner types with different authority: review
(read and comment), autofix (push to a PR branch), and later triage,
planning, coding, and learning. The question was whether each type needs
its own container image.

Facts from the repo as of 2026-11-16:

- **One production image.** `apps/runner/Dockerfile` builds the runner.
  The `bench` target is built from the same file, which shows multiple
  targets already work. The image already carries node, git, tokenade,
  and Python, Go, Java, and Rust toolchains.
- **Per-Job image resolution.** `apps/receiver/internal/webhook/jobbuilder.go`
  builds each Job. A tenant's `runner_image` document can override the
  image.
- **The Job holds the App key.** Every Job mounts `GITHUB_APP_PRIVATE_KEY`
  from `boop-secrets` as a file. The runner mints its own installation
  token during `handshake` (`apps/runner/src/lib/github/auth.ts`). That
  request sends no `permissions` or `repositories`, so the token carries
  the full installation scope.
- **Review already writes.** When the `auto_fix` flag is on, the review
  runner commits and pushes to the PR head (`apps/runner/src/lib/autofix_ship.ts`).
  A "read-only review" profile is not what the code does today.
- **Tool limits are code.** `run_command` has a denylist and the fixer
  has a git allowlist, both enforced in `apps/runner/src/lib/tools.ts`.

---

## Decision

1. **One runner image for all runner types** for now. Runner types are
   **profiles**, data the receiver resolves per Job. The factory brief said
   "pre-built images"; this is a deliberate divergence from it, confirmed
   2026-11-16. The brief's own example was a credential and an enablement
   difference rather than a toolchain difference, and a profile satisfies
   that. Image splits stay triggered, not scheduled.
2. A profile holds: token permissions, repository scope, the enabled tool
   set, the **execution engine (harness)**, the Job deadline, and the
   resource class. Profiles are versioned with the receiver's config.
   **The profile is also part of the run identity** (2026-11-16): the run
   ID is the Job name, so two runner types reviewing one SHA would collide
   on it. The profile goes into the hash that makes the name unique, and
   the workflow's definition names the profile it consumes.
3. **The credential boundary moves to the receiver.** The receiver mints a
   narrowed installation token per Job, passes it in a per-Job Secret
   (the same pattern as the BYOK Secret, BOOP-293), and the runner
   **stops mounting the App private key**. The token's one-hour lifetime
   has to cover the Job's effective `activeDeadlineSeconds` plus the time
   the Job spends Pending, and a tenant may override that deadline through
   `runner_resources`, so the rule is stated rather than assumed.
4. **Image splits are triggered, not scheduled.** The first step is a
   named Dockerfile target. A separate image happens only when a trigger
   below fires.

### Execution engines (harness)

Adopted from kagent's Harness model (2026-11-16): a profile names its
execution engine as data, the way kagent's `Harness` resource selects its
Go or Python ADK, Codex, Claude, or a custom runtime.

- The profile field is `engine`. Today's value is `opencode`, the runner's
  embedded OpenCode host, and it is the only implementation at first.
- The profile may also carry engine settings (model routing, budget) that
  the engine contract consumes. Token permissions, tool gating, and the
  deadline stay profile-level and apply to every engine.
- A new engine lands only behind a contract: it must expose the runner's
  tool surface (`run_command`, `read_file`, `git_diff`, and the fixer's
  git allowlist) and emit the same telemetry and artifacts, or it is
  profile-gated to engines that can.
- Engines do not change the credential boundary. A `codex` engine still
  runs inside the Job and still uses the per-Job scoped token.

This is a schema decision, not a new runtime: no second engine ships until
a runner type needs one.

---

## Options considered

| Option                                  | Credential boundary                      | Tool boundary                | CI and release cost            | Image weight | Verdict                                    |
| --------------------------------------- | ---------------------------------------- | ---------------------------- | ------------------------------ | ------------ | ------------------------------------------ |
| **A. One image, profiles as data**      | Receiver-minted narrowed token           | Profile gates in runner code | None                           | Unchanged    | **Recommended**                            |
| B. Named Dockerfile targets per type    | Same as A                                | Same as A                    | One more build target          | Per target   | Use when a trigger fires                   |
| C. Separate Dockerfile or repo per type | Same as A                                | Same as A                    | Two pipelines, two digest pins | Per image    | Only if dependencies diverge               |
| D. Separate GitHub App per tier         | Strongest: the App itself is the ceiling | Same as A                    | Tenants install two Apps       | Unchanged    | Revisit if the App ceiling is unacceptable |

### Why images are the wrong boundary

A separate image does not stop a review Job from using the App key it
holds. Credential scope is the real boundary. An image split is defense in
depth at best. The runtime already contains `git`, so a push is only
blocked by GitHub when the token lacks `contents: write`. That makes the
token the enforcement point and leaves image contents as a secondary
concern.

### Split triggers

A profile gets its own image or target when any of these holds:

1. It needs a runtime that materially grows or risks the image. Examples:
   a headless browser for UI verification, or a container runtime for
   sandboxed execution.
2. It needs a different platform or base. The `bench` target already
   forces amd64 separately.
3. Its trust argument depends on a binary being absent, and a token
   scope cannot express that. Record the argument if it arises.

---

## Consequences

### Positive

- No CI or release change. Profiles are receiver configuration and runner
  code paths keyed on a profile name.
- Review tokens are narrowed. A compromised review Job can read the repo
  and write comments, and cannot push.
- The runner no longer receives the App private key, which removes the
  most sensitive secret from every Job.

### Negative and trade-offs

- **Autofix changes profile.** Autofix needs `contents: write`. A narrowed
  review token cannot push. Autofix must be its own profile
  (`review-autofix`), gated by the `auto_fix` flag and by its token. This
  is a visible behavior change and needs a product call.
- **The App installation is the ceiling.** A narrowed token cannot exceed
  the permissions the App holds on the installation. The App must be
  installed with the union of permissions the profiles need. The standing
  risk therefore sits in the App key held by the receiver, which is why
  its handling matters more than the image.
- **Token lifetime.** Installation tokens last one hour. Review Job
  deadlines are 30 and 45 minutes (`docs/receiver.md`, BOOP-455), so a
  per-Job token fits review. Long-running coding Jobs need a refresh path
  (see Open questions).
- **Migration.** The runner's `handshake` changes from minting to reading
  a file. Tests in `apps/runner` and the receiver's Job builder tests
  change with it.

---

## Affected threads and tickets

| Thread   | Tickets                                                         | How this decision affects it                                   |
| -------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| B        | Profile schema, receiver token minting, runner handshake change | New prerequisites for any runner type beyond review            |
| B        | Autofix as `review-autofix` profile                             | Behavior change: push only under a token that allows it        |
| B        | Tool-set gating per profile                                     | Extends `apps/runner/src/lib/tools.ts`                         |
| SECURITY | Credential boundary                                             | Moves the App private key out of the runner                    |
| INFRA    | `docs/secrets.md`, Job builder                                  | Per-Job token Secret; the App key stops appearing in Job specs |

The Phase 1 orchestration spike does not depend on this ADR. It runs on
the existing mint path.

---

## Open questions

These block `Proposed` -> `Settled`.

1. **Which App key signs for a tenant? RESOLVED by trace, 2026-11-16.**
   **One platform App signs for every tenant.** The evidence:

   - `apps/receiver/cmd/receiver/main.go` builds exactly one
     `boopgithub.AppConfig` from `GITHUB_APP_ID` and
     `GITHUB_APP_PRIVATE_KEY`, both sourced from `boop-secrets`
     (the platform Secret backed by OpenBao).
   - `apps/receiver/internal/webhook/jobbuilder.go` mounts that same
     `boop-secrets` key into every review and init Job and passes
     `GITHUB_APP_ID` from the same Secret; the installation id rides the
     webhook delivery.
   - `apps/receiver/internal/store/tenants.go` carries exactly three
     encrypted blobs per tenant (`client_secret_enc`,
     `webhook_secret_enc`, `openrouter_key_enc`) and no per-tenant
     private key. The `github_app_id` column is a misnomer:
     `apps/receiver/internal/webhook/installation.go` writes
     `appID := meta.InstallationID` into it, and the BOOP-12 backfill
     migration joins `tenants.github_app_id` to `runs.installation_id`.
     The column holds the platform App's **installation id** on the
     tenant's org.
   - `docs/secrets.md` ("GitHub App setup walkthrough") describes creating
     one App and installing it per tenant org. The phrase "per-tenant
     Apps carry their own KMS-encrypted secret in the tenants row" refers
     to the row, not to separate Apps.

   Consequence: tenant isolation is by installation id only. The narrowed
   per-Job token (Decision 3) works unchanged with one App, because
   GitHub's access-token request can narrow below the App's own
   permission ceiling per token.

   **New consequence this trace surfaced:** the platform App's
   permission set is the ceiling for every tenant and every runner type.
   Granting a coding profile its permissions means editing the platform
   App and re-accepting the prompt on **every** tenant installation. See
   Open question 4, which this trace sharpens.

2. **Autofix as its own profile? RESOLVED (`BOOP-565`, migration v67).**
   Yes: `review-autofix` is its own profile carrying `contents: write`
   when `auto_fix` is enabled, while `review` is narrowed to
   `contents: read`.
3. **Long Jobs. RESOLVED for Phase 1 (`BOOP-564`); open for Phase 2
   coding Jobs.** Review and autofix Jobs cap effective
   `activeDeadlineSeconds` at 3300s (below the 1h installation token
   TTL). A token-refresh endpoint authenticated by the per-Job HMAC
   (`BOOP_JOB_TOKEN_SECRET`) remains an option if Phase 2 coding Jobs
   require deadlines beyond one hour.
4. **App ceiling, sharpened by the trace (Phase 2).** There is already one App, so
   the choice is not "one App vs one per tier" as a greenfield; it is
   "edit the one App's permissions (every tenant re-accepts)" versus
   "introduce a second App for write-capable profiles (new tenant
   onboarding step)" versus "write-capable profiles mint a short-lived
   user/CLI token through an approval flow instead of an App permission".
   Choose before the coding profile exists.

---

## References

- `docs/adrs/ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16.md`:
  the substrate, decided separately.
- `docs/adrs/ADR-SECURITY-B-01-sandboxed-runner-jobs.2026-11-16.md`: kernel
  isolation. It complements this ADR: gVisor protects the host, this ADR
  scopes the credentials inside the Job.
- `docs/references/2026-11-16-orchestration-plan.md`: the plan this ADR
  feeds.
- `apps/runner/Dockerfile` (`production`, `bench` targets).
- `apps/receiver/internal/webhook/jobbuilder.go`: Job construction, App key
  mount, `reviewJobEnvVars`.
- `apps/runner/src/lib/github/auth.ts`: `mintInstallationToken`.
- `apps/runner/src/lib/autofix_ship.ts`: the push path.
- `apps/runner/src/lib/tools.ts`: tool denylist and fixer allowlist.
- `docs/agents/change-discipline.md`: the security-posture rule that makes
  this a maintainer call.
