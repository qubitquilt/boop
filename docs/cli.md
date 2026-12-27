# boop CLI

A command-line client for the `boop-receiver` HTTP API. The
CLI is the operator-side companion to the tenant UI: same
session auth, same RBAC, same data shape — text-first and
scriptable (BOOP-46).

- **AI agents** (primary): `--json` flag, env-driven config, no
  interactive prompts, predictable exit codes. Errors print as
  `{"error":{"status":N,"body":"..."}}` in JSON mode.
- **Humans**: human-readable tables by default, with `--json` for
  piping to `jq`.

The CLI lives in `apps/cli/` and is a separate Go module
(`github.com/michaelruelas/boop-cli`). It builds, tests, and
versions independently of the receiver.

## Authentication (BOOP-46)

The CLI is session-based. `boop auth login` runs the loopback
OAuth flow:

1. The CLI starts a listener on `127.0.0.1` on a random port
   and opens the receiver's per-tenant login URL in a browser.
2. The receiver runs the normal GitHub OAuth dance, checks the
   user's membership, and checks the CLI's public client id
   (`boop-cli`) against the tenant's
   `allowed_cli_client_ids` allow-list.
3. The browser bounces to the loopback listener with a one-time
   code. The page says "authorized; return to the terminal".
4. The CLI trades the code for a session JWT and stores it at
   `~/.config/boop/session.json` (mode `0600`).

```sh
boop auth login acme          # log in and make acme active
boop auth login acme --no-switch
boop auth logout              # clear the session (and revoke the jti)
```

The session expires after 24h. The CLI refreshes it on use
through `POST /auth/tenant/<slug>/refresh`, so an active session
does not expire mid-work. `BOOP_USE_KEYCHAIN=1` stores the
session in the macOS Keychain (Linux: `secret-service` via
D-Bus); the file remains the fallback.

The tenant's allow-list is provisioned at install time. An
operator can revoke CLI access per tenant by emptying
`tenants.allowed_cli_client_ids`; the next login fails with 403
at the receiver, before GitHub is involved.

### Offline vs online reviews

The CLI's `boop prs review` is the production review path: it
always goes through the receiver, always counts against the
active tenant's daily cap, and always uses the tenant's runner
image, budget, and persona.

