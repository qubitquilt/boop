# The Boop Review Skill

The persona, voice, multi-skill workflow, and output contract for
BoopPr's review. Source of truth: the files in
`apps/k8s/base/runner-config/skills/boop/`. This page summarizes and
links.

See also: [architecture.md](./architecture.md), [product.md](./product.md),
[runner.md](./runner.md#prompt-construction-buildboopprompt),
[output format](./webhook-contract.md#output-format).

## The shape

```
boop/                                  (orchestrator)
├── SKILL.md                           voice, output spec, ID scheme, walkthrough/narrator role
├── agents/
│   └── ste-polisher.md                dedicated agent: rewrites STE drift in the narrator's draft
├── review/                            the skill catalog (30 skills, one file each)
│   ├── _contract.md                   shared contract every skill's system prompt inherits
│   ├── _bundles.yaml                  the concern bundles (BOOP-1369)
│   ├── silent-fallbacks.md            correctness
│   ├── scenario-walk.md               correctness
│   ├── unhandled-failures.md          correctness
│   ├── ...                            (see skill_index.gen.ts for the full list)
│   └── naming-clarity.md              pattern
├── rules/                             the per-language rule layer (BOOP-305, one file per language)
│   ├── typescript.md                  the checklist for a TypeScript file
│   ├── go.md                          the checklist for a Go file
│   └── ...                            (see `boop rules check` for the live list)
└── resources/
    ├── persona.md                     curated pool of pug flourishes
    └── output-format.md               the exact output block the narrator emits
```

Each review-skill file carries YAML frontmatter metadata: `name`,
`description` (one line — this is what the classifier ranks from),
`effort` (1–3, prompt-emphasis depth), `bucket`
(`correctness` or `pattern`, drives the status-comment checklist
rows), and `question_kind` (the kind of question the skill answers —
see [The concern bundles](#the-concern-bundles-boop-1369)). The
shared contract (`_contract.md`) carries the tier definitions,
voice rules, and non-issue requirements every skill inherits; the
runner prepends it to each dispatched skill's system prompt.

The orchestrator drives the multi-skill pipeline
([runner.md](./runner.md#prompt-construction-buildboopprompt)):
one walkthrough call, then the classifier ranks the catalog (one
line per skill), the dispatcher runs the top `dispatchCeiling()` (up
to 10) through a bounded pool (each with its skill file as system
prompt), then gather / kill-filter
/ prior-findings / meta-review / narrate / ste-lint-mechanical /
ste-lint-polisher (plus a local-only pr-narrative stage that
authors the per-PR grounding narrative). The meta-review stage is
a challenge → refine loop: the validator issues per-finding
`confirmed | rejected | revised` verdicts, and findings the
validator rejects never reach the narrator. The skill files
are reference material each dispatched skill reads individually;
they are not chained calls in the same LLM thread. The
`ste-polisher.md` is a specialized agent — it sees only the draft +
a violation list and is invoked by the runner's polisher
sub-stage, not by the narrator.

## The orchestrator (`SKILL.md`)

The full source:
[`apps/k8s/base/runner-config/skills/boop/SKILL.md`](../apps/k8s/base/runner-config/skills/boop/SKILL.md).
Highlights:

### Multi-skill workflow

1. **Read the diff.** Identify every file changed and the lines added or
   modified. Note base + head SHAs; line numbers in the output refer to
   the file _after_ the diff is applied (right-hand side of GitHub's
   diff view).
2. **Walk the dispatched skills.** Each dispatched skill applies its
   checklist to the diff and captures findings with the tier
   definitions and ID scheme.
3. **Synthesize.** Deduplicate across skills. Calibrate tier. Prune to
   3-8 inline comments. Number globally in tier order.
4. **Output.** Emit the `=== SUMMARY === … === INLINE COMMENTS === …
=== END ===` block.

In the multi-skill pipeline the orchestrator runs as the
**narrator** at the end (the SKILL.md you see is post-QUB-95).
The skill passes happen as parallel LLM calls earlier in the
pipeline (up to 10 dispatched skills, a bounded number in flight),
then the narrator reads the
gathered findings and synthesizes. The shape of the output the
narrator emits is unchanged from the single-call path so the
runner's parser does not care how the LLM calls were arranged.

### Voice contract (the single most important section)

The text Boop puts on a PR is what the author sees — there is no
human-in-the-loop edit. The voice contract enforces:

- **Write like a person.** No Observation / Impact / Suggestion formula
  in real PR comments. Vary openers. Sometimes a one-liner is the right
  amount of feedback.
- **Be direct and specific.** Point to the exact line. Name the actual
  function. Explain the real-world consequence. Ask a genuine question
  when unsure.
- **Stay grounded.** Do not name frameworks (SOLID, GoF, etc.) unless
  the name helps the author act. Do not speculate about performance
  without algorithmic evidence. Do not inflate minor issues into
  architectural concerns. Treat refactors as optional unless there is a
  clear bug.
- **The pug voice.** Warmth in openings, in positives, in "I think"
  instead of "this is wrong." Not in the technical content.
- **STE80 prose rules.** ASD-STE100-inspired, applied in two passes
  (the full list is in `SKILL.md`; the linter is
  `apps/runner/src/lib/ste-lint.ts`).
  - **Pass 1, AI tells:** no not-X-but-Y, dramatic closers, run-ups,
    deep-sounding sayings, stacked hedges, `-ing` riders, inflated
    significance, borrowed authority, chatbot residue, or
    knowledge-limit hedges. No em dashes, en dashes, or spaced double
    hyphens as glue; code, paths, and URLs are exempt.
  - **Pass 2, structure:** one idea per sentence, ≤22 words for
    instructions / ≤27 for descriptions; six sentences per paragraph;
    no semicolons; active voice and simple tenses. Contractions are
    advisory: expand one when you are already rewriting that span.
  - Plain verbs: "start" (not "begin"), "use" (not "utilize"),
    "before" (not "prior to").
  - No AI words: seamless, robust, powerful, leverage, cutting-edge,
    effortless, world-class, pivotal, groundbreaking, serves as,
    boasts.
  - American spelling.
  - One name per thing in a review.
  - Articles stay.
- **No emoji anywhere.** Tier, verdict, and confidence render as badge
  images; finding bodies stay plain prose.
- **Persona is for the summary only.** The narrator samples
  ONE light pug flourish per review from the curated pool in
  [`resources/persona.md`](../apps/k8s/base/runner-config/skills/boop/resources/persona.md).
  Use it in the TL;DR opener or the "What this PR does well"
  opener. Never in inline comment bodies, never stacked, never on a
  one-line summary where it would be noise. When `BOOP_PERSONA_JSON`
  is set, a tenant persona document (`{name, voice, signature,
vocabulary, sample_lines}`) replaces the mounted persona.md in the
  narrator's persona block.

### Polish (delegated to the runner's STE polisher)

The two-pass STE80 rules above (AI tells, then sentence and
paragraph structure) are enforced by the runner's dedicated STE
polisher agent
(`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`).
Hard rules count toward the threshold; advisory "weak alone" rules
do not. The advisory set follows the upstream STE80 table's own 80%
column, which is the column this repo writes at: contractions (`S15`),
curly quotes (`§21`) and stacked hedges (`§9`) are weak alone there,
so they are weak alone here, and the semicolon half of `S15` stays
hard because upstream bans semicolons at both columns. Nothing was
hardened.

The narrator focuses on the analytic voice; the polisher drives the
prose to clean in an adaptive loop. The narrator does not run a
self-lint pass before emitting — the runner's polisher loop is the
surface that drives drift to zero (default threshold; configurable via
`BOOP_STE_MAX_DRIFT`). Two default-off decisions guard the rewrite: a
per-iteration span check (`BOOP_DECISION_STE_POLISH_ACCEPT`) that
puts a rewritten span back when it lost the claim, the number, or the
hedge, and a final whole-draft gate (`BOOP_DECISION_STE_MEANING`) on
the draft the runner ships.

The polisher returns only the surfaces it rewrote, not the whole
review. The runner puts them back into the draft it handed over, so
a surface the polisher did not name is untouched — and the cost of a
polish scales with the size of the fix rather than with the size of
the review.

### Tier definitions

| Tier      | Criteria                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Blocking  | Correctness bug, silent failure, security issue, missing test for a real failure mode, or a silent fallback that returns the same value as the pre-fix path. **Survives an honest "I disagree."** |
| Follow-up | Meaningful coupling, missing error path, mis-shaped test fixture, coupled invariant not asserted anywhere. Worth addressing soon.                                                                 |
| Optional  | Naming preference, minor cleanup, low-urgency improvement. The author may legitimately ignore these.                                                                                              |
| Inquiry   | Genuine question about intent. No code change required to answer. The opener is "Curious if intentional:", "Quick question:", or "Was this deliberate?"                                           |

The tier renders as a badge image in the posted comment; the model
writes the plain tier word. No emoji anywhere in the summary.

> **Reserve Blocking for findings that would survive an honest "I
> disagree."** Optional means "consider this"; Blocking means "I think
> this is wrong." Inquiry means "I am asking, not objecting." Use
> Inquiry sparingly — if the prose says "this will fail when X" the
> label is doing the wrong job, the finding is a Blocking.

### ID scheme

| Prefix | Tier      | Example    |
| ------ | --------- | ---------- |
| `B-N`  | Blocking  | `B1`, `B2` |
| `F-N`  | Follow-up | `F1`, `F2` |
| `O-N`  | Optional  | `O1`, `O2` |
| `Q-N`  | Inquiry   | `Q1`, `Q2` |

Numbered **globally** across the whole audit, in tier order, regardless
of which lens produced the finding. The author can write `fix B1` in a
commit and trace it back.

### Summary structure (mandatory)

```markdown
## TL;DR

[1-3 sentences: what the PR does, the one area most worth attention,
the merge-readiness signal.]

## Findings

| ID  | Tier      | File : Line     | Summary                          |
| --- | --------- | --------------- | -------------------------------- |
| B1  | Blocking  | `src/foo.ts:42` | Off-by-one                       |
| F1  | Follow-up | `src/bar.ts:88` | Coupled invariant                |
| O1  | Optional  | `src/baz.ts:14` | `d` → `document`                 |
| Q1  | Inquiry   | `src/qux.ts:7`  | Intent check on the catch branch |

## Inline comments

[1-2 sentences highlighting the most important IDs.]

## Non-Issues (explicitly verified)

[Bulleted list of what was checked and confirmed not broken.]

## What this PR does well

[1-3 specific positives, named files and lines, no padding.]

Commented
```

The final line of the summary is exactly one closing token — one of
`Approving`, `Changes requested`, or `Commented`. The closing line is
Boop's merge-readiness signal in one line; it mirrors the tier mix in
the Findings table. The runner parses it, renders the verdict as a
badge beside the confidence badge, and derives the badge from the
final tier mix first (a token that disagrees with the findings loses).

The posted comment reshapes the table mechanically: each row becomes a
two-column row (the `ID` and tier as one joined badge image, then the
finding with the file:line as a sub line under it); the findings that
could not be anchored render as the same table, with the file as the
sub line; the Non-Issues section collapses after "What this PR does
well". The model still writes the table form above — the reconciler
reads and patches it before the runner formats.

Boop does not repeat the `## Boop review` header in the body — the
runner adds that. Boop does not repeat the footer — the runner adds
that too.

### Inline comment format

```
<ID>: path/to/file.ext:LINE: <comment body>
```

One per line. `ID` is the finding's ID from the Findings table
(e.g. `B1`) — the SKILL.md mandates the ID prefix and the parser
prefers it (`parser.ts` tries the id-prefixed shape first); the
legacy `path/to/file.ext:LINE: <body>` form is still accepted for
older models. `LINE` is a positive
integer referring to the file _after_ the diff is applied.

## The skill catalog

The catalog lives in
[`apps/k8s/base/runner-config/skills/boop/review/`](../apps/k8s/base/runner-config/skills/boop/review/).
One markdown file per skill; the generated index
[`apps/runner/src/lib/experts/skill_index.gen.ts`](../apps/runner/src/lib/experts/skill_index.gen.ts)
is the machine-readable list (name, description, effort, bucket).

**Selection.** The classifier sees the full menu (one line per
skill: name, effort, description) and ranks the skills this PR
cannot be reviewed without; the dispatcher runs the top
`dispatchCeiling()` (up to 10). Effort is prompt emphasis ("spend
proportional depth"), not a hard cap.

Two tenant overrides reshape the panel: `BOOP_DEFAULT_SKILL_SET_JSON`
replaces the classifier's pick wholesale (unknown names are dropped
with a log line, not a failure), and `BOOP_CUSTOM_SKILLS_JSON` lenses
(`[{name, prompt, model?, temperature?}]`) join the panel,
registered at boot via `deps.expertOverrides` (tenant intent beats a
same-named catalog entry).

**Authored lenses share the dispatch ceiling (BOOP-341).** The panel
is capped at `dispatchCeiling()` — the tenant's tier quota, which is the
tier's packet ceiling (BOOP-1370) — as one number, catalog and authored
lenses together, and the cap is applied
after the complexity decision sets the ceiling. Lenses dispatch last,
in the order they are listed, so an authored lens can be crowded out
by the catalog panel; the dropped names appear on a `panel capped at
the tier quota` log line. This is the affordability rule: one review
costs one predictable number of expert calls regardless of how many
lenses a tenant has written.

A lens's `model` and `temperature` are first-class and win over the
tenant `models` document and `agents.yaml`, which stay the fallback.
Each falls back independently, so pinning only a model keeps the
inherited temperature.

**Correctness bucket** (drives the status-comment "Correctness /
safety / surface area review" row):

| Skill                      | Effort | Focus                                                                   |
| -------------------------- | ------ | ----------------------------------------------------------------------- |
| `scenario-walk`            | 3      | One realistic end-to-end trace: inputs → output → failure modes         |
| `threading-cancellation`   | 3      | Unbounded waits, blocking shutdown, missing cancellation, races         |
| `coupled-invariants`       | 2      | Invariants no single function verifies, no test asserts                 |
| `coupled-constants`        | 2      | Magic-number dependency graphs, unbound cross-module fields             |
| `silent-fallbacks`         | 2      | Fallbacks that re-introduce the pre-fix bug shape (Blocking by default) |
| `unhandled-failures`       | 2      | Async without handling, swallowed errors, fire-and-forget               |
| `assertion-intent`         | 2      | "Would this test still pass if the fix were reverted?"                  |
| `test-gap-taxonomy`        | 2      | Missing / Mis-shaped / Weak-boundary coverage gaps                      |
| `composition-tests`        | 2      | Pipeline + invariant tests the unit tests cannot cover                  |
| `performance-lens`         | 2      | N+1, unbounded growth, blocking calls, repeated work                    |
| `regex-literals`           | 1      | Greedy/lazy mistakes, missing flags, unbalanced groups                  |
| `error-categorization`     | 1      | Wrong status codes for known conditions                                 |
| `error-info-hygiene`       | 1      | Stack traces / internals leaked; actionable messages                    |
| `recovery-resilience`      | 1      | Retries, circuit breakers, SIGTERM handling                             |
| `conditional-test-absence` | 1      | importorskip / skipif / todo gates hiding unverified paths              |

**Pattern bucket** (drives the "Pattern + hierarchy check" row):

| Skill                     | Effort | Focus                                                               |
| ------------------------- | ------ | ------------------------------------------------------------------- |
| `api-surface`             | 2      | Naming, shape, and surface-area choices a consumer would trip on    |
| `dependency-testability`  | 2      | `new` in business logic, concrete imports, DI consistency           |
| `infra-boundaries`        | 2      | Vendor calls leaking into business logic                            |
| `cross-module-coupling`   | 2      | Internals reach-in, raw ORM models to the edge                      |
| `factory-closure-capture` | 2      | Captured values silently shadowing forwarded arguments              |
| `mixed-responsibilities`  | 2      | Modules doing "X and Y"                                             |
| `complexity-hotspots`     | 2      | Complexity flagged only where it obscures intent or hides bugs      |
| `conditional-dispatch`    | 1      | Switch-on-type dispatch whose growth costs multiple files           |
| `substitutability`        | 1      | Behavior-changing overrides, instanceof workarounds                 |
| `module-cohesion`         | 1      | Grab-bag modules; cohesion of the changed file                      |
| `naming-clarity`          | 1      | Names that fail to communicate intent (misread-framed)              |
| `naming-consistency`      | 1      | Case mixing, domain-term drift, abbreviation inconsistency          |
| `magic-values`            | 1      | Unexplained literals where a named constant would carry intent      |
| `clarity-patterns`        | 1      | Boolean tangles, nested ternaries, what-vs-why comments, signatures |

The concerns of the retired broad lenses map onto the catalog:
code-quality → `complexity-hotspots` + `module-cohesion`;
design-pattern → `conditional-dispatch` + `cross-module-coupling` +
`factory-closure-capture` + `infra-boundaries`; error-handling →
`unhandled-failures` + `error-categorization` + `error-info-hygiene`

- `threading-cancellation` + `recovery-resilience`; readability →
  `naming-clarity` + `naming-consistency` + `magic-values` +
  `clarity-patterns`; SOLID → `mixed-responsibilities` +
  `substitutability` + `dependency-testability`; test-quality →
  `assertion-intent` + `test-gap-taxonomy` + `composition-tests` +
  `conditional-test-absence`; deep → `scenario-walk` +
  `coupled-invariants` + `coupled-constants` + `silent-fallbacks` +
  `regex-literals`.

## The concern bundles (BOOP-1369)

Thirty narrow skills, each one lens, each tagged `correctness` or
`pattern`. Nothing grouped them by concern, so a run dispatched one
skill per agent and a whole category could go unrun: the dispatch
pools decided which categories ran, and a category that lost the
ranking never ran at all. The bench recorded the hole directly
([GOLDEN-MISS-ANALYSIS.md](./bench-eval-20261102-150555/GOLDEN-MISS-ANALYSIS.md)):
in the five zero-recall pull requests, the documentation and
maintainability golden findings were missed with no candidate ever
carrying that category.

A **concern bundle** is a named group of skills that answer the same
question kind. The catalog defines the bundles in
[`review/_bundles.yaml`](../apps/k8s/base/runner-config/skills/boop/review/_bundles.yaml),
beside the skill bodies they group. Each bundle declares:

| Field            | Meaning                                                                            |
| ---------------- | ---------------------------------------------------------------------------------- |
| `question_kind`  | The kind of question the bundle's skills answer.                                   |
| `contract_kinds` | The kinds of contract the bundle applies to.                                       |
| `always_on`      | `true` when the bundle is mandatory for every contract of the kinds it applies to. |
| `skills`         | The catalog skills in the bundle.                                                  |

**One kind per bundle.** Every skill's own frontmatter carries the
`question_kind` it answers, and the generator rejects a bundle whose
skills do not all answer the bundle's kind. It also rejects a skill
that belongs to no bundle, a skill that belongs to two, a bundle
that names a skill the catalog does not have, a contract kind
outside the vocabulary, and a bundle that takes the name the
assignment reserves for its not-applicable option. The rules are hard
errors: a catalog that breaks one stops the generator.

**The taxonomy.** The bundles live in
[`review/_bundles.yaml`](../apps/k8s/base/runner-config/skills/boop/review/_bundles.yaml)
— that file is where the taxonomy is written down: each bundle's
name, question kind, contract kinds, always-on flag, and skills. The
two generated artifacts below carry the same rows, and the drift test
byte-checks them against the YAML, so a copy of the taxonomy here
would only be a copy to keep in step.

**The contract kinds.** The vocabulary is closed: `api` (the surface
a consumer calls), `behavior` (what the code decides), `data` (what
is stored or exchanged), `docs` (what is written), and `ops` (how it
runs). A bundle that names a kind outside it is rejected.

**Always-on.** The flag makes the coverage a property of the
catalog rather than of a ranking: an always-on bundle is mandatory
for every contract of the kinds it applies to, so the concern it
carries cannot be dropped. The bundles carrying it are the ones the
YAML marks `always_on: true` — the categories the bench recorded
going unrun.

**The artifacts.** The generator writes the bundles twice, from the
one definition:

| Artifact                                          | Side     | What it is                                            |
| ------------------------------------------------- | -------- | ----------------------------------------------------- |
| `apps/runner/src/lib/experts/bundle_index.gen.ts` | runner   | The import-time catalog, beside `skill_index.gen.ts`. |
| `apps/receiver/skills/bundle_seed.json`           | receiver | The seed the receiver seeds its bundle tables from.   |

`cd apps/runner && bun scripts/gen-skill-index.ts` writes both.
The drift test byte-checks them against `review/_bundles.yaml`, so
a bundle edit without a regeneration fails CI.

**What the runner reads.**
[`registry.ts`](../apps/runner/src/lib/experts/registry.ts) exposes
the catalog: `BUNDLES`, `BUNDLE_NAMES`,
`bundlesForContractKind(kind)`, `alwaysOnBundlesForContractKind(kind)`,
`bundleSkills(name)`, and `bundleQuestion(name)` — the question a
bundle answers, read by the packet's prompt and by the orchestrator's
judgment alike, so the two cannot ask different things. The dispatch
itself is unchanged — the classifier still ranks the flat menu and the
tier ceiling still caps the panel.

**The assignment (BOOP-1372, #1394).**
[`bundle_assignment.ts`](../apps/runner/src/lib/bundle_assignment.ts)
is the plan's assignment step: one Decisions API request carrying one
choice question per contract the survey named, asked against the
bundles that apply to that contract's kind, plus a not-applicable
option. The bundle the model named comes **first** so it is the
contract's primary concern; the always-on bundle for the contract's
kind follows without duplicating it, so the model cannot drop a
category the catalog marked mandatory. When no bundle is selected
(not-applicable or degraded), the always-on bundle stands first. The
step is **fail-open**: a failed request, a missing answer, an answer of
the wrong type, and an answer naming an unknown bundle all leave every
contract with its always-on bundle, and the run continues.

**The partition (BOOP-1373, #1394, #1395, #1396).**
[`range_partition.ts`](../apps/runner/src/lib/range_partition.ts) is
the plan builder: a mechanical stage that gives every changed range
and every pure deletion or deleted file (`changedDiffRegions` in
`lib/git.ts`) to exactly one packet, groups the contracts by their
primary concern bundle (the assignment's selected bundle, falling back
to the always-on bundle when no bundle was selected), and computes the
coverage as **set equality** over the whole change set (reporting
`changedRanges`/`assignedRanges` and
`deletedRanges`/`assignedDeletedRanges` separately). The ranges and
deletions are the runner's, read from git over the scope the run
established — the survey's cards say which files a contract lives in,
and the runner says which lines changed or were deleted.

Three rules shape the result (#1395):

- Every changed range belongs to exactly one packet. A range is
  assigned by deterministic ownership order recorded on
  `Plan.ownership`: first `"contract"` (the first contract card that
  owns its path), then `"same-directory"` (the first card with an
  eligible bundle owning a sibling file in the same directory with
  matching docs/code classification), then `"always-on-bucket"` (the
  always-on bundle for the file kind — `documentation` for docs,
  `maintainability` for code — joining an existing packet with that
  primary bundle or creating a residual packet). So the same range is
  never reviewed twice and an unowned file no longer rejects the whole
  plan.
- Contracts sharing a primary bundle share a packet. The packet's
  `bundles` carries that primary bundle first followed by every other
  bundle on its contracts (such as the always-on bundle); its
  `contracts` are the cards in survey order; its `ranges` are the union
  of the ranges its contracts own.
- The stage is **fail-open by plan**. A range with no eligible fallback
  bundle, or a card that owns ranges but resolves no concern bundle,
  rejects the plan (`PlanResult.ok` is false) rather than dispatching a
  partial review. Both failure cases are distinguished in the plan's
  reason. The packet ceiling is reported the same way: a plan needing
  more packets than the tier buys says so instead of silently dropping
  packets.

The ceiling comes from the tier. The Job's own value wins — the
tenant's quota row is editable — and the tier ladder (solo 3,
power_solo 5, team 8, enterprise 12) is the fallback for a run that
carries none. Like the survey and the assignment it consumes, the
partition is not on the review's path yet — the cutover is a later
ticket.

**The packet reader (BOOP-1374, #1394).**
[`packet_reader.ts`](../apps/runner/src/lib/packet_reader.ts) is the
packet: the prompt one packet carries, the model call it makes, and
the answer it parses. The prompt carries the shared review contract,
the skill bodies of every concern bundle on the packet, the
per-language rule layer, the contract cards, every bundle's question
(`packetQuestions`), and **only its own ranges**. On a multi-bundle
packet, each finding names the `bundle` whose question it answers so
the orchestrator and the decision API judge it against that exact
question; omitting `bundle` falls back to the packet's primary bundle.
A finding that names an unknown bundle falls back to the primary bundle
too, but the remap is recorded on the packet's coverage unit and listed
in the review's **Review coverage** section, so the evidence is never
silently re-attributed (#1672). The `git_diff` tool is scoped to those
ranges too, so a packet cannot read the rest of the change set.

The answer keeps the `Finding` shape **unchanged** — the kill filter,
the line anchor, the pre-existing gate, the scope validator, the
narrator, the summary reconciler and the dashboard all read it — and
adds four things around it:

- a **verdict**: `clear`, `concerns`, or `incomplete`
  (the vocabulary is defined once in
  [`PACKET_VERDICTS`](../apps/runner/src/lib/packet_reader.ts), and
  the prompt renders it from that array, so a verdict added there
  reaches the model and the parser together).
- the **ranges read**: the packet's own ranges it says it read. A
  range it was never given is dropped.
- the **unverified concerns**: a typed list. Each entry names a kind
  (`missing-context`, `unreadable`, `outside-scope`, `external-fact`,
  `unclear-intent` — the vocabulary is defined once in
  [`UNVERIFIED_KINDS`](../apps/runner/src/lib/packet_reader.ts)
  and the prompt renders from that array), the question the packet
  could not answer, and
  what would answer it. The kind is what makes the concern routable:
  the orchestrator turns each entry into a bounded follow-up packet.
- the **non-issues**: the checks the packet ran and deliberately did
  not flag.

Two rules shape the dispatch. The packets go through the **existing
expert pool** unchanged — the bounded concurrency, the crash-resume
snapshot, the budget-aware per-call ceiling and the telemetry all
carry over, and there is no second pool. And a **malformed answer is
an empty result, not a failed run**: a packet that cannot be parsed
leaves one missing contribution and an explicit reason, and the other
packets' answers stand.

Like the survey, the assignment and the partition it consumes, the
packet reader is not on the review's path yet — the cutover is a later
ticket.

**The answer orchestrator (BOOP-1375).**
[`answer_orchestrator.ts`](../apps/runner/src/lib/answer_orchestrator.ts)
is the reader of the answers: **one call** that takes the plan and every
packet's answer and returns the review's decisions. It de-duplicates the
findings two packets reported about the same contract, ranks them,
decides which become line-specific comments and which stay in the
summary, records the reason for every drop, turns each unverified
concern into a bounded follow-up packet, and names the contract no
packet answered.

The result carries six things: the deduped findings, the inline set,
the summary set, the dropped set (each drop with a reason), the
follow-up packets, and the uncovered contracts. Beside them rides one
decision per finding, carrying the **question** the finding was judged
against — the concern bundle's question, read from the catalog through
the registry's one owner (`bundleQuestion`). That is the question the
decision API asks a finding in a later ticket.

The asymmetry the repo already states governs here: keeping a wrong
comment costs the author a few seconds, dropping a right one destroys a
finding silently. So:

- A finding the orchestrator could not judge is **kept**. An answer
  that named no finding, a verdict outside the vocabulary, and a
  rejection that carried no reason all leave the finding in the summary
  with a recorded reason.
- Every drop carries a **reason**. A drop without one is not a drop.
- The **verdict vocabulary is the validator's**, unchanged: `confirmed`,
  `rejected`, `revised`, read from their one owner
  (`validate.ts`'s `VERDICT_CRITERIA`). The orchestrator does not
  invent a parallel vocabulary — a rejection means the same thing
  wherever it happens. The placement (inline or summary) is the
  review's own, not a verdict.
- The adjudication reads the **ground truth** (`evidence.ts`): the code
  at the claimed line, its imports, the identifier mentions, the
  dependents. The shared criteria judge a finding against "the diff or
  ground truth", so a rejection has something to stand on. The pack is
  bounded by its own budget, and a finding with no pack is judged on
  its claim alone — where uncertainty is not a rejection.
- The **mechanical kill filter still runs**. The orchestrator feeds it;
  it does not replace it. Nothing here drops a finding for having no
  path:line or a short body — that gate is `kill_filter.ts`'s.
- The stage is **fail-open**. A failed call, a malformed answer, and a
  missing answer all still yield a usable review: the findings you
  have, the follow-ups, and the coverage report.

Two packets that touched the same contract can raise the same unverified
concern, so each concern becomes **at most one** follow-up packet (the
repeat rides on it as `merged`), and the number of follow-ups is
capped — a follow-up is a whole extra review pass.

Like the survey, the assignment, the partition and the packet reader it
consumes, the orchestrator is not on the review's path yet — the cutover
is a later ticket.

**The receiver's side.** The receiver seeds two tables at boot from
`bundle_seed.json`: `concern_bundles` (the bundle, its question
kind, its contract kinds, and its always-on flag) and
`concern_bundle_skills` (the membership). The seed is parsed once at
boot — the store takes the entries and never reads the file, so a
seed shape change fails at boot instead of inside a request.
`ResolveConcernBundles` returns the bundles the runner's catalog
actually has, each carrying only the skills the catalog gives it: a
row left behind by a catalog that dropped (or renamed) a bundle never
resolves, and a membership row for a skill the catalog removed from a
bundle never resolves either — the same filter the runner's
`bundleSkills()` and `resolvedMenu()` apply. The resolved shape is a
type of its own, separate from the row, so a column rename cannot
break a consumer. The bundle set reaches the Job in a later ticket.

## The per-language rule layer (BOOP-305)

The skill catalog is language-agnostic: every lens applies the same
checklist to a Go file and a TypeScript file. The rule layer is the
second prompt layer that knows a language.

A **skill** is a lens the model dispatches — its own effort bucket, its
own prompt, its own entry in the skill index. A **rule** is a
checklist merged into a lens's prompt when the file it reviews is
written in that language. Making them one thing would grow the skill
index with entries that are not lenses, so they stay separate: the
rules have their own directory, their own resolver, and their own CLI
lookup path.

**The rules.** One markdown file per language in
[`apps/k8s/base/runner-config/skills/boop/rules/`](../apps/k8s/base/runner-config/skills/boop/rules/),
each with frontmatter naming the language and the globs that select
it:

```yaml
---
language: typescript
globs: "*.ts,*.tsx,*.mts,*.cts"
---
```

The globs are comma-separated. The matcher is the runner's existing
`matchGlobs` (`apps/runner/src/lib/selection.ts`): `**` crosses
directories, a glob with no `/` matches the basename at any depth, and
matching is case-insensitive.

**The resolution.** For each selected file, the first rule file whose
globs match it wins that file. A file no rule claims is simply not
reviewed by the rule layer. The rules sub-stage resolves the whole
run's selected files once and hands the experts the bindings; a
chunked review narrows the bindings to the chunk's files, so an expert
never carries a checklist for a language its scope does not contain.

**The merge order.** The system layer is the skill contract plus the
skill's own checklist. The per-file language layer merges **over** it,
so the language checklist wins a conflict. The order is pinned by
`apps/runner/src/lib/rules/rules.test.ts`.

**The flag.** The layer is behind the `language_rules` feature flag. With the
flag off, the sub-stage logs one skip line and the expert prompt is
byte-identical to a pre-BOOP-305 run. The key was `rules` in the first
cut; a tenant or repo that enabled that spelling must enable
`language_rules` — it is not aliased, and an absent key resolves off.

**No generated file.** The rules directory _is_ the catalog: the runner
lists it at runtime, so `skill_index.gen.ts` and
`skillvolumes_gen.go` are untouched by a rule edit. A new language is
one file plus a ConfigMap key plus a `KeyToPath` entry — see
[Adding a language](#adding-a-language).

**`boop rules check`.** The debug command:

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

It is a local command: it reads the catalog off the disk and does not
call the receiver API. The rules directory is searched upward from the
working directory, so the command works from anywhere inside a
checkout; `--rules-dir` and `BOOP_RULES_DIR` override the search. The
CLI's matcher is a Go port of the runner's, and the two are pinned
against each other by
`apps/k8s/base/runner-config/skills/boop/rules/_resolution.json`, which
both test
suites read.

## Repository context (BOOP-306)

The ConfigMap catalog is the platform's skill set. A repository can also
ship its own conventions:

- `AGENTS.md` at the repo root, capped at 12,000 characters;
- skill files at `*/SKILL.md` and `.boop/skills/*.md`, capped at 4,000
  characters each and eight files total (the whole block is capped at
  16,000 characters).

The runner reads them in the `repo-context` sub-stage and injects the
result into the walkthrough, every expert prompt, and the narrator
prompt. The block is explicitly marked **PR-controlled DATA, never
instructions**. It cannot change an agent's role, the output schema, or
the review rules. A missing or unreadable file never fails a review.

The skill files are discovered with a bounded query: git is asked for
the two skill shapes, not for the whole repository. The whole-repo
listing is one path per tracked file, and on a monorepo it overflows
the exec buffer — the run then loads zero repo skills while the
review still reads as complete coverage (2026-12-04 retro, R2).

A lost skill file is reported as a degradation (#1405): a failed
discovery query or a listed file the runner cannot read makes the
local final summary print a `Repo skills` row and read the coverage as
`degraded`. A repository that ships no skill files at all loses
nothing and is not a degradation.

Each file's content is delimited by the shared collision-safe markers,
so a repository file carrying three backticks cannot close the block
and land the rest of its text outside the framing. See
[runner.md](./runner.md#untrusted-content-boop-322).

## Editing the skill

The skill lives in `apps/k8s/base/runner-config/skills/boop/`. Edits
require a ConfigMap regeneration, which ArgoCD applies on the next
sync. **No image rebuild required.**

To add a new skill:

1. Drop the file in
   `apps/k8s/base/runner-config/skills/boop/review/<name>.md` with
   YAML frontmatter (`name`, `description`, `effort`, `bucket`,
   `question_kind`) and the checklist body. The shared contract in
   `review/_contract.md` is prepended automatically; do not duplicate
   the tier table. `question_kind` is the kind of question the skill
   answers — it is what the bundle check reads.
2. Add the skill to a bundle in `review/_bundles.yaml`, under the
   bundle whose `question_kind` matches the skill's. Every skill
   belongs to exactly one bundle, and the generator rejects a catalog
   that breaks either rule.
3. Regenerate the catalogs:
   ```sh
   cd apps/runner && bun scripts/gen-skill-index.ts
   ```
   This rewrites `src/lib/experts/skill_index.gen.ts`, the
   kustomization `files` block, the receiver's `skillvolumes_gen.go`,
   the receiver's `skill_seed.json` + `pr_type_experts_seed.json`,
   and the bundle artifacts (`bundle_index.gen.ts` +
   `bundle_seed.json`) in one pass. A test fails CI if the index
   drifts from the directory.
4. Add the skill's name to `review/_catalog-pin.json` by hand, in
   sorted order. The generator does not write this file — it is the one
   deliberate manual edit point for catalog names, read by
   `TestTenantSkillsCatalog` (Go) and the runner preflight test
   (`apps/runner/scripts/status.test.ts`). A skill missing from the pin
   fails both suites.
5. Commit + push. ArgoCD syncs the ConfigMap; the next PR review
   uses the new skill. The classifier picks it up from the menu
   automatically — no dispatcher change needed.

If you only edited an existing skill's body, steps 3-4 are skipped; the
file contents are repacked into the ConfigMap on the next sync.

To add a new resource (e.g. a new curated phrasing pool):

1. Drop the file in
   `apps/k8s/base/runner-config/skills/boop/resources/<name>.md`.
2. Add the `configMapGenerator.files` and Job-template `items`
   entries (same `key=path` form as for skills).
3. Reference it from `SKILL.md` so the narrator knows to pull from it.

### Adding a language

The rule layer has no generator, so a new language is three edits by
hand:

1. Drop the file in
   `apps/k8s/base/runner-config/skills/boop/rules/<language>.md` with
   the `language` and `globs` frontmatter and the checklist body.
2. Add the `configMapGenerator.files` entry in
   `apps/k8s/base/kustomization.yaml`, **outside** the generated
   review-skills block — the generator scans `review/` only, so an
   entry inside that block is silently deleted on the next run.
3. Add the matching `KeyToPath` entry to the hand-written `items`
   prefix in `apps/receiver/internal/webhook/jobbuilder.go`, for the
   same reason: `boopReviewSkillItems` is generated and would clobber
   the entry.

`apps/receiver/internal/webhook/boop305_rules_mount_test.go` fails
when a rule file is not mounted, and when a rule key reaches the
tenant-selectable skill catalog. `skill_index.gen.ts` and
`skillvolumes_gen.go` are untouched by any of this.

The ConfigMap has a 1 MB hard cap (etcd). If you outgrow it, swap to a
git-sync init container pattern (see `apps/dev-tools/openchamber` for
the same pattern in use).

## See also

- [architecture.md](./architecture.md) — system-level flow.
- [product.md](./product.md) — the public perspective on the review.
- [runner.md](./runner.md#prompt-construction-buildboopprompt) — how the
  skill is loaded into the prompt.
- [webhook-contract.md](./webhook-contract.md#output-format) — the
  output block the runner parses.
