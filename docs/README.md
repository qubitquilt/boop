# BoopPr — Documentation

> Internal project: `boop`. GitHub App on the wire: **BoopPr**. Same pug, different name tag.

A multi-tenant GitHub App that reviews pull requests: multi-expert
review from a 28-skill catalog, line-specific inline comments, one
summary per PR, friendly status updates while the review is in flight.
Each tenant onboards its own GitHub App and gets session + RBAC gated
APIs and a pricing tier.

## The one-screen overview

```
GitHub App "BoopPr" (one per tenant)
        │ webhook → Traefik IngressRoute CR → /webhook/{slug}
        ▼
┌────────────────────┐  submit Job    ┌──────────────────────────────────┐
│  boop-receiver     │  (Lease-guard) │  boop-runner                     │
│  (Go, 1 replica)   │ ─────────────▶ │  (Node, one-shot Job per PR)     │
│  - slug-first HMAC │                │  - clone (tenant PVC / scratch)  │
│  - dedupe: SHA +   │                │  - walkthrough (1 LLM)           │
│    delivery ring   │                │  - classify (1 LLM)              │
│  - post 🐾 / 👀    │                │  - top-3 experts (sequential)    │
│  - session + RBAC  │ ◀─ telemetry ──│  - kill-filter + prior-findings  │
│  - pricing tier:   │   + status +   │  - validator loop (≤2 passes)    │
│    cap + Priority- │   artifacts    │  - narrate (1 LLM)               │
│    Class           │                │  - ste-lint (mech + polisher)    │
│  - Postgres (v42)  │                │  - post summary + inlines        │
└────────────────────┘                │  - 🎉 done / 👎 failed           │
        │                             └──────────────────────────────────┘
        │  K8s API: Jobs, Leases,                 │
        │  PriorityClasses, PVCs                  ▼
        │  RustFS: artifact store        OpenRouter (LLM)
        └── GitHub App creds (per-tenant, KMS-encrypted)
```

A reviewer (or the system) opens a PR. Within seconds BoopPr posts a 🐾
"Boop's on the case!" status comment (or, for comment-triggered
re-reviews, react 👀 on the trigger). 1-3 minutes later, a summary
comment with the findings table arrives, followed by 0-8 line-specific
inline comments pinned to the diff. Final state: 🦴 (bone) on the
status comment + a `Reviewed by BoopPr` line, or ❌ on failure. In
reaction mode the 🐾 comment never appears and the 👀 becomes 🎉 or 👎.

## Read order

1. **[product.md](./product.md)** — public perspective. What a PR author sees.
2. **[architecture.md](./architecture.md)** — components, data flow, request lifecycle.
3. **[infrastructure.md](./infrastructure.md)** — infra map: in-cluster inventory, external dependencies, outage effects.
4. **[webhook-contract.md](./webhook-contract.md)** — accepted events, dedup, status thread semantics.
5. **[receiver.md](./receiver.md)** — Go webhook receiver.
6. **[runner.md](./runner.md)** — Node PR-review worker.
7. **[skills.md](./skills.md)** — Boop review skill (orchestrator + the 28-skill catalog).
8. **[deployment.md](./deployment.md)** — K8s overlays, CI, image tags, ArgoCD, release lifecycle.
9. **[secrets.md](./secrets.md)** — GitHub App credentials, OpenBao secret store.
10. **[operations.md](./operations.md)** — Lease runbook, retention/backup, operator procedures.
11. **[development.md](./development.md)** — local dev, build, test, and the Playwright e2e suite (`e2e/`).
12. **[cli.md](./cli.md)** — `boop` CLI reference (receiver API client).
13. **[pricing.md](./pricing.md)** — the four-tier ladder (Solo → Enterprise).
14. **[workflow-engine.md](./workflow-engine.md)** — engine choice for the staged PR review (QUB-87).
15. **[workflow-contract.md](./workflow-contract.md)** — the durable workflow engine contract: ordered stages, criteria gates, the retrigger cascade, durable state, and the failure budget (BOOP-367).
16. **[design/](./design/README.md)** — web design: styleguide, landing page, signup funnel, tenant app, super-admin app. The dark + lavender system in [design/styleguide.md](./design/styleguide.md) is the contract; `packages/ui/src/tokens.css` is the implementation.
17. **[agents/change-discipline.md](./agents/change-discipline.md)** — how to change this repo: surfaces, cross-surface contracts, generated files, validation matrix. Read before an edit; the root [AGENTS.md](../AGENTS.md) points here.
18. **[agents/ticket-discipline.md](./agents/ticket-discipline.md)** — when work becomes a Kaneo ticket, ticket anatomy, and how tickets link to commits, plans, and retros. The fill-in form is [agents/ticket-template.md](./agents/ticket-template.md).
19. **[agents/pr-discipline.md](./agents/pr-discipline.md)** — commit and PR title conventions, the ticket join key, and the review loop. The PR body template is [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md).
20. **[agents/](./agents/README.md)** — the agent docs index: change, ticket, PR, handoff, and release discipline, with read order.
21. **[agents/speed-discipline.md](./agents/speed-discipline.md)** — speed is foundational: budgets for tests, CI, builds, and deploys; the flagging rule for what crosses them.

