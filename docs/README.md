# BoopPr — Documentation

> Internal project: `boop`. GitHub App on the wire: **BoopPr**. Same pug, different name tag.

BoopPr is a code-intelligence platform for GitHub pull requests. A
multi-tenant GitHub App runs a persistent code-intelligence layer
under PR review: a findings ledger keyed by fingerprint and a stored
summary per run carry results from PR to PR, so a re-review reads what
the last run concluded instead of starting cold. PR review is the
surface built on that layer today: multi-expert review from a 30-skill
catalog, line-specific inline comments, one summary per PR, and a
status comment that tracks the run. Each tenant onboards its own
GitHub App and gets session + RBAC gated APIs and a pricing tier.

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
│  - status + 👀     │                │  - top-N experts (bounded pool)  │
│  - session + RBAC  │ ◀─ telemetry ──│  - kill-filter + prior-findings  │
│  - pricing tier:   │   + status +   │  - validator loop (≤2 passes)    │
│    cap + Priority- │   artifacts    │  - narrate (1 LLM)               │
│    Class           │                │  - ste-lint (mech + polisher)    │
│  - Postgres (v43)  │                │  - post summary + inlines        │
└────────────────────┘                │  - 🎉 done / 👎 failed           │
        │                             └──────────────────────────────────┘
        │  K8s API: Jobs, Leases,                 │
        │  PriorityClasses, PVCs                  ▼
        │  RustFS: artifact store        OpenRouter (LLM)
        └── GitHub App creds (per-tenant, KMS-encrypted)
