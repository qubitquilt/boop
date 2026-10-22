# BoopPr — competitive feature comparison

> A deep-dive comparison of BoopPr against pull-request review
> products: the open / self-hosted tools (PullFrog, Alibaba's Open
> Code Review, Qodo's PR-Agent, Agent-Field's pr-af) and the
> commercial platforms (Greptile, CodeRabbit, Qodo). This document is
> the expanded analysis behind the adoption backlog tracked on the BOO
> Kaneo board (epic BOOP-296). It states mechanisms, not marketing.

Status: **working analysis.** Written 2026-10-13, extended 2026-10-14
(UTC) from the competitor repositories, docs, and public product
pages, and from BoopPr's own documentation and source. Competitor
products move; re-check the cited sources before acting on a mechanism.

Scope: the review pipeline and the surfaces around it (execution,
memory, security, pricing, extensibility). It does not cover unrelated
product categories.

## Ground rules

- BoopPr facts come from this repository.
- Competitor facts come from the cited repositories and docs. Where a
  mechanism lives in a closed component (PullFrog's server-side router
  and webhook dispatch; the hosted context engines of Greptile,
  CodeRabbit, and Qodo), the document says so and does not guess at
  the implementation.
- An "employable idea" is a mechanism BoopPr could reimplement. It is
  not a commitment. Tier 3 items are product decisions and are settled
  with the maintainer before code (see the root `AGENTS.md`).

## How to read this

1. The one-line summary.
2. System snapshots — what each product is.
3. Feature matrices — the same dimensions across all products.
4. Deep dives — one section per product.
5. What BoopPr leads on.
6. The commercial pricing models.
7. Employment backlog — the ideas mapped to BoopPr, in three tiers.

---

## 1. One-line summary

PullFrog wires agent CLIs into your own GitHub Actions and carries
durable "learnings" as a text file. Open Code Review is a
deterministic, benchmark-driven local CLI with strong file selection,
line anchoring, and a rules engine, but no auto-fix and no cross-PR
memory until 2027. PR-Agent is a broad, multi-platform tool suite with
a conservative chunk-merge and in-comment state, but no cross-PR
memory in the OSS build. pr-af is a self-hosted multi-agent node whose
strength is grep-anchored evidence and an adversary pass — and whose
total absence of memory is a gap a competitor can exploit.

Among the commercial platforms, Greptile is closest to BoopPr's
positioning: a review agent on an indexed codebase-intelligence
platform with a multi-layer memory system. CodeRabbit is
precision-first (ensemble + linters + verification scripts) with a
"Learnings" preference store. Qodo has pivoted to a governance
platform (mined rules, per-finding relevance, cross-repo contracts,
pooled-credit pricing).

BoopPr is a multi-tenant GitHub App that runs a staged, multi-expert
review in a sandboxed Kubernetes Job per PR, with a persistent
code-intelligence layer (code graph, per-PR summaries, a findings
ledger with fingerprints). It already leads on pipeline depth,
cross-PR persistence, tenant isolation, and cost control. It lags on
deterministic input control, comment anchoring, and large-PR handling —
the plumbing that decides signal-to-noise and cost.

---

## 2. System snapshots

### 2.1 PullFrog

A GitHub bot that runs AI agents on a repository. It listens for GitHub
events (PR opened, issues created, reviews submitted, CI failures) and
triggers agent runs from a declarative configuration, or on an
`@pullfrog` mention. It is a wrapper, not an agent: it selects and runs
vanilla Claude Code, Codex, or OpenCode, reading the repository's own
`CLAUDE.md`/`AGENTS.md`, skills, and MCP servers.

- **Execution**: your repository's GitHub Actions runner, via a
  `pullfrog.yml` workflow and the `pullfrog/pullfrog` action (Node 24).
- **Memory**: "Learnings" — repo, PR, and cross-repo durable notes.
- **Security**: encrypted secret store released only to OIDC-verified
  runs; shell isolation with user namespaces; short-lived,
  repo-scoped tokens.
- **Pricing**: free for personal accounts and public repos; $30/month
  per organization, no per-seat charge; Enterprise custom. Model tokens
  billed separately. BYOK or a provider-router at raw cost.
- **License**: the action runtime is MIT; the web app and API are
  proprietary.

### 2.2 Open Code Review (Alibaba)

An Apache-2.0, AI-powered code-review CLI (`ocr`), written in Go.
Originated as Alibaba's internal review assistant. It reads Git diffs
(or whole files), sends changed code to a user-configured LLM through a
tool-using agent, and emits structured, line-anchored comments.

- **Execution**: a local single static binary; also a GitHub Action and
  editor/agent plugins.
- **Memory**: per-run context compression; per-repository session
  JSONL with a manifest and `session compare`. True cross-PR memory is
  a roadmap item (H1 2027), not built.
- **Security**: secret paths never reviewed; local-only session data;
  prompt/response content never attached to telemetry.
