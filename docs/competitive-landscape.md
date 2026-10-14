# BoopPr — competitive feature comparison

> A deep-dive comparison of BoopPr against three pull-request review
> products: PullFrog, Alibaba's Open Code Review, and Qodo's PR-Agent.
> This document is the expanded analysis behind the adoption backlog
> tracked on the BOO Kaneo board (epic BOOP-436). It states mechanisms,
> not marketing.

Status: **working analysis.** Written 2026-10-13 (UTC) from the
competitor repositories and docs, and from BoopPr's own documentation
and source. Competitor products move; re-check the cited sources before
acting on a mechanism.

Scope: the review pipeline and the surfaces around it (execution,
memory, security, pricing, extensibility). It does not cover unrelated
product categories.

## Ground rules

- BoopPr facts come from this repository.
- Competitor facts come from the cited repositories and docs. Where a
  mechanism lives in a closed component (PullFrog's server-side router
  and webhook dispatch, Qodo's hosted context engine), the document
  says so and does not guess at the implementation.
- An "employable idea" is a mechanism BoopPr could reimplement. It is
  not a commitment. Tier 3 items are product decisions and are settled
  with the maintainer before code (see the root `AGENTS.md`).

## How to read this

1. The one-line summary.
2. System snapshots — what each product is.
3. The feature matrix — the same dimensions across all four.
4. Deep dives — PullFrog, Open Code Review, PR-Agent.
5. What BoopPr leads on.
6. Employment backlog — the ideas mapped to BoopPr, in three tiers.

---

## 1. One-line summary

PullFrog wires agent CLIs into your own GitHub Actions and carries
durable "learnings" as a text file. Open Code Review is a
deterministic, benchmark-driven local CLI with strong file selection,
line anchoring, and a rules engine, but no auto-fix and no cross-PR
memory until 2027. PR-Agent is a broad, multi-platform tool suite with
a conservative chunk-merge and in-comment state, but no cross-PR
memory in the OSS build.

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

An MIT-licensed, multi-provider PR review agent. Runs commands against
a PR from a comment, a GitHub Action, the CLI, Docker, or a self-hosted
webhook server. The hosted commercial product (Qodo Merge) is separate
and adds a "context engine"/"Wisdom Base".

- **Execution**: CLI, Action, Docker, self-hosted webhook/GitHub App;
  GitHub, GitLab, Bitbucket, Azure DevOps, Gitea, and more.
- **Memory**: per-PR only in OSS — a persistent comment, a persisted
  finding state stored in a hidden marker, and dedup fingerprints. The
  docs state `/ask` has no memory; cross-PR intelligence is hosted-only.
- **Security**: prompt-injection labels in every template; a
  host-only config-key allowlist; strict pydantic validation.
- **Pricing**: OSS free; hosted credit packs at $0.012/credit;
  Enterprise custom.

### 2.4 BoopPr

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

---

## 3. Feature matrix

| Dimension | PullFrog | Open Code Review | PR-Agent | BoopPr |
|---|---|---|---|---|
| Form factor | GitHub bot wrapping agent CLIs | Go CLI (`ocr`) | Tool suite, many entrypoints | Multi-tenant GitHub App → k8s Job |
| Where the review runs | Customer's GitHub Actions | Local / CI / host agent | Self-hosted or Action / hosted | Sandboxed k8s Job per PR |
| Isolation | User namespaces, GHA runner | Local process | Host process | Pod, non-root, read-only rootfs, NetworkPolicy |
| Multi-tenancy | Single account/org | Single user | Single installation (OSS) | Per-tenant GitHub App + RBAC + billing |
| Triggers | Events + `@pullfrog` mention | Diffs / scan / CI | Comment commands / Action / webhook | PR opened + `@BoopPr review` (+ auto-fix trailer) |
| Review shape | Single agent per event | Multi-round (`--effort` 1–3) + plan | Chunked + self-reflection | Walkthrough → classify → 3 skills → filter → validate → narrate → STE |
| Skill / rule system | Repo `AGENTS.md` + skills + MCP | 54 embedded per-language rule docs, glob-matched | Conditional prompt sections per flag | 28-skill catalog + shared contract + per-tenant skills |
| Within-run memory | Agent context | Three-zone compression (frozen/compress/active) | Full diff + chunks | Bounded per-pod agent loop |
| Per-PR memory | PR-level learnings file | Session JSONL + manifest | Hidden marker in the review comment | `pr_findings` ledger + `pr_summaries` (Postgres) |
| Cross-PR memory | Repo + cross-repo learnings (text) | Roadmap H1 2027 | Hosted only | CodeGraph + ledger + summaries (durable) |
| Finding identity | Thread nodes | `path\|category\|snippet`, line-independent | `path\|normalized-body` hash | Fingerprints in `pr_findings` |
| Re-review scope | `range-diff` between synthetic squash commits | Fail-closed checkpoint gate in the summary comment | Incremental (Azure) | Delta diff via `boop-head-sha` marker |
| Auto-fix | Reviews, CI, merge conflicts | None (by design) | Committable suggestions | Flagged fixer loop, bounded, depth-of-one |
| Output | Review + status checks + auto-merge | Text/JSON/SARIF + local viewer | Comment / inline suggestions | Summary comment + inline review comments |
| Voice / quality control | Agent prose | Conservative review-filter | Self-reflection scorer | Voice contract + mechanical + LLM STE polisher |
| Large-PR handling | Single agent context | Grouping + rounds + budget | Chunking + "never less alarming" merge | None (single context) |
| Model strategy | Coarse tier + effort position → provider ladders | Fixed provider/model config | Routing by diff size (hunks/files) | Per-stage models + `openrouter/auto` + fallbacks |
| Security model | OIDC secrets, env allowlist, fs sandbox | Secret-path exclusion, local data | Config allowlist, injection labels | Mounted secrets, tool denylist, instruction hierarchy |
| Multi-platform | GitHub only | VCS via CLI; many agent plugins | GitHub/GitLab/Bitbucket/Azure/Gitea/… | GitHub only |
| Extensibility | MCP, hooks, skills | MCP client, plugins, delegate mode | Provider registry, tool plugins | Skill catalog (ConfigMap), tenant custom skills |
| License | MIT action; app proprietary | Apache-2.0 | MIT | Proprietary |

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

Routing decouples the *choice* from the *model*: a coarse tier
(`minimal|light|standard|deep`) plus a normalized effort position on
the wire, resolved to a concrete model via per-provider ladders keyed
on stable aliases. Effort is a float on `[0,1]`, because "high" means
different things across models. A **reading-coverage** pre-flight
tracks which diff ranges the agent read and nudges once at first
submission (generated files exempt). Structured output: the
`set_output` tool's parameter schema is the caller's JSON Schema, so a
schema-constrained decode yields a validated, required `result`.

### 4.7 Employable ideas

| ID | Idea | BoopPr fit |
|---|---|---|
| P1 | Repo-level learnings as a rolling markdown file with a TOC and line-range reads, edited in a dedicated reflection turn | The durable-knowledge layer BoopPr lacks; complements codegraph (structure) and `pr_summaries` (per-PR) |
| P2 | `range-diff` between synthetic squash commits for the re-review delta | More robust than raw `previous...head` across rebases |
| P3 | Coalesce commits that arrive mid-run | Today a mid-run push goes unreviewed |
| P4 | In-comment fix triggers (`Fix B1`, `Fix 👍`) | Pairs with the existing `auto_fix` flag |
| P5 | Reading-coverage pre-flight nudge | Catches experts that never read a hunk |
| P6 | One declarative trigger/field registry driving schema and UI | Refactor over scattered config validators |
| P7 | Untrusted-input isolation (bodies as tool output only) | Hardens existing prompt-injection containment |
| P8 | OIDC-gated secret release; shell env allowlist | Stronger secret hygiene |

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

Review effort maps to rounds: `low|medium|high` = 1/2/3 rounds, default
2. Later rounds are re-fed the **confirmed findings** (delta over a
per-path baseline) so the model explores new ground, and the plan is
stripped from round 2+ because a plan becomes a coverage ceiling. A
plan phase fires only for large changes (one file ≥50 lines, or 2+
files totalling ≥100). After each round a **review-filter** call makes
a forced binary choice (remove vs approve-all) with a conservative
rubric — only remove a comment the diff *proves* wrong, with protected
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
*more*, never less. The marker is trusted only from a bot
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

| ID | Idea | BoopPr fit |
|---|---|---|
| O1 | Deterministic selection gate + a `--preview` dry-run | Biggest signal-to-noise and cost win; BoopPr sends the raw diff |
| O2 | Snippet-anchored inline comments with a whitespace-insensitive matcher | Kills position drift |
| O3 | Fail-closed re-review checkpoint with a config fingerprint | Hardens the current `boop-head-sha` marker |
| O4 | Location-independent finding key (`path\|category\|snippet`) | Refines `pr_findings` fingerprints |
| O5 | Per-language embedded rule layer + a `rules check` debug command | Complements the 28-skill catalog |
| O6 | Conservative review-filter framing (forced binary choice, asymmetric cost) | Sharpens the `validate.ts` challenge prompt |
| O7 | Coverage footer naming skipped/excluded files | Extends "Non-Issues (verified)" into "what was not reviewed and why" |
| O8 | Soft/hard context-compression thresholds | Relevant once learnings + codegraph grow the prompt |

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

| ID | Idea | BoopPr fit |
|---|---|---|
| R1 | Large-PR chunking + a "never less alarming" merge reducer | BoopPr has no chunking; big PRs overflow |
| R2 | Repo-context injection (`AGENTS.md`) + a skills loader | Per-repo tuning without a ConfigMap change |
| R3 | CI-artifact injection as untrusted data | Closes the documented "Boop does not see CI results" gap; feeds auto-fix |
| R4 | Conditional per-tenant review sections | Maps onto the feature-flag and tenant-config system |
| R5 | Diff-size model routing (hunks/files) | Cheap deterministic routing beside `openrouter/auto` |
| R6 | Deterministic verdict from LLM extraction | New finding type; auditable verdicts |
| R7 | Untrusted-data labels + strict validation in every template | Hardens all prompts |

---

## 7. What BoopPr leads on

| Capability | BoopPr | Closest competitor |
|---|---|---|
| Staged multi-expert review + challenge/refine validator | 11-sub-stage pipeline, 28 skills, kill-filter, bounded meta-review | OCR multi-round (no per-finding verdict) |
| Cross-PR persistence | codegraph + `pr_summaries` + `pr_findings` fingerprints | PullFrog text learnings; OCR roadmap 2027 |
| Tenant isolation, RBAC, billing | per-tenant GitHub App, session JWT, plan ladder | none (all single-tenant in OSS) |
| Sandboxed per-PR execution | k8s Job, Lease, PriorityClass, TTL | PullFrog (customer's GHA) |
| Auto-fix (flagged) | bounded diff, commit trailer, depth-of-one | PullFrog (broader, ungated) |
| Output voice control | mechanical + LLM STE polisher loop | none |
| Cost control | $0.10/review estimate, per-tenant caps, BYOK | OCR token guards; PullFrog customer-paid compute |

---

## 8. Employment backlog

Grouped by leverage. Each item maps to a BOO ticket (epic BOOP-436).

### Tier 1 — quality and cost plumbing

| Ticket | Idea | Source |
|---|---|---|
| BOOP-437 | Deterministic file selection + `--preview` + coverage footer | O1, O7 |
| BOOP-438 | Snippet-anchored inline comments | O2 |
| BOOP-439 | Repo-level learnings document | P1 |
| BOOP-440 | Large-PR chunking + conservative merge | R1 |
| BOOP-441 | Fail-closed re-review checkpoint + location-independent finding key | O3, O4 |

### Tier 2 — quality levers and parity gaps

| Ticket | Idea | Source |
|---|---|---|
| BOOP-442 | `range-diff` between synthetic squash commits | P2 |
| BOOP-443 | Coalesce commits that arrive mid-run | P3 |
| BOOP-444 | In-comment fix triggers (`Fix B1`, `Fix 👍`) | P4 |
| BOOP-445 | Per-language rule layer + `boop rules check` | O5 |
| BOOP-446 | Repo-context injection (`AGENTS.md`) + skills loader | R2 |
| BOOP-447 | CI-artifact injection as untrusted data | R3 |
| BOOP-448 | Reading-coverage pre-flight nudge | P5 |
| BOOP-449 | Diff-size model routing | R5 |
| BOOP-450 | Conservative review-filter framing | O6 |

### Tier 3 — new surfaces (product decisions)

| Ticket | Idea | Source |
|---|---|---|
| BOOP-451 | Multi-platform provider registry + capability methods | PR-Agent §6.5 |
| BOOP-452 | Status check for merge gating | PullFrog §4.5 |
| BOOP-453 | SARIF output for GitHub Code Scanning | OCR §5.7 |
| BOOP-454 | `/ask`, `/describe`, scan mode, issue triage | PR-Agent §6.1, OCR |
| BOOP-455 | Ticket compliance (deterministic verdict) | R6 |

---

## 9. Product decisions required

These cross the "settle with the maintainer before code" line in the
root `AGENTS.md`. They are questions, not tickets.

1. **Merge gating (BOOP-452).** BoopPr today deliberately does not
   approve or block a merge (`docs/product.md`). A neutral "BoopPr
   reviewed / failed" status check is a smaller step than gating on
   approval. Which posture?
2. **Multi-platform (BOOP-451).** The provider registry is the
   structural key to GitLab/Bitbucket/Azure. Is multi-platform in
   scope, and on what horizon?
3. **Output surfaces (BOOP-453/454).** SARIF → Code Scanning, a
   `/ask`-style query surface, a full-file scan mode, and issue
   triage each add a route or a surface. Which, if any, and in what
   order?
4. **Auto-fix interaction (BOOP-444).** In-comment fix triggers widen
   who can cause a commit. Confirm the permission gate and the
   `auto_fix` default.

---

## 10. Sources

PullFrog: `github.com/pullfrog/pullfrog`; `docs.pullfrog.com`
(learnings, pr-reviews, security, tools, billing, model-access);
`pullfrog.com` and its blog (`pricing-model-changes`,
`free-for-open-source`).

Open Code Review: `github.com/alibaba/open-code-review`; in-repo docs
under `pages/src/content/docs/en/` (architecture, tools,
review-rules, cli-reference, configuration, viewer, faq, telemetry);
`ROADMAP.md`, `AGENTS.md`, `action.yml`; dataset
`huggingface.co/datasets/Alibaba-Aone/aacr-bench`.

PR-Agent: `github.com/The-PR-Agent/pr-agent` (redirects from
`qodo-ai/pr-agent`); `docs.pr-agent.ai` (tools, self-reflection,
changing a model, supported platforms); `qodo.ai/pricing` and the Qodo
context-engine/Wisdom-Base pages (hosted claims, unverified).

BoopPr: this repository — `docs/README.md`, `docs/product.md`,
`docs/runner.md`, `docs/skills.md`, `docs/pricing.md`,
`apps/receiver/internal/store/pricing.go`, and the runner source tree.
