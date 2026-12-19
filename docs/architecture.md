# Architecture

End-to-end view of how a webhook becomes a PR review.

## Topology

```
                                   ┌─────────────────┐
                                   │  OpenRouter LLM │
                                   └────────▲────────┘
                                            │ HTTPS (sequential + serial calls)
                                            │
   GitHub (PR / comment / install)          │
        │ webhook                           │
        ▼                                   │
┌──────────────────┐  submit Job    ┌───────┴──────────────────────────────┐
│  boop-receiver   │ ──────────────▶│  boop-runner                         │
│  (Deployment,    │  (Lease-guard) │  (Job, 1 pod / PR)                   │
│   1 replica,     │                │                                       │
│   in-cluster)    │ ◀── telemetry  │  - clone PR         [fetch]          │
│                  │    status      │  - walkthrough      [1 SDK call]     │
│  - slug-first    │    artifacts   │  - classify         [1 SDK call]     │
│    HMAC verify   │                │  - experts         [bounded pool]    │
│  - filter events │                │  - gather           [in-process]     │
│  - dedupe: SHA + │                │  - kill-filter      [mechanical]     │
│    delivery ring │                │  - prior-findings   [ledger seed]    │
│  - session+RBAC  │                │  - validator loop   [≤2 passes]      │
│  - pricing tier  │                │  - narrate          [1 SDK call]     │
│    cap + Class   │                │  - ste-lint-mech.   [mechanical]     │
│  - status check  │                │  - ste-lint-polisher [adaptive LLM]   │
│  - react 👀 only │                │  - artifacts        [presign upload]  │
│  - SQLite (v15)  │                │  - post summary + inlines            │
│                  │                │  - checklist advances                │
└────────▲─────────┘                └───────▲──────────────────────────────┘
         │                                  │
         │     ┌────────────────────────┐   │
         └──── │  Kubernetes API server │ ──┘
               │  (in-cluster)          │
               │  + RustFS artifacts    │
               └────────────────────────┘
```

Two services, one pipeline. The receiver is a long-lived HTTP server.
The runner is a one-shot Kubernetes Job per PR. The runner's multi-expert
pipeline (one walkthrough + one classify + a bounded pool of parallel
experts + kill-filter + prior-findings + validator loop + narrate) spans the LLM
box; the receiver and the K8s API sit between GitHub and the runner.

## Components

### boop-receiver (`apps/receiver/`)

Long-lived. Validates per-tenant HMAC signatures, filters events,
dedupes (head SHA + delivery-ID ring), posts the "reviewing…" status
comment, submits a Job. Multi-tenant: each tenant onboards its own
GitHub App (BOOP-23) and answers on `/webhook/{slug}` behind a
Traefik IngressRoute CR the receiver's controller manages.

- **Image:** `ghcr.io/qubitquilt/boop-receiver` (Go 1.26, distroless).
- **Replicas:** 1 (eventually consistent — duplicates are deduped by
  head SHA + delivery ID, not by receiver instance).
- **Endpoints:** `POST /webhook/{slug}` + `POST /webhook/legacy`,
  `GET /health`, `GET /metrics`, the OAuth + session surface
  (`/auth/tenant/{slug}/login`, the static `/auth/callback`,
  `/auth/logout`, `/api/me`),
  the RBAC-gated tenant API (`/api/tenants/{id}` + config/runs/prs/
  feedback/reports/audit/kpis), `/api/admin/metrics`, the artifact
  presign trio, the runner instrumentation POSTs, and the legacy
  dashboard reads. Full inventory in [receiver.md](./receiver.md).
- **Cluster scope:** namespace `dev-tools`. Creates Jobs, Leases, and
  `boop-webhook-<slug>` IngressRoute CRs; onboards per-tenant PVCs.
- **GitHub App auth:** per-tenant App creds (KMS-encrypted on the
  tenant row) post the "reviewing…" comment and fetch PR metadata
  for `@BoopPr review` triggers. Every GitHub host resolves through
  one `github.Endpoints` value (`internal/github/endpoints.go`),
  built once at boot from `BOOP_GITHUB_BASE_URL` and threaded
  through the App client and the OAuth flow alike — unset means
  real GitHub.