```

A reviewer (or the system) opens a PR. Within seconds BoopPr posts a
status comment with a progress checklist (or, for comment-triggered
re-reviews, reacts 👀 on the trigger before the checklist follows).
1-3 minutes later, a summary comment with the findings arrives,
followed by 0-8 line-specific inline comments pinned to the diff.
The summary carries confidence + verdict badge images; the status
checklist shows completion or the failure block.

## Read order

1. **[product.md](./product.md)** — public perspective. The platform, its surfaces, and what a PR author sees.
2. **[architecture.md](./architecture.md)** — components, data flow, request lifecycle.
3. **[infrastructure.md](./infrastructure.md)** — infra map: in-cluster inventory, external dependencies, outage effects.
4. **[webhook-contract.md](./webhook-contract.md)** — accepted events, dedup, status thread semantics.
5. **[receiver.md](./receiver.md)** — Go webhook receiver.
6. **[runner.md](./runner.md)** — Node PR-review worker.
7. **[skills.md](./skills.md)** — Boop review skill (orchestrator + the 30-skill catalog).
8. **[deployment.md](./deployment.md)** — K8s overlays, CI, image tags, ArgoCD, release lifecycle.
   8a. **[release-runbook.md](./release-runbook.md)** — cutting a unified release: staged-batch procedure, gates, verification checklist, rollback and failure exits.
9. **[secrets.md](./secrets.md)** — GitHub App credentials, OpenBao secret store.
10. **[operations.md](./operations.md)** — Lease runbook, retention/backup, operator procedures.
11. **[development.md](./development.md)** — local dev, build, test, and the Playwright e2e suite (`e2e/`).
12. **[cli.md](./cli.md)** — `boop` CLI reference (receiver API client).
    12a. **[self-host-runner.md](./self-host-runner.md)** — pulling and running the public `boop-runner` image outside the hosted cluster: runtime prerequisites (token/key files, skill mount, egress) and the Job-shaped contract.
13. **[pricing.md](./pricing.md)** — the four-tier ladder (Solo → Enterprise).
14. **[workflow-engine.md](./workflow-engine.md)** — engine choice for the staged PR review (QUB-87).
15. **[workflow-contract.md](./workflow-contract.md)** — the durable workflow engine contract: ordered stages, criteria gates, the retrigger cascade, durable state, and the failure budget (BOOP-367).
16. **[design/](./design/README.md)** — web design: styleguide, landing page, signup funnel, tenant app, super-admin app. The dark + lavender system in [design/styleguide.md](./design/styleguide.md) is the contract; `packages/ui/src/tokens.css` is the implementation.
    16a. **[references/2026-11-16-console-architecture.md](./references/2026-11-16-console-architecture.md)** — the console's information architecture and flows after the factory lands: the goal, ticket, theme and knowledge entities, the two label layers, the `/queue` route, and the lifecycle strip. A planning record, not a contract.
    16b. **[references/2026-11-16-factory-decisions.md](./references/2026-11-16-factory-decisions.md)** — the five decisions the factory brief settled: merge authority, themes, the ticket anchor, one runner image, and the learning runner's output. A planning record, not a contract.
    16c. **[plans/2026-11-16-factory-orchestration-execution-plan.md](./plans/2026-11-16-factory-orchestration-execution-plan.md)** — the build order for BOOP-520 to BOOP-575: the waves that run in parallel, the chains that are sequenced, the migration ledger, and the verification for each wave.
17. **[agents/change-discipline.md](./agents/change-discipline.md)** — how to change this repo: surfaces, cross-surface contracts, generated files, validation matrix. Read before an edit; the root [AGENTS.md](../AGENTS.md) points here.
18. **[agents/ticket-discipline.md](./agents/ticket-discipline.md)** — when work becomes a Kaneo ticket, ticket anatomy, and how tickets link to commits, plans, and retros. The fill-in form is [agents/ticket-template.md](./agents/ticket-template.md).
19. **[agents/pr-discipline.md](./agents/pr-discipline.md)** — commit and PR title conventions, the ticket join key, and the review loop. The PR body template is [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md).
20. **[agents/](./agents/README.md)** — the agent docs index: change, ticket, PR, handoff, and release discipline, with read order.
21. **[agents/speed-discipline.md](./agents/speed-discipline.md)** — speed is foundational: budgets for tests, CI, builds, and deploys; the flagging rule for what crosses them.
22. **[plans/2026-11-16-factory-orchestration-execution-plan.md](./plans/2026-11-16-factory-orchestration-execution-plan.md)** — the build order for BOOP-520 to BOOP-575: the waves, the chains, the migration ledger, and the per-wave verification.
23. **[references/dbos-spike-results.md](./references/dbos-spike-results.md)** — the measured results of the DBOS spike (BOOP-521): one row per check, with the observed value and a PASS or a FAIL.
24. **[references/2026-11-16-orchestration-plan.md](./references/2026-11-16-orchestration-plan.md)**, **[references/2026-11-16-factory-architecture.md](./references/2026-11-16-factory-architecture.md)** — the working plan with the settled decisions and the spike checks, and the end-state system design they add up to. Planning records, not contracts.

The component READMEs are scoped to one component and stay authoritative for
that component's details; the docs in this directory are the cross-component,
end-to-end view. Every component that owns a README is linked here:

- [apps/receiver/README.md](../apps/receiver/README.md) — the Go receiver.
- [apps/runner/README.md](../apps/runner/README.md) — the per-PR review runner.
- [docs/cli.md](./cli.md) — the unified `boop` CLI.
- [apps/k8s/base/runner-config/README.md](../apps/k8s/base/runner-config/README.md) — the runner config and skill catalog.
- [chart/boop-db/README.md](../chart/boop-db/README.md) — the in-cluster Postgres chart.
- [packages/api-client/README.md](../packages/api-client/README.md) — generated API types and typed fetchers.
- [packages/ui/README.md](../packages/ui/README.md) — shared React primitives and tokens.

Retrospectives for past BoopPr runs live in [`retros/`](./retros/README.md).
A retro captures what BoopPr saw, what got fixed, what slipped through,
and any contract or process change implied. Offline benchmark evaluations are
separate evidence bundles: each lives in `bench-eval-<run-stamp>/` beside
`retros/`; see the [2026-11-02 ReviewBench evaluation](./bench-eval-20261102-150555/RETRO.md).

## Key concepts

- **Two services and a CLI, one pipeline.** `boop-receiver` validates
  GitHub webhooks and submits K8s Jobs. `boop-runner` is a one-shot Job
  that does the review. `apps/runner/src/cli/` is the unified `boop` CLI
  binary (local reviews + receiver APIs for agents and humans). No
  long-lived LLM process;
  every PR is a fresh pod.
- **Multi-tenant wiring.** Each tenant onboards its own GitHub App
  (BOOP-23); events land on `/webhook/{slug}` behind Traefik
  IngressRoute CRs the receiver manages. The dashboard API is gated by
  the `boop_session` cookie (GitHub OAuth login) + RBAC middlewares;
  per-Job HMAC tokens minted from `BOOP_JOB_TOKEN_SECRET` gate the
  runner's instrumentation POSTs.
- **Multi-expert review.** One walkthrough call generates a
  human-readable PR summary; a classifier tags the PR type and
  picks the day's top experts from the 30-skill catalog — up to 10,
  run through a bounded pool of 3 at a time
  (`BOOP_EXPERT_CONCURRENCY`), partial-failure tolerant. A mechanical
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
- **Status comment (all triggers).** The runner creates a
  "reviewing…" comment with the review label and trigger
  attribution, then advances its progress checklist as stages start
  and pass. There is no timeline and no reaction-mode split: a
  comment-triggered run gets the same checklist surface, and the
  receiver's 👀 on the trigger comment is the only reaction.
- **Code-intelligence layer.** Two persistent stores carry results from one
  run into the next: a findings ledger (`pr_findings`, one row per PR and
  fingerprint) that tracks each finding across runs as fixed, still open, or
  not verifiable, and stored per-run summaries (`pr_summaries`). The
  prior-findings stage reads the ledger before findings post. On top of that,
  when the `code_graph` flag is on, each review builds a Tokenade structural
  index of the checkout. It feeds the structural briefing, the affected-test
  list and the `code_search` tool. File reads are plain `fs.readFile`.
- **Data layer (QUB-101, BOOP-47).** Postgres (schema v43 —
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
│   │       ├── store/         # Postgres data layer: migrations (v43),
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
│       │       #   skills/boop/{SKILL.md, agents/*.md (30-skill catalog), resources/*.md}
│       └── overlays/
│           └── pugquilt/      # home cluster overlay
├── packages/
│   ├── ui/                    # @boop/ui design tokens + primitives (BOOP-35)
│   └── api-client/            # @boop/api-client typed fetcher (BOOP-33)
├── chart/boop/                # alpha Helm chart for other clusters (PR #211)
├── audits/                    # run-audit notes that drove tickets 306+
├── .github/workflows/         # build-receiver.yaml, build-runner.yaml,
│                              #   build-cli.yaml, sync-image-digests.yaml,
│                              #   pinact.yaml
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