The component READMEs (`apps/receiver/README.md`, `apps/runner/README.md`,
`apps/k8s/base/runner-config/README.md`) are scoped to that component and stay
authoritative for component-level details; the docs in this directory are the
cross-component, end-to-end view.

Retrospectives for past BoopPr runs live in [`retros/`](./retros/README.md).
A retro captures what BoopPr saw, what got fixed, what slipped through,
and any contract or process change implied.

## Key concepts

- **Two services and a CLI, one pipeline.** `boop-receiver` validates
  GitHub webhooks and submits K8s Jobs. `boop-runner` is a one-shot Job
  that does the review. `apps/cli/` is a single-binary client for the
  receiver's read API (agents + humans). No long-lived LLM process;
  every PR is a fresh pod.
- **Multi-tenant wiring.** Each tenant onboards its own GitHub App
  (BOOP-23); events land on `/webhook/{slug}` behind Traefik
  IngressRoute CRs the receiver manages. The dashboard API is gated by
  the `boop_session` cookie (GitHub OAuth login) + RBAC middlewares;
  per-Job HMAC tokens minted from `BOOP_JOB_TOKEN_SECRET` gate the
  runner's instrumentation POSTs.
- **Multi-expert review.** One walkthrough call generates a
  human-readable PR summary; a classifier tags the PR type and
  picks the day's top-3 experts from the 28-skill catalog
  (sequential calls, partial-failure tolerant). A mechanical
  kill-filter drops rule-violating findings; the prior-findings
  stage seeds the ledger's earlier adjudications. A validator
  loop challenges findings (challenge → refine, bounded by
  `BOOP_META_REVIEW_PASSES`, default 2). A narrator synthesizes
  the walkthrough + surviving findings into the final review —
  the `=== SUMMARY === … === INLINE COMMENTS === … === END ===`
  block, now carrying a `=== CONFIDENCE ===` section.
- **Idempotency by head SHA.** Job name encodes the short SHA. Re-deliveries
  for the same head are no-ops (or, for `succeeded` Jobs, friendly
  "Already sniffed" replies); re-reviews on a new SHA get their own run.
  A fixed-size delivery-ID ring dedupes GitHub re-deliveries before any
  side effects.
- **Serialization + tiering.** One Lease per (tenant, repo) serializes
  reviews; the pricing ladder (Solo → Enterprise) stamps a per-tenant
  PriorityClass and daily cap (see [pricing.md](./pricing.md)).
- **Persona.** A curated pool of light pug flourishes
  (`resources/persona.md`) that the narrator samples from
  once per review. Used in the summary TL;DR opener and the
  "What this PR does well" opener. Never in inline comment
  bodies.
- **Voice contract.** The summary and inline comments are what the author
  sees. The skill enforces a hard voice contract (ASD-STE-flavored, no
  slop, no marketing adjectives, no contractions, no emoji in finding
  bodies). The narrator writes good prose; the runner's dedicated STE
  polisher agent
  (`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`)
  drives the mechanical rules to zero in an adaptive loop. See
  `apps/k8s/base/runner-config/skills/boop/SKILL.md`.
- **GitHub App auth.** The App's PEM private key + installation ID mint
  short-lived installation tokens. Token cache in both Go and Node
  services (`exp > now + 5min`).
- **Status thread (PR-opened).** The receiver pre-creates a
  "reviewing…" comment with the review label and trigger
  attribution. The runner PATCHes it at each stage
  (`auth` → `clone` → `review` → `done`/`failed`).
- **Reaction mode (PR-comment).** When triggered by
  `@BoopPr review` on a comment, the receiver reacts 👀
  on the trigger and sets `BOOP_NO_STATUS_COMMENT=1` on
  the Job. The runner does not post or PATCH a status
  comment; it adds a single terminal reaction (🎉 on
  done, 👎 on failed) on the trigger comment. One
  reaction change, one notification.
- **rtk adapter (QUB-85).** All file reads the runner
  does (the SKILL.md, the lens files, the persona
  resource) route through `lib/rtk.ts`, which shells
  out to the `rtk` CLI for compression and falls back
  to raw `fs.readFile` when rtk is missing or
  `BOOP_RTK_DISABLED=1`.