`boop-local` (the standalone local command built from
`apps/runner/`) is a different
tool: the operator's local reviewer. It uses the operator's
`gh auth` token and their own OpenRouter key, never touches the
receiver, and never lands in any tenant's run history. It is
unmetered because no tenant is involved. The source-mode equivalent
is `bun run review`. See
[operations.md](./operations.md#offline-vs-online-reviews) for
the operator-facing summary.

### Local reviewer command

`boop-local` is the standalone local reviewer. Build and install it
from `apps/runner`:

```sh
make -C apps/runner build-local-cli
make -C apps/runner install-local-cli
boop-local doctor
boop-local review 'owner/repo#123'
```

The command uses the operator's GitHub and OpenRouter credentials and
never contacts the receiver. Its OpenTUI view shows the same stage
transitions as the admin waterfall, tails live model reasoning and tool
activity, and opens a command palette on Ctrl+K (Cmd+K where the terminal
delivers the meta modifier) for model, clone
mode, and rerun commands. `boop-local --help` lists the non-interactive
flags; `--no-tui` selects plain progress output. The install also provides
`boop-review` as a compatibility alias; the original positional review
syntax continues to work.

After a local review, copy the agent prompt from `fix-prompt.md` in the
artifact directory, or print it from the latest local review for a PR:

```sh
boop-local prompt 'owner/repo#123' > fix-prompt.md
boop-local prompt 'owner/repo#123' --all
boop-local prompt --out /path/to/output
```

The command works offline, including with existing artifacts. It shows the
reviewed head SHA, which may differ from the current PR head. The default
includes actionable findings; `--all` (or `--include all`) adds rejected candidates as
context only. Unreadable files and corrupt manifests fail the command
instead of silently omitting context or selecting an older review. Use
`--out` to select a known artifact directly. Nothing is posted to GitHub.

## Connecting to a receiver

The CLI defaults to the in-cluster service address:

```
BOOP_API_URL=http://boop-receiver.dev-tools.svc.cluster.local:8080
```

### Local (port-forward)

```sh
kubectl -n dev-tools port-forward svc/boop-receiver 8080:8080 &
export BOOP_API_URL=http://localhost:8080
boop auth login acme
```

The session endpoints (`/auth/tenant/*`, `/api/tenants/*`,
`/api/me/*`) authenticate with the `boop_session` cookie the CLI
sends on every request. The legacy legacy read endpoints
(`/api/reviews`, `/api/runs`, `/api/stats`,
`/api/installations`) stay unauthenticated at the receiver
layer (Job metadata only) and work without a session.

## Install

The install script downloads the latest release binary for your OS
and architecture (Linux and macOS, amd64 and arm64), verifies its
SHA-256 against the release checksums file when one is published,
and installs it to `~/.local/bin/boop`:

```sh
curl -fsSL https://booppr.com/install.sh | bash
```

Pin a version by passing it to the script (`0.2.0` or `v0.2.0`):

```sh
curl -fsSL https://booppr.com/install.sh | bash -s -- 0.2.0
```

### Manual download

Release assets are versioned raw binaries
(`boop-<version>-<os>-<arch>`) plus `boop_sha256sums.txt`.
Releases before the versioned naming (v0.2.0 and earlier) used
bare names (`boop-linux-arm64`) and carry no checksums file.
Verify only the downloaded asset's line — the sums file also
lists the other three binaries, which a full `sha256sum -c`
would report as missing (macOS: `shasum -a 256 -c -`):

```sh
VERSION=0.2.0
curl -fsSLO "https://github.com/qubitquilt/boop/releases/download/v${VERSION}/boop-${VERSION}-linux-arm64"
curl -fsSLO "https://github.com/qubitquilt/boop/releases/download/v${VERSION}/boop_sha256sums.txt"
grep " boop-${VERSION}-linux-arm64$" boop_sha256sums.txt | sha256sum -c -
install -m 0755 "boop-${VERSION}-linux-arm64" ~/.local/bin/boop
```

### From source or Docker (developers)

```sh
cd apps/cli
make build        # -> bin/boop
make install      # or copy to $GOPATH/bin/boop
```

Or via Docker / distroless:

```sh
make docker-build  # ghcr.io/qubitquilt/boop-cli:latest
```

## Configuration

Config resolves from three layers, lowest to highest precedence:

1. **Built-in default**: `api_url` =
   `http://boop-receiver.dev-tools.svc.cluster.local:8080`.
2. **`$XDG_CONFIG_HOME/boop/config.json`** (falls back to
   `~/.config/boop/config.json`). Optional. File mode `0600`.
3. **Environment variables**: `BOOP_API_URL`, `BOOP_TENANT_ID`,
   `BOOP_SESSION_FILE`, `BOOP_RUNNER_TOKEN` (deprecated). Env
   always wins; empty env vars are no-ops.

Config fields: `api_url`, `session_file`, `tenant_id`,
`tenant_role`, `oauth_client_id`. `boop config set` writes only
`--api-url`, `--session-file`, and `--oauth-client-id`. The
legacy `--runner-token` / `--dashboard-token` flags are retired
from the write surface (BOOP-46).

```sh
boop config show
boop config set --api-url http://localhost:8080
```

## Global flags

| Flag        | Purpose                           |
| ----------- | --------------------------------- |
| `--json`    | Output raw JSON instead of tables |
| `--timeout` | Request timeout (default 30s)     |
| `--version` | Print version and exit            |
| `--short`   | With `--version`: print SHA only  |

Flags work in any position. `boop runs --json list` and
`boop --json runs list` both produce JSON output.

## Commands

### `boop tenant`

```sh
boop tenant list          # memberships (slug, role) of the logged-in user
boop tenant use acme      # make acme active (verified against /api/me/tenants)
boop tenant show          # active tenant, role, session expiry
boop tenant logout        # clear the session
```

### `boop runs list`

The active tenant's run history (proxy to
`GET /api/tenants/<id>/runs`, the same surface the runs page
uses):

