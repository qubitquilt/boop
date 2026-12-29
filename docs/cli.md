# boop CLI

The unified `boop` CLI runs local PR and git-diff reviews and manages
both the tenant console (`app.booppr.com`) and the platform admin
console (`admin.booppr.com`) from one standalone Bun-compiled binary.

- **Source:** `apps/runner/src/cli/` (supersedes the retired Go
  `apps/cli/` module and the standalone `boop-local` / `boop-review`
  binaries).
- **AI agents:** `--json` flag works in any position, env-driven config,
  no interactive prompts, predictable exit codes. Errors print as
  `{"error":{"status":N,"body":"..."}}` in JSON mode.
- **Humans:** human-readable tables and key/value views by default, with
  `--json` for piping to `jq`.

## Build and install

```sh
make -C apps/runner build-cli     # -> apps/runner/bin/boop
make -C apps/runner install-cli   # -> ~/.local/bin/boop
```

Building requires Bun 1.4 or newer. The compiled binary embeds the Bun
runtime, OpenTUI's native renderer, the OpenCode PTY binary, and the
skill catalog, so it runs outside this checkout.

## Authentication and configuration

Config resolves from three layers (lowest to highest precedence):

1. Built-in defaults: `api_url` = `https://app.booppr.com`,
   `oauth_client_id` = `boop-cli`.
2. `$XDG_CONFIG_HOME/boop/config.json` (fallback
   `~/.config/boop/config.json`, mode `0600`).
3. Non-empty environment variables: `BOOP_API_URL`, `BOOP_TENANT_ID`,
   `BOOP_SESSION_FILE`, `BOOP_OFFLINE`.

```sh
boop config show
boop config path
boop config set --api-url https://app.booppr.com
boop auth login acme            # loopback OAuth flow; makes acme active
boop auth login acme --no-switch
boop auth whoami
boop auth logout
```

Sessions are stored in `~/.config/boop/session.json` (mode `0600`) and
auto-refresh once on `401` through `POST /auth/tenant/{slug}/refresh`.
Set `BOOP_USE_KEYCHAIN=1` to opt into the OS keychain (macOS `security`,
Linux `secret-tool`, falling back to the file).

## Local and hybrid reviews

```sh
boop doctor                                  # check gh, git, key, skill, OpenTUI, and session
boop self-check                              # verify bundled skill catalog and OpenTUI
boop review 'owner/repo#123'                 # local PR review using remote tenant context
boop review                                  # local working-tree / branch review (no gh needed)
boop review --base main                      # explicit base ref for local git diff review
boop review 'owner/repo#123' --offline       # do not contact booppr.com (local defaults only)
boop review 'owner/repo#123' --remote        # trigger a hosted review on booppr.com
boop prompt 'owner/repo#123' > fix-prompt.md # re-render agent fix prompt from local artifact
boop rules check src/index.ts                # resolve winning per-language rule file
```

When authenticated and not running with `--offline` (or
`BOOP_OFFLINE=1`), `boop review` fetches non-secret tenant context from
`GET /api/tenants/{id}/review-context?owner=<owner>&repo=<repo>` —
persona, skills, custom skills, models, routing, PR-type experts,
feature flags, approved mined rules, and repo learnings — and applies
them locally. Explicit flags (such as `--model`) always override remote
defaults. When unauthenticated or offline, `boop review` automatically
falls back to local defaults.

Local working-tree reviews snapshot tracked and uncommitted changes into
an isolated detached worktree under `$BOOP_HOME`, so your working
directory is never modified.

## Command groups

### Tenant operations (`app.booppr.com`)

- `boop tenant list | use <slug> | show | info | billing | logout`
- `boop tenant config get | set <field> <json-value>`
- `boop tenant models test [--json-body <json>]`
- `boop runs list | get | findings | telemetry | events | event-detail | lifecycle | summary | prompt | rerun`
- `boop prs list | get | review | prompt`
- `boop feedback post <run-id> --rating <1-5> --category <cat> [--comment ...] [--finding <pk>]`
- `boop repos list | resync <owner/repo> | delete <owner/repo>`
- `boop members list | set-role <user-id> <admin|member> | remove <user-id>`
- `boop secrets list | set <kind> --value <v> | delete <kind>`
- `boop providers list | get <slot> | set <slot> --json-body <json> | delete <slot>`
- `boop routing list | set <event-type> --json-body <json> | delete <event-type>`
- `boop skills list [--global]`, `boop personas list`, `boop profiles list`
- `boop knowledge learnings list | set <owner/repo> --file <path> --revision <n>`
- `boop knowledge rules list | approve <rule-id> | delete <rule-id>`
- `boop knowledge risk-areas`
- `boop goals list | get <id> | create | update | delete | plan`
- `boop plans approve <plan-id>`
- `boop initiatives list | get <id> | create | update | delete`
- `boop themes list | get <id> | confirm | archive | knowledge`
- `boop tickets list | get <id> | adopt`
- `boop reports <dimension> [--from T] [--to T]`
- `boop audit list [--action A] [--from T] [--to T] [--limit N] [--cursor C]`
- `boop kpis [--from T] [--to T]`

### Platform admin (`admin.booppr.com`)

- `boop admin system health`
- `boop admin metrics [summary|series|by-tenant|models] [--from T] [--to T] [--bucket B]`
- `boop admin billing`, `boop admin audit`, `boop admin secret-rotation`
- `boop admin tenants list | get | config get|set | pause | resume | repos | members | runs | prs | reports | audit | kpis`
- `boop admin runs list | get | events | lifecycle | logs [--raw|--stream] | artifact | rerun | cancel`
- `boop admin retros list | get | themes` (also `boop retros`)
- `boop admin flags list | set | delete`
- `boop admin admins list | add | remove`
- `boop admin personas list | get | update | preview`
- `boop admin profiles list`
- `boop admin skills list | get | update`
- `boop admin tiers update <tier> --json-body <json>`
- `boop admin pr-type-experts list | update <pr-type> --json-body <json>`
- Top-level aliases: `boop reviews`, `boop installations`, `boop stats`, `boop retros`

### Global flags (accepted in any position)

| Flag              | Purpose                                                     |
| ----------------- | ----------------------------------------------------------- |
| `--json`          | Output structured JSON (and JSON error envelopes on stderr) |
| `--offline`       | Do not contact `booppr.com` during local review             |
| `--timeout <dur>` | Request timeout (default `30s`)                             |
| `--version`       | Print CLI version (`--short` prints SHA only)               |
| `--help`, `-h`    | Show help                                                   |

## Related

- [receiver.md](./receiver.md) — receiver HTTP API including `GET /api/tenants/{id}/review-context`
- [runner.md](./runner.md) — review pipeline stages and env contract