- **Data layer (QUB-101, BOOP-47).** Postgres (schema v42 —
  runs, telemetry, tenants, tenant_repos, tenant_config,
  review_feedback, prs, artifacts, and friends) backs the
  dashboard's `/api/reviews`, `/api/runs`,
  `/api/installations`, `/api/stats` endpoints, the RBAC-gated
  tenant API, and the runner's telemetry / status POSTs. The webhook
  path is unaffected by the data layer being disabled
  (`DB_PATH` empty / unopenable).

## Repository layout

```
.
├── README.md                  # this repo's front door
├── apps/
│   ├── receiver/              # Go: webhook receiver + Job submitter
│   │   ├── cmd/receiver/      # main entrypoint
│   │   └── internal/
│   │       ├── webhook/       # HTTP handler, jobbuilder, dedup, Lease,
│   │       │   #   installation onboarding, IngressRoute controller,
│   │       │   #   tenant + dashboard endpoints
│   │       ├── auth/          # OAuth + session JWT (BOOP-24)
│   │       ├── tenantconfig/  # per-field config validators (BOOP-30)
│   │       ├── kms/           # per-tenant credential envelope (BOOP-12)
│   │       ├── artifacts/     # RustFS presign (BOOP-18)
│   │       ├── dashboard/     # per-Job token gate (BOOP-13)
│   │       ├── store/         # Postgres data layer: migrations (v42),
│   │       │   #   pricing.go (PlanSpec), tenants, tokens, feedback,
│   │       │   #   reports, telemetry/stats aggregations
│   │       └── github/        # GitHub App client (token mint, PR fetch)
│   ├── runner/                # Node: PR reviewer (boop skill runner);
│   │   │                      #   src/lib/ split into openrouter/,
│   │   │                      #   github/, experts/, per-stage modules
│   ├── cli/                   # Go: `boop` CLI for API investigation (agent + human)
│   │   ├── cmd/boop/          # entrypoint
│   │   ├── internal/          # api/, client/, config/, render/
│   │   ├── Dockerfile         # golang → distroless/static
│   │   ├── Makefile           # build/test/vet
│   │   └── README.md
│   ├── web-site/              # Next.js 15 App Router: public site (:3003)
│   │   └── src/               # one route (/), components/ per landing section
│   ├── web-admin/             # Next.js 15 App Router: admin console (:3001)
│   │   └── src/app/           # tenants, metrics, audit, billing, settings
│   ├── web-tenant/            # Next.js 15 App Router: tenant console (:3002)
│   │   └── src/app/           # login, /t/[slug]/{home,runs,prs,reports,
│   │                          #   billing,audit,settings/*}
│   ├── api/                   # OpenAPI 3.1 spec + codegen config (BOOP-33)
│   └── k8s/
│       ├── base/              # cluster-agnostic manifests (incl. rustfs/,
│       │   │                  #   priority-class.yaml, network-policy.yaml)
│       │   └── runner-config/ # skill files mounted into the runner pod (ConfigMap)
│       │       #   skills/boop/{SKILL.md, agents/*.md (28-skill catalog), resources/*.md}
│       └── overlays/
│           └── pugquilt/      # home cluster overlay
├── packages/
│   ├── ui/                    # @boop/ui design tokens + primitives (BOOP-35)
│   └── api-client/            # @boop/api-client typed fetcher (BOOP-33)
├── chart/boop/                # alpha Helm chart for other clusters (PR #211)
├── audits/                    # run-audit notes that drove tickets 306+
├── .github/workflows/         # build-receiver.yaml, build-runner.yaml,
│                              #   build-cli.yaml, sync-image-digests.yaml,
│                              #   rebuild-runner-nightly.yaml, pinact.yaml
└── docs/                      # this directory
```

## Naming

| Wire / product   | Repo                                     | Source of truth                                          |
| ---------------- | ---------------------------------------- | -------------------------------------------------------- |
| GitHub App name  | `BoopPr`                                 | GitHub App settings                                      |
| Bot login        | `BoopPr[bot]`                            | `BOT_LOGIN` env / `deployment.yaml`                      |
| Internal project | `boop`                                   | `apps/receiver`, `apps/runner`                           |
| Go module        | `github.com/michaelruelas/boop-receiver` | `apps/receiver/go.mod`                                   |
| Receiver image   | `ghcr.io/qubitquilt/boop-receiver`       | `apps/k8s/base/deployment.yaml`                          |
| Runner image     | `ghcr.io/qubitquilt/boop-runner`         | `apps/k8s/base/config.yaml` (`JOB_IMAGE`, digest-pinned) |
| CLI image        | `ghcr.io/qubitquilt/boop-cli`            | `.github/workflows/build-cli.yaml`                       |

## See also

- [competitive-landscape.md](./competitive-landscape.md) — deep-dive
  comparison against PullFrog, Open Code Review, and PR-Agent, and the
  adoption backlog tracked on the BOOP Kaneo board (epic BOOP-296).
