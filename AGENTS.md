# BoopPr — AI Agent Guide

## Purpose

BoopPr is a multi-tenant GitHub App that reviews pull requests. A Go
receiver takes webhooks and creates a Kubernetes Job per PR; a
TypeScript runner executes the review pipeline inside that Job and
posts the result back.

This file holds always-on repository rules and routing. It contains no
workflows and no duplication: the surfaces table, cross-surface
contracts, and validation matrix live in
[docs/agents/change-discipline.md](./docs/agents/change-discipline.md),
and system detail lives in `docs/`.

## Instruction Order

These steps are mandatory. Before editing, you **MUST**:

1. Follow this root guide.
2. Read
   [docs/agents/change-discipline.md](./docs/agents/change-discipline.md).
   Every source change starts there.
3. Read the component README for each surface you touch —
   [apps/receiver/README.md](./apps/receiver/README.md),
   [apps/runner/README.md](./apps/runner/README.md) — plus
   `packages/*/README.md` when the work is in a package.
4. Check the change-impact table in
   [docs/development.md](./docs/development.md#common-dev-tasks) for
   the boundaries your change crosses.
5. Follow local code and test precedent.

If these sources materially conflict, stop and resolve the conflict
rather than silently choosing one. Do not start editing before each
required read is done.

## Runtime Boundaries

| Boundary              | Owns                                                              | Language        |
| --------------------- | ----------------------------------------------------------------- | --------------- |
| `apps/receiver`       | Webhooks, tenant onboarding, session auth, `/api/*`, Job creation | Go              |
| `apps/runner`         | The per-PR review pipeline, inside the Job                        | TypeScript      |
| `apps/cli`            | The `boop` CLI binary                                             | Go, stdlib only |
| `apps/web-admin`      | Platform admin console (`admin.booppr.com`)                       | Next.js         |
| `apps/web-tenant`     | Tenant console (`app.booppr.com`)                                 | Next.js         |
| `apps/web-site`       | Marketing site (`booppr.com`)                                     | Next.js         |
| `packages/api-client` | Generated API types and typed fetchers                            | TypeScript      |
| `packages/ui`         | Shared React primitives and `tokens.css`                          | TypeScript      |
| `apps/k8s`            | Kustomize base + the `pugquilt` overlay ArgoCD pulls              | YAML            |
| `chart`               | Helm charts                                                       | YAML            |

Two surfaces live outside this repository but change from here often:

- **`homelab-infra`** — a separate repository owning ArgoCD
  Applications, the ExternalSecrets, the Cloudflare tunnel host map,
  and unrelated workloads. Cluster wiring usually means a commit in
  both repositories, never one commit touching both.
- **OpenBao** (`secret/dev-tools/boop`) — synced into `boop-secrets`
  by External Secrets Operator on a 1-minute refresh.

Package names do not match directory names: `apps/runner` is
`boop-runner`; everything else under `apps/web-*` and `packages/*`
is `@boop/*`.

## Always-On Constraints

- **Speed is foundational.** Tests, CI, builds, and deployments
  are fast, and every piece that is not is flagged for review with
  a ticket and a mitigation. Budgets and the flagging rule:
  [docs/agents/speed-discipline.md](./docs/agents/speed-discipline.md).

- **Never hand-edit a generated file** — `types.gen.ts`,
  `types.gen.go`, `skill_index.gen.ts`, `skillvolumes_gen.go`,
  `flagkeys_gen.go`. Regenerate in the same commit as the source
  change.
- **Never edit a landed migration** in
  `apps/receiver/internal/store/migrations.go`. Migrations are ordered
  and additive.
- **Keep the two session secrets separate.** `BOOP_SESSION_JWT_SECRET`
  and `BOOP_ADMIN_SESSION_JWT_SECRET` are distinct so rotating one
  does not log out the other surface, and a token minted under one
  verifies nowhere near the other. Never unify them.
- **Session cookies stay host-only.** Do not add a `Domain=` attribute
  without an explicit decision; a domain-wide cookie reaches `api.`,
  `hooks.`, and the marketing site.
- **A new secret lands in four places** — the Deployment `env` block,
  the ExternalSecret in `homelab-infra`, the OpenBao key, and
  `docs/secrets.md`. The receiver reads env once at boot, so a
  rendered manifest does not prove the value arrived.
- **Never log or commit secrets, tokens, private keys, or DSNs.**
- **The `pugquilt` cluster is live.** Inspect read-only. Do not
  `kubectl apply`, edit, or restart anything in it without an explicit
  request.
- **Preserve unrelated worktree changes.** Do not revert or
  reformat files outside your diff.
- **Run only the checks your change needs.** Which ones, and what each
  one would catch, is in the change-discipline validation matrix.
  Report exactly what ran and what did not.

## Correctness Invariants

- The tenant membership row is the RBAC source of truth. Claims
  stamped into a session are a cache of it, never the authority.
- An unknown tenant is rejected. The legacy webhook-secret fallback
  exists only behind an explicit env flag and is off by default.
- A redelivery must not produce a second Job; dedupe is keyed on SHA
  plus the delivery ring.
- Job submission is Lease-guarded. Losing the lease must abort the
  submission, not race it.
- A failed lookup fails closed. An empty result is never a success.
- One failed expert, persona, or tenant must not erase or block the
  complete results around it. Partial results are explicit.
- Surface-specific differences — the receiver rendering a 403 page
  versus the Next.js apps redirecting to `/login` — are intentional
  and visible, not incidental.
- `docs/receiver.md`, `docs/runner.md`, and `docs/secrets.md` describe
  what the code does. When an implementation changes their truth, they
  change in the same commit.

## Validation

Use `package.json` scripts and the Makefiles as the source of truth.
Which checks a change needs is in
[docs/agents/change-discipline.md](./docs/agents/change-discipline.md).

```sh
pnpm typecheck && pnpm lint          # workspace TypeScript
pnpm test                             # workspace tests
pnpm test:e2e                         # playwright; needs a running receiver
pnpm format:docs:check               # markdown formatting (CI: docs-format.yaml)
make -C apps/receiver test            # Go receiver
make -C apps/receiver vet
make -C apps/receiver api-drift       # CI's generated-type drift check
make -C apps/cli test                 # Go CLI
```

There is no pre-commit gate and no repo-level commitlint config. CI
enforces the api-drift check and the per-surface builds; run the
focused check for what you touched before you push.

Static checks alone do not prove webhook, auth, or Job behavior. When
the risk is the assembled system, say so rather than implying the
suite covered it.

## Pull Request Handoff

- Commit messages follow Conventional Commits, matching recent
  history: `fix(web-tenant):`, `ci(e2e):`, `docs:`, `chore(deps):`.
  Scope names every surface touched; the ticket id rides the subject
  in parens — `feat(receiver,web-admin): … (BOOP-354)`. The full
  conventions, with examples from landed history:
  [docs/agents/pr-discipline.md](./docs/agents/pr-discipline.md).
  The PR body template:
  [.github/PULL_REQUEST_TEMPLATE.md](./.github/PULL_REQUEST_TEMPLATE.md).
- A product decision is settled with the maintainer before the code,
  never inside the diff. A product decision is anything two reasonable
  people could disagree about: a new route, setting, or command; a
  changed default; a new required env var; a security posture change.
  Removing or bypassing behavior the code marks as deliberate counts,
  and there the first question is whether it is a defect at all. A
  crash, wrong data, or a fix that preserves behavior is a bug, not a
  product decision.
- When the call is unclear, ask before building. Deciding it silently
  is the one thing that is always wrong.
- State the validation you ran, the surfaces you touched, and anything
  you deliberately did not cover. Do not make a reviewer reconstruct
  that from the diff.
- Changes under `apps/k8s/overlays/pugquilt/` route to
  `@qubit-quilt-agent` through CODEOWNERS.

## Communication

Lead with the answer or the action. Plain words, short sentences,
mechanism explained through what the user experiences. Warm and
direct, never familiar. The conclusion comes first and you stand
behind it.

Write code, comments, and docs in English regardless of the language of
the conversation.

## See also

- [docs/README.md](./docs/README.md) — system diagram and read order
- [docs/agents/change-discipline.md](./docs/agents/change-discipline.md) — read before editing
- [docs/agents/](./docs/agents/README.md) — the agent docs index: ticket, PR, handoff, and release discipline
- [docs/development.md](./docs/development.md) — local setup, test commands, change-impact map
- [Kaneo BOO board](https://kaneo.qubitquilt.dev) — planned and landed work
- [docs/secrets.md](./docs/secrets.md) — credential inventory
- [docs/operations.md](./docs/operations.md) — operator runbooks
- [apps/cli/AGENTS.md](./apps/cli/AGENTS.md) — CLI-specific guide