- **Pricing**: free, open source; you pay your own LLM provider.
- **Auto-fix**: out of scope by design ("a review tool, not an
  auto-fix tool").

### 2.3 PR-Agent (Qodo / The-PR-Agent)

An MIT-licensed, multi-provider PR review agent, now community-owned.
Runs commands against a PR from a comment, a GitHub Action, the CLI,
Docker, or a self-hosted webhook server. The hosted commercial product
is Qodo (see 2.7).

- **Execution**: CLI, Action, Docker, self-hosted webhook/GitHub App;
  GitHub, GitLab, Bitbucket, Azure DevOps, Gitea, and more.
- **Memory**: per-PR only in OSS — a persistent comment, finding state
  stored in a hidden marker, dedup fingerprints.
- **Security**: prompt-injection labels in every template; a host-only
  config-key allowlist; strict pydantic validation.
- **Pricing**: OSS free; the hosted product uses pooled credits.

### 2.4 pr-af (Agent-Field)

An Apache-2.0, self-hosted multi-agent review "node" on the AgentField
control plane. It shells out to coding-agent CLIs (AForge, OpenCode,
Claude Code, Codex) as subprocesses against a cloned repo. Not a GitHub
App and not a CLI: one callable `review` function plus a webhook
server (label `pr-af` or `@pr-af` mention).

- **Execution**: your infrastructure (Docker Compose, Railway, or a CI
  runner) — no hosted SaaS.
- **Review**: three parallel "lens" agents author reviewer briefings →
  parallel dimension reviewers → evidence extraction → an independent
  verifier → an adversary → a deterministic obligations pass → scoring.
- **Memory**: none. No ledger, no re-raise prevention, no repo
  knowledge; each run starts cold.
- **Auto-fix**: none; `suggestion` blocks only. Read-only beyond the
  PR review event.
- **Pricing**: free, BYOK; runtime cost is your model bill.

### 2.5 BoopPr

A multi-tenant GitHub App that reviews pull requests. A Go receiver
(`boop-receiver`) validates webhooks and submits one Kubernetes Job per
PR; a TypeScript one-shot worker (`boop-runner`) runs the review and
posts the result. Each tenant onboards its own GitHub App.

- **Execution**: a sandboxed Kubernetes Job per PR, Lease-serialized
  per (tenant, repo), with a per-tenant PriorityClass, a 1-hour TTL,
  and per-language toolchain caches.
- **Review**: one walkthrough call → a classifier that ranks a 28-skill
  catalog → the top 3 skills run sequentially → a mechanical
  kill-filter → a prior-findings triage → a bounded challenge/refine
  meta-review → a narrator → a mechanical STE lint → an LLM STE
  polisher.
- **Memory**: a CodeGraph index in the tenant PVC, per-PR summaries
  (`pr_summaries`), and a findings ledger (`pr_findings`) with
  fingerprints driving fixed/still-open/not-verifiable deltas.
- **Auto-fix**: behind an `auto_fix` flag, with a bounded diff, a
  commit trailer, and a depth-of-one re-review guard.
- **Pricing**: draft ladder Solo / Power Solo / Team / Enterprise
  (`docs/pricing.md`), metered by a daily review cap.

### 2.6 The commercial SaaS landscape

Three hosted platforms dominate the paid market. All three are
closed-source; the snapshots below are from public docs and pricing
pages and are marked where a claim is unverified.

- **Greptile** — a review agent on top of an indexed codebase graph +
  embeddings. Knowledge base (auto-generated wiki), TREX execution
  sandbox, learning system (addressed detection, 👍/👎 training, risk
  areas), review tiers (Base/Plus/Apex credits), auto-approve,
  model inversion. Cloud on AWS/Azure; self-host on Enterprise.
- **CodeRabbit** — precision-first review: sandboxed cloud run, 50+
  linters/SAST, Codegraph, a model ensemble with a verification agent
  that confirms each finding before posting ("comments come with
  receipts"), Learnings, Autofix (commit or stacked PR), Triage, Change
  Stack, Security, IDE/CLI. GitHub/GitLab/Azure/Bitbucket.
- **Qodo** (formerly Codium / Qodo Merge) — a governance platform:
  multi-agent review with a judge, PR-history indexing with per-finding
  relevance stars, Rule Miner (rules from applied fixes), cross-repo
  review across providers, Software Map, PR Triage, Agentic Toolbox for
  other coding agents. Multi-tenant / single-tenant / on-prem /
  air-gapped.

---

## 3. Feature matrices

### 3.1 Open and self-hosted tools

| Dimension             | PullFrog                           | Open Code Review            | PR-Agent                      | pr-af                                              | BoopPr                                                                |
| --------------------- | ---------------------------------- | --------------------------- | ----------------------------- | -------------------------------------------------- | --------------------------------------------------------------------- |
| Form factor           | GitHub bot wrapping agent CLIs     | Go CLI (`ocr`)              | Tool suite, many entrypoints  | Self-hosted review node                            | Multi-tenant GitHub App → k8s Job                                     |
| Where the review runs | Customer's GitHub Actions          | Local / CI / host agent     | Self-hosted or Action         | Customer's infra                                   | Sandboxed k8s Job per PR                                              |
| Isolation             | User namespaces, GHA runner        | Local process               | Host process                  | Docker container                                   | Pod, non-root, read-only rootfs, NetworkPolicy                        |
| Multi-tenancy         | Single account/org                 | Single user                 | Single installation           | Single deployment                                  | Per-tenant GitHub App + RBAC + billing                                |
| Triggers              | Events + mention                   | Diffs / scan / CI           | Comment / Action / webhook    | Label / mention / API                              | PR opened + `@BoopPr review` (+ auto-fix trailer)                     |
| Review shape          | Single agent per event             | Multi-round + plan          | Chunked + self-reflection     | 3 lens agents → N reviewers → verifier → adversary | Walkthrough → classify → 3 skills → filter → validate → narrate → STE |
| Skill / rule system   | Repo `AGENTS.md` + skills + MCP    | 54 per-language rule docs   | Conditional prompt sections   | Runtime-authored dimensions                        | 28-skill catalog + shared contract                                    |
| Cross-PR memory       | Repo + cross-repo learnings (text) | Roadmap H1 2027             | None (OSS)                    | None                                               | CodeGraph + ledger + summaries                                        |
| Finding identity      | Thread nodes                       | `path\|category\|snippet`   | `path\|normalized-body` hash  | title string                                       | Fingerprints in `pr_findings`                                         |
| Re-review scope       | `range-diff` synthetic commits     | Fail-closed checkpoint gate | Incremental (Azure)           | Full re-run                                        | Delta via `boop-head-sha` marker                                      |
| Auto-fix              | Reviews, CI, merge conflicts       | None (by design)            | Committable suggestions       | None                                               | Flagged fixer loop, bounded, depth-of-one                             |
| Large-PR handling     | Single agent context               | Grouping + rounds + budget  | Chunking + conservative merge | Per-dimension file scoping                         | None (single context)                                                 |
| Model strategy        | Coarse tier + effort position      | Fixed provider/model        | Routing by diff size          | Single env model                                   | Per-stage models + `openrouter/auto`                                  |
| License               | MIT action; app proprietary        | Apache-2.0                  | MIT                           | Apache-2.0                                         | Proprietary                                                           |

### 3.2 Commercial platforms

| Dimension               | Greptile                                     | CodeRabbit                           | Qodo                                        | BoopPr                                           |
| ----------------------- | -------------------------------------------- | ------------------------------------ | ------------------------------------------- | ------------------------------------------------ |
| Core framing            | Review agent on a code-intelligence platform | Agentic change management            | AI code quality & governance                | Multi-tenant review platform + code intelligence |
| Where it runs           | Vendor cloud (self-host on Ent.)             | Vendor cloud (self-host ≥500 seats)  | SaaS / single-tenant / on-prem / air-gapped | Sandboxed k8s Job per PR                         |
| Multi-tenancy           | Org-scoped                                   | Org-scoped                           | Org-scoped                                  | Per-tenant GitHub App + RBAC + billing           |
| Indexing                | Graph + embeddings, per-branch               | Codegraph + semantic index           | AST chunks, graph + vector DB               | CodeGraph + Postgres ledger                      |
| Cross-PR memory         | Graph + KB + learning system + risk areas    | Learnings + past-PR context          | PR-history index + relevance + Rule Miner   | Ledger + summaries + code graph                  |
| Findings non-repetition | Addressed detection + suppress-after-ignores | Within-PR only (learnings otherwise) | Relevance stars + decay                     | `pr_findings` fingerprints                       |
| Auto-fix                | Never pushes; agent dispatch                 | Commits / stacked PR                 | Agent prompts / suggestion blocks           | Flagged fixer loop                               |
| Noise control           | Review tiers, strictness, comment types      | Verification agent, 50+ linters      | Judge agent, relevance                      | kill-filter, meta-review, tier                   |
| Pricing model           | $30/seat + $1/credit                         | $24–72/dev + $0.25/file              | Pooled credits ($0.012)                     | Flat tiers + BYOK (draft)                        |
| Free tier               | Yes (50 credits)                             | Yes (summaries / OSS)                | No (trial + OSS program)                    | —                                                |
| Self-host               | Enterprise                                   | Enterprise (≥500 seats)              | Enterprise (K8s / air-gapped)               | Runs on our k8s; BYOK per tenant                 |

---

## 4. Deep dive — PullFrog

### 4.1 Learnings (the memory system)

Durable knowledge is a **rolling markdown file**, one per scope: repo
(`Repo.learnings`), org/cross-repo (`Account.xrepoLearnings`), and a
PR-level rolling summary that is context only, never user-editable. The
lifecycle is four steps:

1. The server seeds `pullfrog-learnings.md` with the verbatim body and
   ships a **heading table of contents** separately.
2. The agent sees only the TOC and the file path in the prompt, and
   reads targeted line ranges with its native file tool.
3. The agent edits the file **in place** during a dedicated end-of-run
   **reflection turn** — "there is no tool to call".
4. The action reads the file back and PATCHes it only if the body
   changed.

The TOC renders headings as indented bullets with parenthesized line
ranges, `- Build & test (L1-L42)`. The prompt says explicitly not to
read the whole file and notes that the ranges are a run-start snapshot.
The file body is never inlined into the prompt — only the TOC is. The
old design used an `update_learnings` tool that required passing the
full merged list, an output-token tax that grew with the file; the
in-place reflection turn replaces it.

Curation is prompt discipline, not code: one fact per `- ` line,
evergreen only (no commit/branch/date/line anchors), no section over
~300 lines (so future runs read small ranges), prune and dedupe. The
litmus is "would a future run do its work better because this bullet
exists?". Truncation is at a **line boundary** so a half-cut heading
cannot corrupt the next run's TOC parse.

Cross-repo scope: `xrepoBrief` is operator-authored and never
agent-edited; `xrepoLearnings` is agent-maintained on `--xrepo` runs
and scoped to structural org knowledge.

### 4.2 Incremental re-review

The delta is `git range-diff` between two **synthetic squash commits**,
each built with `git commit-tree` on its own version's tree and
parented to its own merge-base with the base branch. This eliminates
base-branch noise and survives rebases/squashes/reordering. It creates
no refs (only loose objects). The trade-off accepted: range-diff output
has no positional line numbers, so it answers "how did the changeset
evolve", not "where in the file".

Output is post-processed with a 3-line ring buffer that re-includes the
nearest file/hunk header, and the return type is a three-way union
(`ok` / `empty` / `unavailable`) so the agent can tell "nothing
changed" from "we failed".

When new commits arrive mid-run, three mechanisms cooperate: an inline
signal on submit (`newCommits`, telling the agent to re-checkout and
review only the delta), a post-exit re-dispatch as a safety net, and a
dedup unlock so the after-checkout commits are not dropped.

### 4.3 Triggers, mentions, hooks

Every automation is a row in **one declarative field registry**
(`ConfigField`: key, kind, privileged, choices) that generates both the
zod validation schema and the settings UI. Per-trigger prompt text is
an **addendum** to a built-in mode prompt, not a replacement.

Hooks (setup, post-checkout, pre-push, stop) run in the same sandbox as
shell and soft-fail. After the post-checkout hook, a normalization pass
runs `git restore --staged --worktree .` to discard hook-generated
drift, preserving untracked files, and skips entirely if the tree had
pre-existing changes. A failing **stop hook becomes an automatic resume
turn** ("your work is not done until the hook exits cleanly"); timeouts
and spawn errors are deliberately treated as passed so the loop cannot
spin. (Note: the stop-hook gate is currently disabled at the call site
in the open-source build.)

### 4.4 Tools, permissions, security

A per-run MCP server (FastMCP over local HTTP) exposes a tool set
**assembled from the run's capabilities and the actor's role** —
uploads only with an API token, cross-repo tools only on `--xrepo`,
`gh` only with a role-mirrored token. Least privilege is enforced by
tool **presence**, not only token scope. A headless browser is driven
through the shell tool with a daemon started in the host namespace.

Security layers: untrusted input (issue/PR bodies) is **never inlined
into the prompt**, arriving only as tool output; secrets are released
only to an OIDC-verified run, so a fork PR cannot reach them; the shell
env is an allowlist that drops `*_KEY|*_SECRET|*_TOKEN|*_PASSWORD`; the
filesystem sandbox blanks runtime temp dirs, remounts the repo `.git`
read-only, and bind-mounts container sockets to `/dev/null`; commands
run under `setpriv --no-new-privs`. Push modes (`enabled` / `restricted`
/ `disabled`) are enforced by token scope and by target checks; git
auth uses `GIT_ASKPASS` so the token is never in the environment.

### 4.5 Review interaction

Approval is **mechanically blocked** while any unresolved
bot-authored thread exists — outdated-but-unresolved counts, because an
outdated anchor is not the same as an addressed concern. "Fix all" and
"Fix 👍s" buttons are built into the review footer as URLs to a
trigger endpoint; a fixed review with no open thread auto-approves.
Merge-gating uses status checks (`pullfrog`, `pullfrog-approval`),
created at dispatch and finalized by whichever actor reaches them
first; the actual merge is delegated to GitHub **native auto-merge**
with `expectedHeadOid`, and there is deliberately no agent-callable
merge tool.

### 4.6 Model routing, coverage, structured output

Routing decouples the _choice_ from the _model_: a coarse tier
(`minimal|light|standard|deep`) plus a normalized effort position on
the wire, resolved to a concrete model via per-provider ladders keyed
on stable aliases. Effort is a float on `[0,1]`, because "high" means
different things across models. A **reading-coverage** pre-flight
tracks which diff ranges the agent read and nudges once at first
submission (generated files exempt). Structured output: the
`set_output` tool's parameter schema is the caller's JSON Schema, so a
schema-constrained decode yields a validated, required `result`.

### 4.7 Employable ideas

| ID  | Idea                                                                                                                   | BoopPr fit                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| P1  | Repo-level learnings as a rolling markdown file with a TOC and line-range reads, edited in a dedicated reflection turn | The durable-knowledge layer BoopPr lacks; complements codegraph (structure) and `pr_summaries` (per-PR) |
| P2  | `range-diff` between synthetic squash commits for the re-review delta                                                  | More robust than raw `previous...head` across rebases                                                   |
| P3  | Coalesce commits that arrive mid-run                                                                                   | Today a mid-run push goes unreviewed                                                                    |
| P4  | In-comment fix triggers (`Fix B1`, `Fix 👍`)                                                                           | Pairs with the existing `auto_fix` flag                                                                 |
| P5  | Reading-coverage pre-flight nudge                                                                                      | Catches experts that never read a hunk                                                                  |
| P6  | One declarative trigger/field registry driving schema and UI                                                           | Refactor over scattered config validators                                                               |
| P7  | Untrusted-input isolation (bodies as tool output only)                                                                 | Hardens existing prompt-injection containment                                                           |
| P8  | OIDC-gated secret release; shell env allowlist                                                                         | Stronger secret hygiene                                                                                 |

---

## 5. Deep dive — Open Code Review

### 5.1 Deterministic file selection

Selection is a **pure function** of path and diff header, computed once
and shared between a dry-run and the real run (so they cannot drift).
The reasons are ordered: `binary` → `secret_exclude` → `user_exclude` →
`user_include` (a **bypass**, returning "review" immediately) →
`unsupported_ext` (a 115-entry extension allowlist) → `default_path`
(97 default-exclude globs). Secret paths can never be re-admitted by an
include rule. Two post-gates mark `deleted` files (kept for context,
never dispatched) and `too_large` files (raw diff over 80% of the
token budget). The default excludes cover tests, generated code,
snapshots/fixtures, and dependency/build directories — but deliberately
not `build/` or `bin/`, which often hold hand-written sources. A
`--preview` flag prints per-file `will_review` and the exclusion reason.

### 5.2 Semantic grouping and rounds

For four or more files, one **metadata-only LLM call** bundles related
files (handler + service + test) into one conversation, max 10 per
group; the payload is one line per file prefixed with a zero-based
index, and the model returns index groups. Any guard failure (oversized
group, missed index, unparseable JSON) degrades to one-file-per-group.

Review effort maps to rounds: `low|medium|high` = 1/2/3 rounds, default 2. Later rounds are re-fed the **confirmed findings** (delta over a
per-path baseline) so the model explores new ground, and the plan is
stripped from round 2+ because a plan becomes a coverage ceiling. A
plan phase fires only for large changes (one file ≥50 lines, or 2+
files totalling ≥100). After each round a **review-filter** call makes
a forced binary choice (remove vs approve-all) with a conservative
rubric — only remove a comment the diff _proves_ wrong, with protected
subjects (memory safety, concurrency, linkage) outranking it and a
style veto.

### 5.3 Line anchoring

Comments carry a **verbatim `existing_code` snippet**, not a
model-emitted line number. Lines are resolved by a whitespace- and
marker-insensitive **sliding-window matcher** over the hunk's new-side
lines, then over the full file content. On failure, `start_line = 0`
(a sentinel, never a fabricated line). A model-free cross-file
re-filing re-files a comment whose snippet lives in another file, but
only on a unique match.

### 5.4 Rules engine

Four layers, first match wins: the `--rule` flag → repo
`.opencodereview/rule.json` → global config → embedded system rules.
Glob matching is case-insensitive with brace expansion. `include`/
`exclude` come from the highest-priority layer that sets them, and
exclude wins. `merge_system_rule` combines a catch-all user rule with
the **right per-language rule**, so `**/*` plus a custom rule still
gets the language checklist. The built-in ruleset maps 54 path patterns
to 54 markdown checklists (Go, Java, TS/JS, terraform, protobuf, …); a
`.m` file is sniffed as Objective-C or Matlab. `ocr rules check <path>`
prints the winning layer, pattern, and text.

### 5.5 Session persistence and compare

Every run writes an append-only JSONL under
`~/.opencodereview/sessions/`, ending with a versioned **run manifest**
that carries five disjoint coverage sets and a coverage-derived
terminal state (`complete|partial|failed|skipped`). Finding identity is
a **location-independent key**: `path | category | normalized snippet`,
so a finding that moved down a file still matches. `session compare`
buckets findings into **new / persisting / resolved / not-reviewed**;
a finding is "resolved" only if the after run actually reviewed that
file. This is the substrate for a future memory layer; today nothing
feeds back into a later prompt.

### 5.6 Checkpoint gate and resume

The re-review scope is narrowed only if a **fail-closed gate** passes
(thirteen conditions including no-summary-comment, corrupt-checkpoint,
base-changed, config-changed, not-ancestor, and a non-`complete`
terminal state). The checkpoint is stored **inside the posted summary
comment** as a base64 marker with a **config fingerprint** (model,
protocol, effort, rule-file hashes, header hashes). Any doubt reviews
_more_, never less. The marker is trusted only from a bot
write-identity. `--resume` reuses per-file checkpoints when the
resolved input and config match, and rejects the whole resume
otherwise.

### 5.7 Output

Text, JSON, and SARIF 2.1.0. SARIF `partialFingerprints` are derived
from the **offending snippet** (not the LLM prose), so a re-run updates
the same Code Scanning alert instead of closing and reopening it. A
`skipped` envelope distinguishes "no supported files" from "no
findings". `--audience agent` suppresses progress.

### 5.8 Benchmark

AACR-Bench: 50 repositories, 200 real PRs, 10 languages, 1,505
ground-truth issues cross-validated by 80+ senior engineers. The
published claim is higher precision and F1 and roughly one-ninth the
tokens versus a general-purpose agent on the same base model, with
**lower recall** as an explicit precision-over-noise trade-off.

### 5.9 Employable ideas

| ID  | Idea                                                                       | BoopPr fit                                                           |
| --- | -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| O1  | Deterministic selection gate + a `--preview` dry-run                       | Biggest signal-to-noise and cost win; BoopPr sends the raw diff      |
| O2  | Snippet-anchored inline comments with a whitespace-insensitive matcher     | Kills position drift                                                 |
| O3  | Fail-closed re-review checkpoint with a config fingerprint                 | Hardens the current `boop-head-sha` marker                           |
| O4  | Location-independent finding key (`path\|category\|snippet`)               | Refines `pr_findings` fingerprints                                   |
| O5  | Per-language embedded rule layer + a `rules check` debug command           | Complements the 28-skill catalog                                     |
| O6  | Conservative review-filter framing (forced binary choice, asymmetric cost) | Sharpens the `validate.ts` challenge prompt                          |
| O7  | Coverage footer naming skipped/excluded files                              | Extends "Non-Issues (verified)" into "what was not reviewed and why" |
| O8  | Soft/hard context-compression thresholds                                   | Relevant once learnings + codegraph grow the prompt                  |

---

## 6. Deep dive — PR-Agent

### 6.1 Tool suite

The registry covers `/describe`, `/review`, `/improve`, `/ask` and
`/ask_line`, `/add_docs`, `/generate_labels`, `/similar_issue`,
`/update_changelog`, `/help`, and `/config`. `/review` builds a
**conditional schema**: enabled flags add fields (score, tests, effort,
contribution-time cost, can-be-split, security, TODO scan, ticket
compliance, risk assessment, merge recommendation, failure modes,
priority files, labels) so one prompt drives the whole review. `/improve`
has a table mode and committable inline `suggestion` blocks, with an
`--extended` multi-call mode. `/ask_line` answers on a specific diff
line and can resolve the thread via a sentinel. `/similar_issue` embeds
issue text and queries a vector database (GitHub only; backends are not
exercised in CI). `/help_docs` is disabled after a credential-exposure
vulnerability.

### 6.2 Compression and chunking

Two token thresholds (soft = packing stop, hard = metadata stop). Files
are sorted by the repo's dominant languages, hunk context is extended
up to enclose a function/class, and delete-only hunks are dropped.
`enable_large_pr_chunking` packs files into up to `max_number_of_calls`
groups and reviews each. The merge reducer takes the **conservative
extreme per field**: findings unioned and deduped, `score` = min,
risk/recommendation = worst, effort = max, time = sum — "never less
alarming than the worst chunk". Failed chunks retry on fallback models
and split at file boundaries.

### 6.3 Self-reflection

`/improve` runs a **second rubric-driven scorer** (0–10) over the
suggestions with explicit caps. On failure the feedback list length
mismatches and it assigns a **configurable conservative score**
(default 7). This turns "reflection crashed" into a policy decision
(drop unvetted vs ship unvetted) rather than shipping everything.

### 6.4 Persistence

`persistent_comment` edits the prior comment rather than posting a new
one, identified by a hidden HTML marker. `persistent_finding_state`
stores structured state **inside the comment** as an escaped marker,
keyed by a content-hash fingerprint. A finding present is ACTIVE, a
previously-ACTIVE finding absent from a **complete** run whose HEAD
moved becomes RESOLVED, and a returning one **reopens**. Prior findings
are fed back (active → dismissed → resolved) so the model does not
re-raise them; a human-resolved thread becomes "dismissed". This is the
per-PR analogue of BoopPr's `pr_findings` ledger, minus the database.

### 6.5 Config, routing, providers

Dynaconf with layered settings (host → global repo → repo → per
directory) and a **config-security allowlist** deciding which keys each
layer may override. Model tiers: a regular model, a weak model, a
reasoning model, and fallbacks. `[model_routing]` routes by
**provider-reported diff size** (hunks and file count, not a
tokenizer). The provider layer is a **lazy registry** plus
**capability methods** (`supports_*`), so tools degrade gracefully
rather than branching on provider name — the structural key to
multi-platform reach.

### 6.6 Context injection

Repository `AGENTS.md` is read from the default branch (commit-keyed
cache, capped) and injected; a `*/SKILL.md` loader inlines skill
references; CI artifacts (build logs, test reports) are injected as
**untrusted data** behind explicit markers with separate analysis
guidance. Deterministic verdicts (ticket compliance) are computed in
code from the model's bullet lists, so the verdict is reproducible.

### 6.7 Employable ideas

| ID  | Idea                                                        | BoopPr fit                                                               |
| --- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| R1  | Large-PR chunking + a "never less alarming" merge reducer   | BoopPr has no chunking; big PRs overflow                                 |
| R2  | Repo-context injection (`AGENTS.md`) + a skills loader      | Per-repo tuning without a ConfigMap change                               |
| R3  | CI-artifact injection as untrusted data                     | Closes the documented "Boop does not see CI results" gap; feeds auto-fix |
| R4  | Conditional per-tenant review sections                      | Maps onto the feature-flag and tenant-config system                      |
| R5  | Diff-size model routing (hunks/files)                       | Cheap deterministic routing beside `openrouter/auto`                     |
| R6  | Deterministic verdict from LLM extraction                   | New finding type; auditable verdicts                                     |
| R7  | Untrusted-data labels + strict validation in every template | Hardens all prompts                                                      |

---

## 7. Deep dive — pr-af (Agent-Field)

### 7.1 Form factor and pipeline

A self-hosted review node on the AgentField control plane. Two runtimes
(a Python FastAPI service and a Go port with byte-parity prompts), one
externally callable `review` function, and a webhook server triggered
by the `pr-af` label or an `@pr-af` mention (text after the mention
becomes `hints`). The LLM "agents" are subprocess coding-agent CLIs,
each with a structured-output schema and a turn cap. Every internal
phase is also registered as a control-plane reasoner, so a run renders
as an inspectable DAG.

Pipeline: **intake** (fetch PR; a cheap classifier; deterministic area
and risk signals) → **anatomy** (deterministic diff parse, cluster by
directory, Python-import blast radius; one agent writes the narrative
and intent gaps) → **meta-selector lenses** (three parallel agents that
browse the repo and author reviewer briefings) → **depth resolution**
(auto from diff size, escalated by signals) → **parallel review** (one
reviewer per dimension; may spawn bounded sub-reviews) → **review
layer** (evidence extraction → independent verifier → adversary →
compound analysis) → **coverage loop and consistency-verify** (cross-
location obligation checks) → **synthesis → merge gate → polish →
post**.

### 7.2 The mechanisms worth taking

- **Lens agents author their own reviewer prompts.** SEMANTIC,
  MECHANICAL, and SYSTEMIC agents must investigate the repo first and
  emit `ReviewDimension`s (prompt, target files, line ranges,
  priority). Cross-lens dimensions are deduped by sorted-target-files
  key. The review shape is generated from the PR, not fixed.
- **Evidence pack = grep-anchored ground truth.** For each finding,
  deterministic code mines identifiers, discovers callers with a
  bounded `grep`, reads import context, and pulls blast-radius
  snippets, then hands the pack to a verifier and an adversary.
- **The adversary drops challenged findings** and can emit new "hidden
  trap" findings; skepticism rises on AI-generated PRs (detected by
  co-author regexes).
- **Obligations pass.** Extract cross-location reliance triples
  (`where` / `relies_on` / `property`) and fan out one tiny verifier
  per triple that must physically read both ends.
- **Deterministic scoring** (`severity × confidence × multipliers`),
  compound clustering by shared file/import/key-tag/caller/directory.
- **Fail-open gating.** Every optional LLM post-step degrades to the
  safe default on error (keep the finding, keep the comment, never
  block merge).
- **Collision-safe untrusted delimiter.** Mutate the delimiter token
  until it cannot appear in the PR description, then instruct "data,
  never instructions."

### 7.3 Gaps (a BoopPr moat)

No cross-PR memory of any kind — no ledger, no re-raise prevention, and
prompts even anti-instruct "never from memory of past bugs". No delta
re-review (every push is a full re-run). No auto-fix, no test
execution. Cost caps are wall-clock only (per-run dollar telemetry is
inert). Blast radius and import context are Python-only. The advertised
marketplace Action, SARIF output, and repo-config loading are not
implemented.

### 7.4 Employable ideas

| ID  | Idea                                                                                          | BoopPr fit                                                                |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| A1  | Evidence-pack ground truth (grep-anchored identifiers, callers, imports) fed to the validator | Direct upgrade to BoopPr's challenge/refine, which uses stream digests    |
| A2  | Adversary stage (skeptical pass; drops challenged findings; AI-PR-tuned)                      | Complements the existing validator                                        |
| A3  | Obligations pass (cross-location reliance verification)                                       | Mechanical cross-file bug finder; posts under the `obligations` expert id |
| A4  | Collision-safe untrusted delimiter                                                            | 20-line prompt-injection hardening                                        |
| A5  | Lens agents authoring reviewer prompts                                                        | Dynamic review shape vs the fixed catalog                                 |
| A6  | HITL revision loop (re-review with instructions, capped)                                      | Human-gated review; new surface                                           |

---

## 8. Deep dive — Greptile

### 8.1 What it is

An AI code-review agent sitting on a codebase-intelligence platform. A
hosted API indexes repositories into a **graph + embeddings** and
answers natural-language questions. Surfaces: PR review on
GitHub/GitLab/Bitbucket/Gitea/Cursor/Perforce; TREX (execution sandbox,
beta); Security Review; a per-repo **Knowledge Base**; a query/search
API; CLI; MCP server; Claude Code/Codex plugins.

### 8.2 Architecture

Reviews run on their cloud (AWS/Azure; self-host on Enterprise).
Microlith of services under a workflow engine (Hatchet): `webhook`,
`indexer-chunker`, `indexer-summarizer`, `reviews`, `llmproxy`.
**PostgreSQL + pgvector** for embeddings, Redis for state. LLM routing
across three model classes (Smart / Fast / Embeddings). Ingestion builds
a graph of files, functions, classes, and call/import edges; their own
research argues for embedding **natural-language summaries at
function granularity** rather than raw code. The review engine evolved
to an agentic "detective" loop (v3), then a **swarm of hypothesis
agents** run in parallel (v5). **Model inversion** routes review to a
different model family than likely authored the code.

### 8.3 Memory (the flagship)

Five persistent layers:

1. **Codebase graph index** — functions/classes/dependencies, per
   branch, kept in sync; enables blast-radius analysis outside the diff.
2. **Knowledge Base** — per-repo auto-generated wiki (`index.md` plus
   per-subsystem docs) with a **reverts/incidents section**; editable;
   served with immutable version IDs and explicit untrusted-content
   labeling.
3. **Learning system** — compares the **first and last commit** of a PR
   to detect which comments were acted on; comment types **suppressed
   after 3+ ignores**; a hard never-suppress list (security, memory
   leaks, NPEs, missing validation); extracts preferences and
   auto-generates rules from human review comments; 👍/👎 training;
   **risk-area memory** (a PR patching a merged bug records that
   location and re-checks future PRs there).
4. **Custom context objects** — persistent, org-scoped instructions and
   patterns with glob/repo scoping and usage telemetry.
5. **Review history + analytics** — the full comment corpus, searchable
   cross-PR.

### 8.4 Pricing and auto-fix

Free (50 credits/mo, 1 dev); **Pro $30/seat/mo** with 50 credits/seat
and **$1 per extra credit**; Enterprise custom (self-host, SSO). Review
**tiers**: Base (1 credit) / Plus (3) / Apex (10) / Auto. 14-day trial;
50% off for pre-Series A; free for qualified OSS.

Greptile **never writes code into the repo**. Fixes go through
`suggestion` blocks or a "Fix with your Agent" dispatch to the user's
coding agent; auto-approve approves (never merges) only on a clean 5/5.

### 8.5 Employable ideas

| ID  | Idea                                                                                           | BoopPr fit                                             |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| G1  | Addressed-detection loop (first vs last commit; suppress after N ignores; never-suppress list) | Turns the ledger into a learning signal; attacks noise |
| G2  | Risk-area registry (patch-of-merged-bug locations re-checked)                                  | Cheap, high-signal, builds on the ledger               |
| G3  | Review-depth tiers (Base/Plus/Apex/Auto) with auto-selection                                   | Informs the pricing plan; a per-run cost lever         |
| G4  | Knowledge-base wiki artifact (per-repo docs + reverts section)                                 | An onboarding/intelligence surface, not just review    |
| G5  | Model inversion (review with a different family than authored)                                 | Cheap diversification of catch rate                    |
| G6  | Publish a reproducible benchmark                                                               | Anchors positioning credibly                           |

---

## 9. Deep dive — CodeRabbit

### 9.1 What it is

An AI review agent plus a "change management" platform: PR review on
open and every push (incremental), walkthroughs with diagrams, chat,
issues (validation, enrichment, planning), Triage, Change Stack,
Security (Deep Scan), Plan, a Slack/Discord agent, CLI + IDE
pre-commit review, and a cloud Coding Agent that delivers commits or
stacked PRs. GitHub/GHES, GitLab, Azure DevOps, Bitbucket.

### 9.2 Architecture

Sandboxed cloud execution with the full repo cloned (Google Cloud Run

- Cloud Tasks; microVM + jailed processes). Per review: clone →
  **Codegraph** (definitions/references plus **files that co-change in
  commit history**) → semantic index retrieval → team rules → 50+
  linters/SAST signals → **LLM-generated shell/Python verification
  scripts** that confirm findings against the actual repo → teardown.
  A model ensemble: cheap models for context gathering, frontier models
  for reasoning, and a **verification agent** that validates each
  suggestion before it is shown ("comments come with receipts"). Memory
  lives in PostgreSQL + a LanceDB vector index.

### 9.3 Memory

**Learnings** — NL review preferences extracted from chat into
per-org records with: scope `local`/`global`/`auto`, filename-pattern
gating (a path learning applies only when a changed file matches),
an **admin approval delay (0–30 days)** with a pending-queue,
**source-PR-scoped application until the PR merges**, **credential
redaction at write time**, usage/last-used telemetry, a CRUD API, and
CSV export/import. Cross-PR context also pulls **past PRs** via the
semantic index. The docs are explicit that learnings are injected
prompt context, not hard constraints. (No public documentation of an
automatic finding-level suppression ledger; learnings and security
suppressions are the documented mechanisms.)

### 9.4 Pricing and auto-fix

Per **contributing developer**: Free (summaries only), OSS
(star-scaled), Essentials $24/yr ($30/mo), Team $48 ($60), Advanced $72
($90), Enterprise custom. Usage add-on **$1/credit = 4 files = $0.25
per file** with consent modes and spend caps; the Agent is metered at
**$0.40/agent-minute**. 14-day Advanced trial.

**Autofix** commits to the branch or opens a stacked PR from a
checkbox (Essentials+), fixes only unresolved CodeRabbit threads, and
runs build verification (delivering even if verification fails).

### 9.5 Employable ideas

| ID  | Idea                                                                               | BoopPr fit                                       |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------ |
| C1  | Verification-before-posting (LLM scripts confirm each finding in the repo)         | Directly upgrades the validator; "receipts"      |
| C2  | Learnings store (approval queue, repo/org scope, path gating, redaction)           | A governance layer over BoopPr's memory          |
| C3  | Fix instruction blocks in every finding (structured machine-readable fix prompt)   | Feeds the flagged auto-fixer                     |
| C4  | Codegraph co-change context (files that historically change together)              | Cheap cross-file context beyond the diff         |
| C5  | Auto-review noise controls (pause after N commits, filters, superseded accounting) | Reduces redundant runs on push-heavy PRs         |
| C6  | One-click autofix delivered as a stacked PR with build verification                | Safer auto-fix delivery than committing in place |

---

## 10. Deep dive — Qodo (hosted)

### 10.1 What it is

Qodo 3.0 (Oct 2026) is a code-quality and governance platform:
multi-agent review with a **judge** that dedupes and drops low-signal
findings (Critical Issue / Breaking Changes / Ticket Compliance /
Duplicated Logic / Rules agents), PR chat, **Cross-Repo Review across
providers**, **Software Map** (blast radius + quality-drift heat map),
**PR Triage** (group an agent's PR flood into claimable work packages),
and an **Agentic Toolbox** that injects review and rules into Claude
Code/Codex/Kiro. There is no standalone coding agent; the strategy is
governance inside other agents.

### 10.2 Architecture

AST-based chunking; a rigid knowledge layer (graph DB + vector DB +
PR/commit history + auto-generated module summaries); code-specialized
embedding models; MCP research agents behind a context-ranking/judge
layer. Review agents get a **closed read-only tool registry** and a
**hard step ceiling** that forces a structured answer. A context agent's
walkthrough is **validated (every pointer must resolve) before findings
agents consume it**. Per-PR model selection ships the best
model+reasoning+harness combo.

### 10.3 Memory

- **PR history indexing** (Beta; GitHub/GitLab): up to ~1,000 merged
  PRs per repo, updated on merge; indexes diffs, comments, discussions,
  and **outcomes** (accepted fixes, dismissals).
- **Relevance stars** per finding ("your team accepted/rejected this
  pattern in PRs X, Y, Z", with provenance links).
- **Rule Miner**: derives rules only from comments whose fix was
  actually applied, **weighted by reviewer ownership** of the changed
  paths, **decaying on repeated dismissal**; by design it can widen
  scope but never narrow or rename an in-force rule.
- **Cross-repo / Software Map**: relationship edges from dependency
  manifests, production imports, submodules, OWNERS files, CI/infra
  definitions, and interface contracts (OpenAPI, protobuf); resolution
  is on demand, edges are filtered by **deterministic rules**, and kept
  only when confirmed by analysis of both repos; contracts are
  **re-derived on every PR**.

"Wisdom Base / compounding memory" is the umbrella framing; the
concrete substrate is history indexing + relevance + rule decay.

### 10.4 Pricing and auto-fix

**Pooled usage credits, no seats** — **$0.012/credit**; packs ≈
$30 / $60 / $240 (~18 / 36 / 144 reviews); overage at the same rate
against a spend cap; credits do not roll over; **no permanent free
tier** (14-day unlimited trial + an OSS program); Enterprise adds BYOK,
single-tenant, on-prem/air-gapped, and self-hosted open-weight models.

Auto-fix is deliberately conservative: committable `suggestion` blocks,
per-finding agent remediation prompts, "Fix with Chat Agent" (preview),
and the Review Resolver skill where **your** agent fixes. No documented
unattended branch writes from Qodo's infrastructure.

### 10.5 Employable ideas

| ID  | Idea                                                                         | BoopPr fit                                            |
| --- | ---------------------------------------------------------------------------- | ----------------------------------------------------- |
| Q1  | Rule Miner (rules from applied fixes, ownership-weighted, decaying)          | Turns PR history into a self-pruning standards corpus |
| Q2  | Per-finding relevance provenance ("team accepted/rejected before")           | Attacks noise with evidence, not thresholds           |
| Q3  | Deterministic rule scoping with no shadowing (all matching rules run)        | Leaves no "team exempts itself" hole                  |
| Q4  | Verified context handoff (walkthrough pointers validated before use)         | Small idea, large hallucination-kill                  |
| Q5  | Closed tool registry + step budgets + mandatory structured output            | Makes agentic review auditable and bounded            |
| Q6  | Cross-repo contract re-derivation (deterministic, both-repo-confirmed graph) | A multi-repo intelligence surface                     |
| Q7  | Credit-pooled pricing (no seats)                                             | Validates a no-seat direction for BoopPr              |
| Q8  | Work-package triage for agent PR floods                                      | New surface; addresses the agentic-PR era             |

---

## 11. What BoopPr leads on

| Capability                                              | BoopPr                                                             | Closest competitor                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| Staged multi-expert review + challenge/refine validator | 12-sub-stage pipeline, 28 skills, kill-filter, bounded meta-review | OCR multi-round; Qodo judge agent                    |
| Cross-PR persistence                                    | codegraph + `pr_summaries` + `pr_findings` fingerprints            | Greptile graph + learning system; Qodo history index |
| Tenant isolation, RBAC, billing                         | per-tenant GitHub App, session JWT, plan ladder                    | none at this granularity (all org-scoped)            |
| Sandboxed per-PR execution                              | k8s Job, Lease, PriorityClass, TTL                                 | Greptile/CodeRabbit vendor cloud sandboxes           |
| Auto-fix (flagged)                                      | bounded diff, commit trailer, depth-of-one                         | CodeRabbit autofix (broader, ungated by depth)       |
| Output voice control                                    | mechanical + LLM STE polisher loop                                 | none                                                 |
| Cost control                                            | $0.10/review estimate, per-tenant caps, BYOK                       | OCR token guards; Greptile/CodeRabbit metered usage  |
| BYOK                                                    | per-tenant OpenRouter key (BOOP-293)                               | Greptile BYO-LLM (self-host); Qodo BYOK (Enterprise) |

BoopPr's structural advantage no competitor matches: a **per-tenant
sandboxed job platform with BYOK**, so the economics of flat pricing
are viable in a way they are not for vendors who pay their own model
bills.

---

## 12. The commercial pricing models

|                    | Seats?                  | Metered on                         | Free tier             | Entry price      |
| ------------------ | ----------------------- | ---------------------------------- | --------------------- | ---------------- |
| **Greptile**       | $30/seat + $1/credit    | review depth (1/3/10 credits)      | yes (50 credits)      | $30/seat         |
| **CodeRabbit**     | $24–72/contributing dev | per-file usage add-on ($0.25/file) | yes (summaries / OSS) | $24/dev (annual) |
| **Qodo**           | none                    | pooled credits ($0.012/credit)     | no (trial + OSS)      | ~$30 pack        |
| **PullFrog**       | none                    | nothing (flat) — BYOK              | yes                   | $30/org          |
| **BoopPr (draft)** | none                    | daily cap + bundled allowance      | proposed              | draft ladder     |

The three commercial platforms solve the same cost problem three ways:
seats plus credits (Greptile), per-developer plus usage (CodeRabbit),
and pooled credits (Qodo). PullFrog solves it by making the customer
pay the compute (BYOK / their runner).

BoopPr's proposed **flat tier, no seats, BYOK-unlimited, plus a bundled
platform-token allowance** is the one structure none of them can copy
cheaply, because it depends on BoopPr's unique combination of tenant
BYOK _and_ hosted sandboxed jobs. Qodo's pooled-credit model is the
closest existing precedent for "no seats, metered by usage," and it
validates the no-seat direction (BOOP-296's pricing workstream).

---

## 13. Employment backlog

Grouped by leverage. Each item maps to a BOO ticket under epic BOOP-296.

### Tier 1 — quality and cost plumbing

| Ticket   | Idea                                                                | Source |
| -------- | ------------------------------------------------------------------- | ------ |
| BOOP-297 | Deterministic file selection + `--preview` + coverage footer        | O1, O7 |
| BOOP-298 | Snippet-anchored inline comments                                    | O2     |
| BOOP-299 | Repo-level learnings document                                       | P1     |
| BOOP-300 | Large-PR chunking + conservative merge                              | R1     |
| BOOP-301 | Fail-closed re-review checkpoint + location-independent finding key | O3, O4 |
| BOOP-316 | Evidence-pack ground truth for the validator                        | A1     |
| BOOP-317 | Adversary verification stage                                        | A2     |

### Tier 2 — quality levers and parity gaps

| Ticket   | Idea                                                    | Source |
| -------- | ------------------------------------------------------- | ------ |
| BOOP-302 | `range-diff` between synthetic squash commits           | P2     |
| BOOP-303 | Coalesce commits that arrive mid-run                    | P3     |
| BOOP-304 | In-comment fix triggers (`Fix B1`, `Fix 👍`)            | P4     |
| BOOP-305 | Per-language rule layer + `boop rules check`            | O5     |
| BOOP-306 | Repo-context injection (`AGENTS.md`) + skills loader    | R2     |
| BOOP-307 | CI-artifact injection as untrusted data                 | R3     |
| BOOP-308 | Reading-coverage pre-flight nudge                       | P5     |
| BOOP-309 | Diff-size model routing                                 | R5     |
| BOOP-310 | Conservative review-filter framing                      | O6     |
| BOOP-318 | Addressed-detection learning loop                       | G1, C2 |
| BOOP-319 | Obligations pass (cross-location reliance verification) | A3     |
| BOOP-320 | Verification scripts / "receipts"                       | C1     |
| BOOP-321 | Fix instruction blocks in findings                      | C3, Q1 |
| BOOP-322 | Collision-safe untrusted delimiter                      | A4     |
| BOOP-323 | Codegraph co-change context                             | C4     |

### Tier 3 — new surfaces (product decisions)

| Ticket   | Idea                                                    | Source            |
| -------- | ------------------------------------------------------- | ----------------- |
| BOOP-311 | Multi-platform provider registry + capability methods   | PR-Agent 6.5      |
| BOOP-312 | Status check for merge gating                           | PullFrog 4.5      |
| BOOP-313 | SARIF output for GitHub Code Scanning                   | OCR 5.7           |
| BOOP-314 | Query, describe, scan, and issue surfaces               | PR-Agent 6.1, OCR |
| BOOP-315 | Ticket compliance (deterministic verdict)               | R6                |
| BOOP-324 | Rule Miner (rules from applied fixes, ownership, decay) | Q1, G1            |
| BOOP-325 | Relevance provenance on findings                        | Q2                |
| BOOP-326 | Risk-area registry                                      | G2                |
| BOOP-327 | Verified context handoff                                | Q4                |
| BOOP-328 | Cross-repo contract re-derivation                       | Q6                |
| BOOP-329 | Review-depth tiers (Base/Plus/Apex)                     | G3                |
| BOOP-330 | HITL review gate / re-review with instructions          | A6                |

---

## 14. Product decisions required

These cross the "settle with the maintainer before code" line in the
root `AGENTS.md`. They are questions, not tickets. Decisions for the
current wave were recorded 2026-10-14 on epic BOOP-296 (decision-log
comment); see that log for the resolved posture.

1. **Merge gating (BOOP-312).** BoopPr today deliberately does not
   approve or block a merge. A neutral "BoopPr reviewed / failed"
   status check is a smaller step than gating on approval. Which
   posture?
2. **Multi-platform (BOOP-311).** The provider registry is the
   structural key to GitLab/Bitbucket/Azure. Is multi-platform in
   scope, and on what horizon?
3. **Output surfaces (BOOP-313/BOOP-314/BOOP-328).** SARIF → Code Scanning, a
   `/ask`-style query surface, a full-file scan mode, issue triage, and
   cross-repo contracts each add a route or a surface. Which, if any,
   and in what order?
4. **Memory governance (BOOP-324/BOOP-325/BOOP-326).** Rule mining, relevance
   provenance, and a risk-area registry make BoopPr learn from team
   behavior. What are the retention, consent, and per-tenant isolation
   rules?
5. **Review depth and pricing (BOOP-329 + the pricing plan).** Whether
   to expose depth tiers and how they map onto the flat/BYOK ladder.
6. **Auto-fix interaction (BOOP-304/BOOP-321/BOOP-330).** In-comment fix
   triggers, fix instruction blocks, and a human review gate widen who
   can cause a commit. Confirm the permission gate and the `auto_fix`
   default.

---

## 15. Sources

PullFrog: `github.com/pullfrog/pullfrog`; `docs.pullfrog.com`
(learnings, pr-reviews, security, tools, billing, model-access);
`pullfrog.com` and its blog.

Open Code Review: `github.com/alibaba/open-code-review`; in-repo docs
under `pages/src/content/docs/en/`; `ROADMAP.md`, `AGENTS.md`,
`action.yml`; dataset `huggingface.co/datasets/Alibaba-Aone/aacr-bench`.

PR-Agent: `github.com/The-PR-Agent/pr-agent` (redirects from
`qodo-ai/pr-agent`); `docs.pr-agent.ai`.

pr-af: `github.com/Agent-Field/pr-af`; in-repo `ARCHITECTURE.md`,
`docs/DX.md`, `prompts/`, `go/`, `src/pr_af/`.

Greptile: `greptile.com` (homepage, pricing, security, benchmarks,
trex, knowledge-base, vs-coderabbit pages); `greptile.com/docs`
(system-architecture, how-greptile-works/_, code-review/_, mcp-v2/*,
security/selfhost); blog posts (seed, series-a, v3, v5, trex,
model-inversion, semantic-codebase-search, automating-code-validation,
how-to-build-a-code-review-agent).

CodeRabbit: `coderabbit.ai` (pricing, privacy, dpa, security);
`docs.coderabbit.ai` (overview/architecture, pr-reviews/_,
knowledge-base/_, finishing-touches/_, cli, ide, management/_,
security/*); Google Cloud blog on Cloud Run; LanceDB case study;
`trust.coderabbit.ai`.

Qodo: `qodo.ai` (homepage, pricing, features/qodo-git,
features/qodo-context-engine, features/cross-repo-review,
features/software-map, qodo-rules, solutions/enterprise);
`docs.qodo.ai` (core-concepts, code-review/_, governance/_,
agentic-toolbox/*, deployment-models, on-prem); blog posts (Qodo 2.0,
Qodo 3.0, the context-engine parts 1 and 2, which-llm-should-review).

BoopPr: this repository — `docs/README.md`, `docs/product.md`,
`docs/runner.md`, `docs/skills.md`, `docs/pricing.md`,
`apps/receiver/internal/store/pricing.go`, and the runner source tree.