| Flag              | Purpose                                        |
| ----------------- | ---------------------------------------------- |
| `--owner`         | Filter by owner (exact match)                  |
| `--repo`          | Filter by repo (exact match)                   |
| `--status`        | `pending                                       | running | succeeded | failed` |
| `--mine`          | Only runs triggered by the logged-in user      |
| `--triggered-by`  | Alias of `--mine` (the spec's param name)      |
| `--from` / `--to` | Inclusive RFC3339 bounds on `started_at`       |
| `--cursor`        | Paginated cursor from a previous `next_cursor` |
| `--limit`         | Page size (1..200, default 50)                 |

```sh
boop runs list --status failed --mine --limit 20
boop runs list --repo boop --json | jq '.runs[-1]'
```

### `boop runs get <run-id>`

One run through the tenant surface
(`GET /api/tenants/<id>/runs/<runID>`, BOOP-38 shape):

```sh
boop runs get boop-review-acme-boop-a1b2c3d5e
boop runs get boop-review-acme-boop-a1b2c3d5e --json
```

### `boop runs prompt <run-id>`

One review's findings rendered as the instructional prompt a
coding agent works from
(`GET /api/tenants/<id>/runs/<runID>/fix-prompt`, BOOP-481).
The default filter is `actionable`: the findings that survived
the kill filter and the validator, whether or not they were
posted inline. The default mode prints the prompt text and
nothing else, so an agent pipes or captures it; `--json` prints
the full response envelope (findings, coverage counts, filter
echo):

```sh
boop runs prompt boop-review-acme-boop-a1b2c3d5e > fix-prompt.md
boop runs prompt boop-review-acme-boop-a1b2c3d5e --include all      # rejected rows ride along, labeled
boop runs prompt boop-review-acme-boop-a1b2c3d5e --include posted   # only what was posted to GitHub
boop runs prompt boop-review-acme-boop-a1b2c3d5e --json | jq .counts
```

### `boop prs list`

The active tenant's tracked PRs:

```sh
boop prs list
boop prs list --repo boop --status succeeded --json
```

### `boop prs review <owner>/<repo>#<number>`

Trigger the on-demand review (BOOP-31). The receiver
rate-limits at 10 reviews/hour/tenant and refuses a duplicate
head SHA with 409. The response carries the new run id:

```sh
boop prs review qubitquilt/boop#191
# run accepted: boop-review-acme-boop-beef12345
# follow up with: boop runs get boop-review-acme-boop-beef12345
```

### `boop prs prompt <owner>/<repo>#<number>`

The PR's findings across every review rendered as the agent
fix-prompt (`GET /api/tenants/<id>/prs/<owner>/<repo>/<number>/fix-prompt`,
BOOP-481). Reads `pr_findings`, so the rows carry the verbatim
code snippet (BOOP-301) and their lifecycle state. Default
filter is `state=open` with every severity; text-only stdout
like `runs prompt`:

```sh
boop prs prompt qubitquilt/boop#191 > fix-prompt.md
boop prs prompt qubitquilt/boop#191 --state all
boop prs prompt qubitquilt/boop#191 --severity blocking,follow-up
boop prs prompt qubitquilt/boop#191 --json | jq '.findings[].fingerprint'
```

### `boop feedback post <run-id>`

Record review feedback (BOOP-31):

| Flag         | Purpose                                      |
| ------------ | -------------------------------------------- |
| `--rating`   | Required, 1-5                                |
| `--category` | Required: `wrong                             | noisy | missed | outdated | other` |
| `--comment`  | Free-text context                            |
| `--finding`  | Finding id the feedback targets (repeatable) |

```sh
boop feedback post boop-review-acme-boop-a1b2c3d5e --rating 2 --category noisy --comment "style nit spam" --finding 3
```

### `boop tenant config set <field> <json-value>` (admin only)

Merge-patch one tenant config field (BOOP-30). A member
session is refused locally with `boop: requires admin role`
before any request leaves the machine; the receiver's RBAC
stays the source of truth.

```sh
boop tenant config set retention '{"days":30}'
```

### `boop rules check <file>`

A local command: it reads the per-language rule catalog off the disk
and prints the rule that wins a file, and the rule file it came from.
It does not call the receiver API — the rules are the runner's prompt
layer, not tenant data — so it needs no session.

```sh
boop rules check src/app.ts
```

```
file:     src/app.ts
language: typescript
rule:     typescript.md
globs:    *.ts, *.tsx, *.mts, *.cts
catalog:  /path/to/boop/apps/k8s/base/runner-config/skills/boop/rules
```

The rules directory is searched upward from the working directory, so
the command works from anywhere inside a checkout. `--rules-dir` and
`BOOP_RULES_DIR` override the search. A file no rule claims is a
normal answer, not an error.

The CLI's matcher is a Go port of the runner's, and the two are pinned
against each other by a shared fixture, so what the command prints is
what the runner does with that file. See
[skills.md](./skills.md#the-per-language-rule-layer-boop-305).

### Legacy commands

`boop reviews`, `boop installations`, `boop stats`, and
`boop runs rerun` predate multi-tenancy. They hit the platform
surface (`/api/reviews`, `/api/runs/{id}/rerun`) and work
without a session. `boop runs rerun` still authenticates with
the legacy `RUNNER_TOKEN` (BOOP-45 kept that read); the CLI
prints a deprecation warning when the token path is used. The
legacy window ends at the `/webhook/legacy` cutover
(BOOP-23).

## Role gates (BOOP-46)

The CLI reads the session's role and:

- refuses admin-only commands (the tenant config mirror) from a
  member session with `boop: requires admin role`;
- prints the role in `boop tenant show`.

The receiver's RBAC (BOOP-25) stays the source of truth — the
CLI check is UX, so a member does not hit a confusing 403.

## Retries

GET requests are retried (up to 3 times) on transient 5xx or
connection errors with a short backoff. The rerun POST endpoint
is also retried because the receiver de-dupes on run ID.
Session requests replay once after a successful refresh on a 401. Retry attempts are logged to stderr.

## Exit codes

| Code | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 0    | Success                                                          |
| 1    | API error (non-2xx), auth failure, network error, or usage error |
| 2    | (reserved; not currently emitted)                                |

## Agent usage notes

- `boop runs list --json | jq -r '.runs[] | select(.status=="failed") | .id'`
  -> feed into `boop runs get`.
- Start a remediation task with `boop prs prompt <owner>/<repo>#<number>`
  or `boop runs prompt <run-id>` (BOOP-481): the prompt names every
  finding with severity and path:line, and asks for a final report
  keyed by finding id. On a run, the pk printed beside each finding is
  the value `boop feedback post --finding` takes, so results map back.
- Set `BOOP_API_URL` per invocation for agents; the session
  file path follows `BOOP_SESSION_FILE`.
- `--json` errors are structured: parse `{"error":{"status":N,"body":"..."}}`.

## Related

- [receiver.md](./receiver.md) — the receiver HTTP API + types
- [architecture.md](./architecture.md) — system flow
- [operations.md](./operations.md#offline-vs-online-reviews) — the metering split