- **Serialization + tiering:** one Lease per (tenant, repo) serializes
  reviews (acquire on submit, release in the reconciler's terminal
  pass); the pricing ladder stamps the tenant's PriorityClass and
  enforces a daily cap with a `rate_limited` ack (BOOP-21).
- **Data layer:** a SQLite file on a PVC backs the data-layer
  endpoints (schema v15, 18 tables). The receiver writes the run row
  on Job submit; the runner posts telemetry + status as the run
  progresses. Opt-in: a missing or unopenable `DB_PATH` returns 503
  on those endpoints without affecting the webhook path.

See [receiver.md](./receiver.md).

### boop-runner (`apps/runner/`)

Short-lived. One pod per PR review. Clones the PR, runs the
multi-expert review pipeline through the embedded OpenCode host
in-process, posts the result.

- **Image:** `ghcr.io/qubitquilt/boop-runner` (Ubuntu 24.04, Node 26,
  `@opencode/sdk` 2.5.1 from npm, `tokenade` 2.0.9 binary, BOOP-9
  toolchains — Go, Python, Ruby, Java, Rust, arm64-only). The image is
  ~250 MB; the tokenade binary is one static file of about 53 MB,
  uncompressed.
- **Lifetime:** 1 pod, started by the receiver, runs to completion or 30
  min (`activeDeadlineSeconds: 1800`), GC'd 1 h after finish.
- **Workspace:** `/work/repo` (the cloned PR). The skill ConfigMap
  mounts read-only at `/home/runner/.config/runner`; the runner
  reads skill files directly from the mount, with plain `fs.readFile`.
