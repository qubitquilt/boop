# boop CLI

> Full documentation: [`docs/cli.md`](../../docs/cli.md)

A command-line client for the boop receiver API — the
operator-side companion to the tenant UI: same session auth,
same RBAC, same data shape (BOOP-46).

- **AI agents** (primary): `--json` flag, env-driven config, no
  interactive prompts, predictable exit codes. Errors print as
  `{"error":{"status":N,"body":"..."}}` in JSON mode.
- **Humans**: human-readable tables by default, with `--json` for
  piping to `jq`.

Log in with `boop auth login <tenant>` (loopback OAuth; the
session lands in `~/.config/boop/session.json`, mode `0600`).

### Offline vs online

`boop prs review` is the production review path: it always
goes through the receiver and counts against the tenant's
daily cap. The standalone `boop-review` command (built from
`apps/runner/`) is the operator's local reviewer — their own
tokens, no receiver, no tenant history, unmetered. The
source-mode equivalent is `bun run review`. The two share the
runner pipeline but nothing else; see
[`docs/operations.md`](../../docs/operations.md#offline-vs-online-reviews).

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
(`boop-<version>-<os>-<arch>`, e.g. `boop-0.2.0-linux-arm64`)
plus `boop_sha256sums.txt`. Releases before the versioned naming
(v0.2.0 and earlier) used bare names (`boop-linux-arm64`) and carry
no checksums file. Verify only the downloaded asset's line — the
sums file also lists the other three binaries, which a full
`sha256sum -c` would report as missing (macOS: `shasum -a 256 -c -`):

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

Or via Docker:

```sh
make docker-build  # ghcr.io/qubitquilt/boop-cli:latest
```

## Configuration

Config resolves from three layers, lowest to highest precedence:

1. Built-in default: `api_url` = `http://boop-receiver.dev-tools.svc.cluster.local:8080`
   (the in-cluster service name). For a tailnet or public
   endpoint, set `BOOP_API_URL=https://boop.qubitquilt.dev`.
2. `$XDG_CONFIG_HOME/boop/config.json` (falls back to
   `~/.config/boop/config.json`). Optional; materialized by
   `boop config set`.
3. Environment variables: `BOOP_API_URL`, `BOOP_TENANT_ID`,
   `BOOP_SESSION_FILE`, `BOOP_RUNNER_TOKEN` (deprecated). These
   always win. Empty env vars are no-ops (they do not blank a
   populated file).

### Public surface (QUB-115)

The receiver exposes `/api/*` on `https://boop.qubitquilt.dev`
once the IngressRoute is wired (see
`apps/k8s/overlays/pugquilt/ingressroute.yaml`; the old
`/dashboard/*` route went away with the Go dashboard,
BOOP-45).

- **Read-only GETs** (`/api/runs`, `/api/runs/{id}`, `/api/stats`,
  `/api/installations`, `/api/reviews`): rate-limited 60 req/min
  per source IP. No token. The receiver returns 406 if the
  `Accept` header is missing or doesn't include `application/json`.
- **Session surface** (`/auth/*`, `/api/me/*`, `/api/tenants/*`):
  authenticated with the `boop_session` cookie from
  `boop auth login`; the tenant rides every path.
- **Legacy POST endpoints** (`/api/runs/{id}/rerun`):
  rate-limited + 64 KB body cap. Require
  `X-BOOP-Runner-Token` (deprecated; BOOP-46).
- **Webhook** (`/webhook`): HMAC-only, no Ingress auth. GitHub
  calls this; the receiver verifies `X-Hub-Signature-256`.

Inspect the resolved config:

```sh
boop config show
boop config path
```

Point the CLI at a local dev receiver behind a port-forward:

```sh
boop config set --api-url http://localhost:8080
boop auth login acme
```

Config set validates `--api-url` and rejects strings without a
scheme + host. The legacy token flags are retired from the
write surface.

## Usage

### `boop health`

Check the receiver is up.

```sh
boop health              # -> boop receiver: ok
boop health --json       # -> {"status":"ok"}
```

### `boop reviews`

Snapshot of review Jobs in the receiver namespace, bucketed into
active / recent / failed (K8s view, same shape as `/api/reviews`).

```sh
boop reviews
boop reviews --json
```

### `boop installations`

List the GitHub App installations the receiver knows about.

```sh
boop installations
boop installations --json
```

### `boop runs list`

Paginated, filterable run history. Query params match `/api/runs`:

| Flag              | Purpose                                        |
| ----------------- | ---------------------------------------------- |
| `--owner`         | Filter by owner (exact match)                  |
| `--repo`          | Filter by repo (exact match)                   |
| `--status`        | `pending                                       | running | succeeded | failed` |
| `--installation`  | Filter by installation id                      |
| `--from` / `--to` | Inclusive RFC3339 bounds on `started_at`       |
| `--cursor`        | Paginated cursor from a previous `next_cursor` |
| `--limit`         | Page size (1..200, default 50)                 |

```sh
boop runs list --status failed --from 2026-08-01T00:00:00Z --limit 20
boop runs list --owner qubitquilt --repo boop --json | jq '.runs[-1]'
```

### `boop runs get <run-id>`

Show a single run by id (the K8s Job name, e.g.
`boop-review-qubitquilt-boop-a1b2c3d5e`) plus its telemetry. Uses the
dedicated `GET /api/runs/{id}` endpoint (not a client-side filter).

```sh
boop runs get boop-review-qubitquilt-boop-a1b2c3d5e
boop runs get boop-review-qubitquilt-boop-a1b2c3d5e --json
```

### `boop runs rerun <run-id>`

Re-run a terminal run. Without `--yes`, prints a
`RerunPreviewResponse` diff and the exact command to confirm.
Requires `--reason` (free text, logged to the audit trail) and
the runner token. POST requests for rerun are retried on
transient 5xx errors.

```sh
boop runs rerun boop-review-qubitquilt-boop-a1b2c3d5e --reason "fixed the lint failure"
boop runs rerun boop-review-qubitquilt-boop-a1b2c3d5e --reason "retry after infra flap" --yes
```

### `boop stats`

Dashboard aggregations over a time window (default: last 30 days).
Query params match `/api/stats`:

| Flag       | Purpose                       |
| ---------- | ----------------------------- |
| `--from`   | Inclusive RFC3339 lower bound |
| `--to`     | Inclusive RFC3339 upper bound |
| `--bucket` | `hour                         | day | week` (default day) |

```sh
boop stats --from 2026-07-01T00:00:00Z
boop stats --bucket week --json
```

### `boop rules check <file>`

A local command: it reads the per-language rule catalog off the disk
and prints the rule that wins a file, and the rule file it came from.
It does not call the receiver API, so it needs no session.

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

The rules directory is searched upward from the working directory;
`--rules-dir` and `BOOP_RULES_DIR` override the search.

## Global flags

| Flag        | Purpose                            |
| ----------- | ---------------------------------- |
| `--json`    | Output raw JSON (machine-readable) |
| `--timeout` | Request timeout (default 30s)      |
| `--version` | Print version and exit             |
| `--short`   | With `--version`: print SHA only   |

Flags work in any position. `boop runs --json list` and
`boop --json runs list` both produce JSON output. Same for
`--version`.

## Exit codes

- `0` — success
- `1` — API error (non-2xx from the receiver), auth failure, network
  error, or usage error (unknown command, missing required flag,
  malformed input). All error paths in the CLI exit with 1.

## Retries

GET requests are retried (up to 3 times) on transient 5xx / connection
errors with a short backoff. The rerun POST endpoint is also retried
because the receiver de-dupes on run ID, making the request idempotent.

## Related

- [docs/receiver.md](../../docs/receiver.md) — the receiver HTTP API + types
- [docs/architecture.md](../../docs/architecture.md) — system flow