- **No outbound network** except: GitHub (clone + API), OpenRouter (LLM).
- **No subprocess for the LLM.** The SDK call is in-process; the
  runner does not shell out to an LLM CLI. (`tokenade` is the one
  subprocess left, for the structural index: see
  [Structural index](#structural-index-tokenade).)

#### Pipeline shape (multi-expert, QUB-95 + QUB-114)

The runner's `lib/workflow.ts` walks six macro stages:
**handshake → fetch → sniff → summary → inlines → cleanup**. The
`sniff` stage wraps a 32-step sub-workflow (`REVIEW_SUB_STAGES`):

1. **pr-narrative** — local-run only (no-op in prod): the PR
   grounding narrative for the developer flow.
2. **walkthrough** — one LLM call reads the diff and produces a
   10-20 sentence human-readable summary. Every expert reads it
   as shared context. (Failure is non-fatal: experts can fall back
   to reading the diff directly.)
3. **classify** — one LLM call tags the PR type
   (`bug fix | feature | refactor | docs | test-only | infra`) and
   picks the day's experts from the 30-skill catalog (up to 10,
   dispatched through a bounded pool).
4. **dispatch** — the picked experts run **in a bounded pool**
   (one agent call each, at most `BOOP_EXPERT_CONCURRENCY` in
   flight — default 3, 1 is the sequential run), partial-failure
   tolerant, in-flight snapshot to `expert-progress.json`. Each
   expert returns `{ findings: Finding[] }`.
5. **gather** — de-duplicates and flattens the expert findings.
6. **kill-filter** — mechanical gate: drops findings that violate
   the skill's rules, reconciles duplicates and canonical folds.
7. **prior-findings** — seeds the ledger's earlier adjudications
   (dashboard endpoint or the local `runs.jsonl` ledger) so
   experts and the narrator see what previous runs concluded.
8. **meta-review / validator loop** — a challenge → refine loop
   bounded by `BOOP_META_REVIEW_PASSES` (default 2): the validator
   issues per-finding `confirmed / rejected / revised` verdicts;
   rejected findings never reach the narrator. With
   `BOOP_VALIDATE_ENABLED=0` a one-shot meta-review scans for
   findings that "stick out as potentially wrong" instead.
9. **narrate** — one final LLM call synthesizes the walkthrough
   and surviving findings into the structured
   `=== SUMMARY === / === INLINE COMMENTS === / === CONFIDENCE ===
/ === END ===` block the runner parses. On narrator failure the
   runner synthesizes a partial-failure review from the experts'
   findings so the work still ships (confidence `low`).

The narrator picks up the persona
(`apps/k8s/base/runner-config/skills/boop/resources/persona.md`) —
one light pug flourish per review, in the TL;DR opener or the
"What this PR does well" opener. Never in inline comment bodies.

After parse, the review sub-workflow's two STE stages take over:

1. **`ste-lint-mechanical`** runs `lib/ste-lint.ts` (the same
   STE-flavored checks the skill mandates — no marketing adjectives,
   ≤22/27-word sentences, no semicolons, contractions advisory) and
   records the drift count on state. Deterministic, no LLM call.
2. **`ste-lint-polisher`** drives a dedicated STE polisher agent
   (`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`)
   in an adaptive loop until the drift count drops to or below
   `BOOP_STE_MAX_DRIFT` (default 0), the loop plateaus (two
   consecutive iterations without improvement), or the iteration
   budget (`BOOP_STE_MAX_ITERATIONS`, default 3) is exhausted.
   BOOP-66 adds a small-drift budget: ≤2 drift items get one
   iteration. The polisher's prompt is narrow — the draft + a
   surface-scoped violation list. It does not see the walkthrough,
   findings, or lens context; that's the narrator's job. Two
   default-off decisions guard the rewrite: a per-iteration span
   check (`BOOP_DECISION_STE_POLISH_ACCEPT`) and a final
   whole-draft gate (`BOOP_DECISION_STE_MEANING`).

See [runner.md](./runner.md).

### Structural index (Tokenade)

The runner builds a Tokenade index of the PR checkout once per run, when the
`code_graph` flag is on. It feeds the review's structural briefing, the
affected-test list and the `code_search` tool. File reads are plain
`fs.readFile`. See [runner.md](./runner.md#structural-index-tokenade).

### Skills & config ConfigMap

`apps/k8s/base/runner-config/` packs into the `boop-runner-config`
ConfigMap. Contents:

| Key pattern                     | Path                                   | Purpose                                                                     |
| ------------------------------- | -------------------------------------- | --------------------------------------------------------------------------- |
| `skill-boop`                    | `…/skills/boop/SKILL.md`               | orchestrator                                                                |
| `skill-boop-agent-*` (30)       | `…/skills/boop/agents/*.md`            | the 30-skill review catalog                                                 |
| `skill-boop-agent-ste-polisher` | `…/skills/boop/agents/ste-polisher.md` | dedicated STE polisher agent (system prompt for the runner's adaptive loop) |
| `skill-boop-resource-*`         | `…/skills/boop/resources/*.md`         | persona pool (QUB-114) and other resources                                  |

The catalog is generated: edit a skill file, run
`bun scripts/gen-skill-index.ts`, and commit the regenerated
`skill_index.gen.ts` + kustomization + `skillvolumes_gen.go` (the
editing flow lives in [skills.md](./skills.md)).

The `resources/output-format.md`
files exist on disk and are referenced by maintainers (and the
SKILL.md), but they are NOT mounted into the runner pod — they
do not need to be in the ConfigMap. The narrator gets the
template / output-format contract through the `SKILL.md` body
inlined into its prompt, and the polisher's rewrite contract is
encoded directly in `ste-polisher.md`.

Model routing: `OPENROUTER_MODEL` (set by the receiver from the
cluster default) is the base; per-stage overrides come from
`agents.yaml` + `BOOP_AGENT_*_MODEL` / `BOOP_AGENT_*_TEMPERATURE`,
tenant config arrives as `BOOP_MODELS_JSON`, and
`BOOP_OPENROUTER_MODEL_FALLBACKS` supplies the fallback array.

ConfigMap limit: 1 MB (etcd hard cap). The current payload is well under.
Bumping against the limit would require moving to a git-sync init
container pattern.

See [skills.md](./skills.md).

## Request lifecycle

The PR-opened path (status-thread surface) and the comment-triggered
path (reaction surface, QUB-114) share the underlying pipeline;
they differ in the user-visible surface only.

### PR-opened path (status-thread surface)

```
T+0s   GitHub delivers a pull_request webhook to /webhook/{slug}
T+0s   Receiver looks up the tenant by slug, verifies
       X-Hub-Signature-256 against the tenant's KMS-decrypted secret
T+0s   Receiver dedupes by delivery ID (FIFO ring), parses, filters,
       dedupes by Job name (= head SHA); every pull_request event
       upserts the prs row before the review gates
T+0s   Receiver checks the daily cap + pause state
       (rate_limited ack with next-UTC-midnight reset when blocked)
T+0s   Receiver acquires the repo Lease (waits ≤ the 8s webhook
       context; on contention the review is parked in
       pr_pending_reviews, its run row set to pending, and the webhook
       acked 202 queued — no 500, no GitHub redelivery)
T+0s   Receiver builds the Job via jobbuilder.go (tenant config
       inlined as BOOP_*_JSON), submits it
T+1s   Job pod starts; runner mints installation token
T+1s   runner creates the status comment with the progress checklist
T+2s   runner clones PR (`git clone --depth 50` + `fetch --depth 200`,
       tenant PVC checkout when provisioned)
T+5s   review sub-workflow starts (the checklist rows advance as
       stages start and pass; no per-stage status lines)
T+5s     walkthrough LLM call (1 SDK call)
T+5s     classify LLM call (1 SDK call)
T+5s     expert LLM calls, bounded pool (3 in flight by default)
T+5s     kill-filter (mechanical) + prior-findings (ledger seed)
T+?s       validator loop: challenge → refine (≤ BOOP_META_REVIEW_PASSES)
T+?s     narrate LLM call (1 SDK call) → structured block
T+?s     ste-lint-mechanical runs (no LLM call, records drift)
T+?s     ste-lint-polisher adaptive loop (0..N LLM calls until drift ≤ threshold)
T+60s..120s   runner parses the structured block (best version)
T+60s..120s   runner posts summary comment + 0-8 inline comments
T+60s..120s   runner POSTs telemetry + artifacts presign upload
T+fail   on any error: checklist swept + failure block on the status
       comment
T+done   reconciler's terminal pass releases the Lease, then starts one
         queued PR for that repo (current head resolved from GitHub)
```

### Comment-triggered path

```
T+0s   GitHub delivers an issue_comment webhook to /webhook/{slug}
T+0s   Receiver verifies against the tenant's secret, parses, drops
       self-mentions and reference mentions; only `@BoopPr review`
       (per the request grammar) submits a Job
T+0s   Receiver dedupes by Job name; if a Job for the same head
       already succeeded, post "Already sniffed" and ack duplicate
T+0s   Receiver reacts 👀 on the trigger comment (the only reaction)
T+0s   Receiver builds the Job and submits it (Lease + cap checks
       as above)
T+1s   runner mints installation token; creates its status comment
T+?s   runner clones PR
T+?s   runner runs the same multi-expert pipeline (checklist advances)
T+?s   runner posts summary + inline comments to the PR
T+?s   the checklist completes (or the failure block lands on failure)
```

The author's view on a comment-triggered re-review: 👀 on the trigger
comment, then a status checklist that shows progress and completion.
The trigger comment never gains a terminal reaction.

### Total wall-clock

1-3 minutes for a typical PR. Dominated by the LLM calls.

- One walkthrough + one classify + the expert calls + one narrate is
  the core LLM budget per review. The expert calls run in a bounded
  pool: each WAVE costs the slowest expert in it, not the sum of the
  wave. A panel of 3 at the default concurrency of 3 is one wave; a
  panel of 10 is four. The validator loop adds at most
  `BOOP_META_REVIEW_PASSES` (default 2) refine passes; the polisher
  adds 0..N calls until the drift threshold.
- A large panel needs a deadline that fits it. The Job's deadline is
  30 min for a first review and 45 min for a re-review; a 10-expert
  panel at 3 in flight is four waves of a 15-min per-expert call
  ceiling, so a tenant that earns that panel wants
  `runner_resources.active_deadline_seconds` raised. The dispatch
  stage has no budget gate — the panel is what the depth tier and
  the tenant's quota earned.
- The SDK call has a 25-min hard ceiling; the Job's
  `activeDeadlineSeconds` is 30 min, leaving 5 min of headroom for
  post-review work.

## State

State lives in four places:

1. **Kubernetes API.** The Job object is the deduplication unit. Its
   name encodes the head SHA (`boop-<owner>-<repo>-<number>-<sha7>`). Its
   status (`active` / `succeeded` / `failed` / `missing`) drives the
   dedup logic. One Lease per (tenant, repo) serializes reviews; the
   reconciler's terminal pass releases it.
2. **GitHub API.** The status comment, the summary comment, and the
   inline comments. Each is keyed by its own GitHub ID. The status
   comment ID is passed to the runner via `BOOP_STATUS_COMMENT_ID` so it
   can PATCH the same one the receiver created.
3. **In-memory caches.** Both services cache GitHub App installation
   tokens for up to (token expiry − 5 min). On cache miss, a new App JWT
   is minted and exchanged. The receiver caches per-tenant App creds
   (KMS-decrypted), the RBAC membership lookups (60s LRU, fail-closed),
   and the App installation list (5 min) so the dashboard's poll does
   not hammer GitHub. No persistent local state.
4. **SQLite (data layer).** A single file on a PVC (schema v15, 18
   tables) stores every run and its telemetry plus the tenant state:
   tenants, tenant_repos, tenant_config, tenant_memberships,
   review_feedback, prs, artifacts, audit_events. The receiver
   writes the run row on Job submit; the runner POSTs the final
   telemetry at the end of the review. The data layer is the source of
   truth for runs older than the Job TTL (1h after finish) and for all
   the dashboard's aggregations.

   The freeze and replay record (#1003, #1004) sits beside the artifact
   index: `run_input_manifests` stores the canonical input and
   resolved-configuration digests with their read-back verification
   result, and `run_model_calls` / `run_tool_calls` store one ledger row
   per call with explicit missing-byte flags. The runner writes these at
   the `scope` freeze boundary and as each call completes; the admin
   run-detail read exposes them with the rest of the diagnostics. Replay
   consumes the same rows and their artifact bodies through
   `lib/replay.ts`: a canonical model-request hash or tool-input hash
   resolves to the recorded response/output, and a miss fails the replay
   instead of reaching a provider.

   #1005 binds each pipeline execution to that record: `run_attempts`
   pins the input, configuration and code digests, so a restarted pod
   resumes the same attempt and a changed digest is recorded as
   `digest_mismatch` instead of silently redoing the review over
   different inputs. `run_stage_events` is the append-only stage stream,
   and `run_stage_state` (BOOP-370) is its projection — same rows, same
   read path, one source of truth.

   #1006 makes the same record an A/B surface: a new attempt may name the
   source attempt whose frozen inputs it reused, `run_attempt_findings`
   snapshots each finished attempt's findings before the next execution
   replaces them, and `run_attempt_comparisons` stores the runner's
   per-finding report with both attempts' input/configuration/code
   digests and provider/model values. The admin run detail exposes the
   lineage and the reports; the tenant and product paths are unchanged.

The receiver and runner share no state directly. The handoff is the Job
spec the receiver submits; everything after that is a clean pod start.

## Failure modes

| Failure                                                         | Effect                                                                                                                                                                            | Recovery                                                                                                                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook signature invalid                                       | 401, request dropped; pass/fail lands in the `audit_events` HMAC ledger                                                                                                           | Re-deliver from GitHub; check the tenant's webhook secret                                                                                                                             |
| Tenant paused, or the pause check unverifiable (store outage)   | `rate_limited` ack; reason `tenant_paused` with no reset (an operator resumes it), or `pause_unverified` with a detail naming the outage                                          | Resume the tenant (`tenant_config`); an outage clears when the store recovers, and a coalesced pending head re-dispatches                                                             |
| Lease held for (tenant, repo)                                   | Submit parks one PR-keyed row in `pr_pending_reviews`, keeps the `runs` row `pending`, and acks 202 `queued`; no 500, no GitHub redelivery                                        | The reconciler releases on terminal pass and dispatches one queued PR (current head from GitHub); a stale Lease needs the manual force-release (see [operations.md](./operations.md)) |
| Job already `active` for head SHA                               | 202 `duplicate` ack; no new Job                                                                                                                                                   | Job will post when it finishes; re-reviews need a new SHA                                                                                                                             |
| Job already `succeeded` for head SHA                            | 202 `duplicate` ack; for `@BoopPr review` triggers, a short "Already sniffed" PR reply is posted                                                                                  | Push a new commit to trigger a fresh review                                                                                                                                           |
| Job already `failed` for head SHA                               | Old Job is deleted, a new one is submitted                                                                                                                                        | Re-delivery from GitHub will hit the same path; transient K8s issues clear on the next event                                                                                          |
| Token mint fails                                                | 502 from receiver (`/webhook/{slug}` for issue_comment) or 500 (Job fails)                                                                                                        | Re-deliver; check the tenant row's KMS-encrypted App creds                                                                                                                            |
| LLM times out                                                   | `postStatus("failed")` sweeps the checklist and posts the failure block, Job exits non-zero                                                                                       | The 25-min hard ceiling means a hung call is killed; the failure is visible on the status comment                                                                                     |
| Narrator fails / returns no text                                | The runner synthesizes a partial-failure review from the experts' findings (confidence `low`); findings still ship                                                                | Visible in the status thread; the run is not lost                                                                                                                                     |
| LLM returns empty / unparseable output                          | Status gate rejects with `summary parse failed: <reason>`                                                                                                                         | Same; the runner exits 1, the pod is GC'd by the TTL                                                                                                                                  |
| ConfigMap missing / unreadable                                  | Status thread sees a `failed` with `lens … read attempt N failed` detail                                                                                                          | The skill body is read with retry + 1s backoff to absorb transient `..data` symlink races right after pod start. Reads are plain `fs.readFile`; the structural index is best-effort   |
| Orphan status comment between postStatus and createJob (QUB-99) | The runner creates the status comment only after the Job submit succeeds. A failed Job submit on the FIRST event does not leave an orphan status comment; a redelivery posts one. | Re-deliver the event; the receiver now reports `queued` in the ack on the path where the Job submit is still in flight                                                                |
| Duplicate review from a sibling runner pod (QUB-125)            | The second pod sees `state.passed` from the first pod via the workflow-state comment marker and aborts as `parseFailed`                                                           | No operator action; the abort path is the deduplication belt-and-suspenders for K8s scheduling races                                                                                  |

## Concurrency

- **Receiver:** a single replica handles all webhooks. Each request reads
  and writes the K8s API and the GitHub API; both are external services
  and the receiver is naturally sharded by event delivery.
- **Runner:** N concurrent Jobs across repos. Cluster resources are the
  only ceiling. Typical resource request per Job: 1 CPU / 2 GiB memory.
- **Per-repo queue:** in the shared mode, a same-repo submission that
  loses the Lease race is parked in `pr_pending_reviews` and acked 202
  `queued`; the reconciler starts one queued PR per Lease release,
  oldest first. This replaces the old 500 + GitHub-redelivery backlog.
- **Isolated mode (BOOP-551):** `BOOP_REPO_MODE=isolated` gives every
  review its own git directory and its own working tree, and the tenant
  PVC keeps a git cache the review borrows objects from. Nothing two
  reviews of one repository share needs a lock, so the per-repo Lease
  leaves the review path and several reviews of one repository may run
  at once. What bounds them is the tenant's **concurrency budget**
  (`tenants.max_concurrent_reviews`, else the plan's default): a
  submission over the budget is parked and acked 202 `queued`, and the
  tenant's drain starts it when a slot frees. The budget's check and
  the run row's write are one transaction under a per-tenant lock, so
  two submissions arriving together cannot both take the last slot.
  `repo_mode.go` is the canonical statement of the mode.
- **GitHub App:** each Job mints its own installation token. Token cache
  is per-pod (so no cross-pod contention).

## Observability

- **Logs:** JSON to stdout (receiver via `slog`; runner via
  `console.log(JSON.stringify(...))`).
- **Events:** each run produces a `Job` object in the `dev-tools`
  namespace, with labels `app=boop`, `pr-number=<N>`, `sha=<full SHA>`
  and annotations `boop/owner`, `boop/repo`, `boop/number`, `boop/sha`,
  `boop/base-ref`. `kubectl get jobs -n dev-tools -l app=boop` lists
  everything in flight and in the last hour.
- **GitHub-side:** the status thread is the user-visible observability.
  Each stage appears as a one-liner; the final stage carries the
  pass/fail signal.
- **Metrics:** the receiver exposes `GET /metrics` (Prometheus
  format). The runner's per-stage telemetry lands in SQLite via the
  instrumentation POSTs; export dedupe is tracked as BOOP-71.

## See also

- [webhook-contract.md](./webhook-contract.md) — accepted events, dedup, status thread.
- [infrastructure.md](./infrastructure.md) — infra map, external dependencies, outage effects.
- [pricing.md](./pricing.md) — the tier ladder the receiver enforces.
- [operations.md](./operations.md) — Lease runbook + operator procedures.
- [deployment.md](./deployment.md) — how this all gets deployed.
- [secrets.md](./secrets.md) — credentials and where they live.
