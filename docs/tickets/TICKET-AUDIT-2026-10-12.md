# Ticket audit — 2026-10-12

Full review of every ticket in `docs/tickets/` as of 2026-10-12
(through BOOP-406 then; the directory has since grown — the
auto-fix and artifacts waves below, and this audit's own follow-ups).
Source of truth for landed/open state is `docs/tickets/README.md`;
this log records where the ticket files, the README, and each other
disagree, and everything the tickets themselves leave open.

## Method

Every one of the 162 ticket files present at audit time (counted,
not estimated) was read.
Status was taken from four in-file signals — a `✓ landed` title
marker, a `> **Landed …**` header blockquote (222, 305), a
`## Status` / `## Shipped as` section, or the absence of all three —
then cross-checked against the README's Status and stack-order
sections. Exit criteria were checked for a recorded verification
("✓ verified", an acceptance-status section), not assumed from a
landed marker.

A second verification pass the same day re-checked every
load-bearing claim against the repo — git history included, not just
the README — and corrected this log in place. The corrections are
listed in [Verification pass](#verification-pass--second-review-same-day).

Lesson from that pass, applied again while executing the follow-ups:
**the README is not a landing record — git is.** Three "open" states
in this log were README snapshots contradicted by merge commits
(BOOP-397, the 335–338 set, the 357–362 and 363–367 waves). Anything
this log calls open is open only until someone greps `git log`.

## Per-wave state

| Wave | Tickets | README says | Ticket files say | Gaps |
|---|---|---|---|---|
| Runner core | 200–203 | Landed | Landed + verified | 202's "TBD ticket" (retry-budget contract) never drafted |
| Tenant foundation | 210–216 | Landed | Only 216 has a Status section | No in-file status; exit criteria unrecorded |
| Artifacts + tier | 220–231 | Landed | 220/221/230/231 have Status; 222 header-only | 222d JSONL wire format deferred, no ticket |
| Routing / OAuth / RBAC / pricing | 240–260 | Landed | None have Status sections | No in-file status; 260's "validate against real usage" open |
| UI data + API | 270–292 | Landed (incl. 275/276 at line 153) | Only 289 has a Status section (a provenance note, not a landing record) | README stack-order omits ★ on 275/276 |
| 306–316 (OpenRouter) | 306–316 | Landed | No Status sections in files | 310 has an unresolved either/or in scope; 305 closed |
| 317–334 (retro findings) | 317–334 | Future / open (317 landed with the PR-entity wave) | Open plan files | 318's implementation is not in the tree (its ticket file and audit prose rode the PR #233 squash); 319–334 genuinely open |
| 335–338 (auth set) | 335–338 | Future (stale) | Open plan files | **All four landed 2026-10-09** (`7175bf6`, `dfa5d4d`); README still lists them as future (G5) |
| 341–345 (Decisions API) | 341–345 | Landed | `LANDED` + `Shipped as` + verified | In-file consistent; the README Future list still lists them as open (G3-7); 345 title says six, scope lists seven |
| 346–356 (retrospective) | 346–356 | "Landed (unvalidated rubric)" | Open plan files; 346 has an explicit "unmeasured" acceptance-status | **Rubric gate never run**; sampler ships disabled |
| 357–362 (CodeGraph) | 357–362 | "Implemented, awaiting review" (feat/codegraph-context) **and** listed under Future | All six carry `Status: shipped` sections with verification tables | **Landed via PR #367** (`9760cd5`); README states both "future" and "awaiting review"; its landing paragraph still uses the wave's pre-renumber numbers 346–351 (G3-7) |
| 363–367 (signup gate) | 363–367 | Implemented, awaiting review (brave-toucan) | Open plan files | **Landed via PR #377** (`06dc000`); README bullet stale |
| 368–374 (recovery) | 368–374 | Future | Open plan files | **Numbering collision with PR-entity wave** (below); renumbered to 368/369/422–425/426 by BOOP-427 (PR #411) |
| 370–382 (PR entity) | 370–382 | Landed (PR #380) | Open plan files; no Status | 376's live-PR smoke test not recorded; 379's Storybook item never landed (recorded in commit) |
| 383–395 (ops visibility) | 383–395 | Landed (squashed wave) | Open plan files | No in-file status; 394/395 decisions recorded only in README |
| 396–406 (CI) | 396–406 | Partially implemented | No Status sections | See CI closeout gaps below; 397 landed mid-audit (G7) |
| 407–414 (auto-fix) | 407–414 | Landed (PR #396, `jammy-walrus`) | Plan files, no in-file status | Landed after this audit — the wave whose numbers forced the recovery renumber above; itself renumbered twice before landing |
| 415–416 (artifacts) | 415–416 | Open (filed from the auto-fix dogfood) | Plan files, no in-file status | Landed after this audit; they cite the recovery artifact audit, now BOOP-423 |

## Gap log (everything not done)

### G1 — Ticket-number collision: BOOP-371 → BOOP-374 exist twice

`BOOP-371/372/373/374` each have **two different ticket files** — the
2026-10-11 recovery-wave tickets and the landed PR-entity wave
tickets:

- `BOOP-371-runner-zero-expert-placeholder-review.md` vs `BOOP-371-store-pr-findings-summaries.md`
- `BOOP-372-artifacts-response-bytes-and-missing-objects.md` vs `BOOP-372-store-run-pr-link.md`
- `BOOP-373-runner-stdout-truncation.md` vs `BOOP-373-receiver-pr-detail-endpoint.md`
- `BOOP-374-github-app-reactions-permission.md` vs `BOOP-374-runner-receiver-finding-state.md`

The recovery wave is 368–374, and the collision is five numbers wide,
not four: its **BOOP-370** (admin resume returns before provisioning
— async pass; review #377 O1) has **no file at all**. It exists only
as a Future-list line in the README, and the number is taken by the
landed PR-entity ticket.

The PR-entity numbers are landed (PR #380), so the recovery wave must
move. **Executed 2026-10-13 as PR #411** (ticket **BOOP-427**):
371–374 → 422–425, and the fileless 370 drafted as BOOP-426. The
audit's first target was 407–410; before the renumber could land,
another wave took 407–414 — which is why the numbering block under
Conventions now exists and why this one waited for a claim.

### G2 — Landed tickets carry no in-file status or verification

**103** tickets the README marks landed or implemented carry no
in-file landing record at all — no `## Status` / `## Shipped as`
section, no header blockquote — counted on the verification pass
plus four more (317, 325, 326, 328) surfaced when the Future-list
reconciliation itself reclassified them as landed:
210–215, 240, 241, 250, 251, 260, 270–292 except 289, 306–316,
346–356, 363–367, 370–382, 383–395, 396–403, 339 (landed
Oct 9, `7d76168`, missing from the original list), and 317/325/326/
328. The original draft said "roughly 60" and its range list was
wrong in both directions (it counted 404–406, which are gated, not
landed, and missed 339).

The landing-recording set is also larger than first stated. It is
200–203, 216, 220–222 (222 via a header blockquote), 230–231,
341–345, **and 357–362** — whose six `Status: shipped` sections carry
verification tables the original pass missed. 289 has a Status
section, but it records provenance, not a landing. A reader still
cannot tell landed from open without the README. Drafted as
**BOOP-428**.

### G3 — README internal inconsistencies

Verified by grep, 2026-10-12:

1. **Line 376–377:** stack-order lists `BOOP-275` / `BOOP-276`
   without `★`, but line 153 marks both Landed.
2. **Line 303:** "BOOP-341..340" — a typo; the Decisions API wave is
   341 → 345.
3. **Line 928:** "Untouched by design: 402–406" — stale; the later
   paragraph records 402 and 403 as implemented.
4. **Line 1108:** BOOP-405 "needs 390 verified" — old draft number;
   means BOOP-403.
5. `CI-AUDIT-2026-10-12.md` still refers to tickets by the pre-renumber
   draft numbers (375/377/378) in prose while the ticket list uses 396–406.
6. The Future list (line ~474) still carries `BOOP-325/326/328` and
   `BOOP-336–338` as future, while line 153 records 325/326/328 as
   landed and BOOP-279 landed the OIDC admin SSO that 337/338 planned
   to build. Drafted as **BOOP-428** (docs) and **BOOP-430**
   (the 335–338 set itself).
7. Found on the verification pass (same day, grep-verified):
   - The Future list is staler than item 6 alone: it also carries
     `BOOP-305` (closed in-file, superseded by 307), `BOOP-339`
     (landed Oct 9), `BOOP-341–345` (landed), `BOOP-346–356` (landed,
     unvalidated rubric), and `BOOP-357–362` (implemented, awaiting
     review). The whole list needs reconciliation, not two entries.
   - Line ~267: "336–341 are the CodeGraph capability wave" — the
     CodeGraph wave is 357–362; the sentence predates both renumbers.
   - Conventions, line ~1147: "(306→316 landed; the rest are still
     future)" — 341–356, 363–367, 370–382 and 383–395 have landed or
     implemented since.
   - Lines ~1332–1340: the CodeGraph landing paragraph still uses the
     wave's pre-renumber numbers ("BOOP-357 → 351"; "346 (binary pin)
     gates everything; 347 … gates 348/349/350") — 346–351 now name
     the landed retrospective wave.
   - Line ~927: "Not started: 397" — stale as of 14:14 PT; PR #397
     merged (G7).

### G4 — The retrospective rubric is unvalidated (BOOP-346)

BOOP-346's acceptance-status section records all four exit criteria
as **unmeasured** — no `OPENROUTER_API_KEY`, no corpus in the
implementing environment. The README agrees ("Landed (unvalidated
rubric)"). BOOP-356's rollout order steps on this gate, and the
sampler ships disabled. The closing command exists but was never
run. Drafted as **BOOP-429**.

### G5 — The 335–338 auth set vs the landed BOOP-279 [corrected: the set landed]

The original G5 read the README's Future list and concluded the set
was open, drafted against a 279 that had landed differently, and
needing a close/supersede decision. **Git disproved the premise**:
the set landed on 2026-10-09 —

- `7175bf6` — BOOP-337 + 336: admin sign-in over GitHub OAuth and
  the one static tenant callback. Its message records the decision
  the audit thought was pending: 279's OIDC admin login never
  worked (`github.com` is not an OIDC issuer; the route 503'd from
  day one), so 337 replaced it and removed the OIDC client, the
  nonce cookie, the `BOOP_ADMIN_OIDC_*` env block, and go-oidc.
- `dfa5d4d` — BOOP-335 + 338: the callback URLs recorded in docs
  and the OIDC seeding story retired.
- Fix-ups `c71dd9c` (admin callback landing on the tenant callback)
  and `358b5c1` (permission-claim correction), both 2026-10-09.

What remains open is bookkeeping, not a decision: the README's
Future list still carries all four as future, its phase-11 bullet
still describes 279 as the live OIDC design, and the ticket files
carry no status. `docs/agents/change-discipline.md` still cited the
deleted `adminOIDCAPI` idiom (fixed alongside BOOP-428). Drafted as
**BOOP-430** — now a record-and-reconcile ticket, not a
decision-gated one.

### G6 — Named deferrals with no ticket

- BOOP-202: "TBD ticket: pin the retry budget + backoff formula."
- BOOP-222d: JSONL append-shaped wire format "left for a follow-up."
- BOOP-275e / 285c / 287d: Stripe is a stub; "the real integration
  lands in a follow-up ticket" — none drafted.
- BOOP-289j (refresh-on-use itself is 289c): receiver
  `/auth/tenant/<slug>/refresh` endpoint named in the CLI ticket,
  defined in no other ticket.
- BOOP-292d/i: `PR_TYPE_EXPERTS` stays a Go map pending "a future
  ticket"; custom lenses v2 "future ticket (post-stack)".
- BOOP-241e / 288: `/webhook/legacy` cutover — "a follow-up ticket
  drops it" — none drafted.
- BOOP-287's `feature_flags` runner-read contract rides BOOP-311/316
  conventions but the table's migration v18 is listed in Files with
  no owning sub-ticket.

Drafted as **BOOP-431** (contracts), **BOOP-432** (Stripe), **BOOP-433**
(legacy cutover).

### G7 — CI wave closeout (396 → 406)

Per the README as of its last update, corrected against git where
they disagree (2026-10-12):

- **BOOP-397 — landed mid-audit** [corrected on verification]:
  PR #397 (commit `8ed3e5f`) merged 14:14 PT with concurrency groups
  on all twelve workflows and the Playwright apt cache. Outstanding
  is what the merge cannot self-report: the e2e wall-clock −30s
  measurement and the cancelled-run observation.
- **BOOP-399 — two acceptance items outstanding:** mark `checks` a
  required status check (repo settings), and the
  deliberately-broken-lint verification on a web PR after merge.
- **BOOP-396/402/403 — implemented but exit criteria unverified**
  (queue-wait < 120s, builder ready < 3s, GHA usage < 1 GiB).
- **BOOP-404 — gated** on 402+403 (only the `buildkitd.toml`
  placeholder is in).
- **BOOP-405 — gated** on three clean cache-usage days *after* 403
  is verified.
- **BOOP-406 — gated** on 399 merged.

Drafted as **BOOP-434** (closeout ledger).

### G8 — Smaller open items recorded in tickets (no action drafted)

Listed so they are not re-chased; most belong to open tickets
already tracked in the Future list:

- BOOP-310 scope has an unresolved either/or (delete vs implement
  the encoder cache).
- BOOP-317 item 2 (`anchor_context_sha`) optional/second commit.
- BOOP-325 scope item 1 and BOOP-328 scope item 2 leave
  implementation choices open (both tickets landed per README, so
  the landed deltas in-file win where present).
- BOOP-369 / 408 / 409 recovery tickets carry unpinned mechanisms —
  409 gates 407's root-cause step (renumbered from 372/373/371 by
  BOOP-427).
- BOOP-345 title says six decisions, scope itemizes seven entries.
- BOOP-425 (reactions; renumbered from 374) may be a deliberately
  withheld permission — decision before code.
- BOOP-384's artifact-download button waits on BOOP-378 (landed per
  README; UI state unverified).
- PR/ticket numbering is offset in the CI wave (PR #386 = BOOP-401,
  PR #388 = BOOP-399) — documented in README, no action.

## Threads across the log

1. **Bookkeeping drift (G1, G2, G3):** landing a wave updates the
   README but not the ticket files, and renumbering leaves stale
   prose behind. One hygiene ticket (412) plus one renumber (411)
   closes the whole thread.
2. **Validation debt (G4, G7):** two gates were built and never
   measured — the retrospective rubric (346) and the CI wave's
   queue-wait / cache-usage criteria (396/402/403). Both have
   commands written down; neither was run. BOOP-429 and BOOP-434
   run them.
3. **Superseded plans left open (G5) [superseded by the correction]:**
   the audit read 335–338 as open and decision-gated; git shows the
   set landed 2026-10-09 and the decision was already made and
   executed. BOOP-430 records the landings and reconciles the
   README. The audit's lesson, now recorded in the method section:
   the README is not a landing record — git is.
4. **Deferred-with-no-ticket (G6):** seven named follow-ups across
   the landed stack never got a number. BOOP-431 / 432 / 433 give
   them one.

## Follow-up tickets drafted from this audit

- **BOOP-427** — renumber the recovery-wave tickets off the 371–374
  collision (executed 2026-10-13 as PR #411: 371–374 → 422–425,
  and the wave's fileless 370 drafted as BOOP-426)
- **BOOP-428** — ticket status/verification backfill + README reconciliation
- **BOOP-429** — run the BOOP-346 rubric gate and record the result
- **BOOP-430** — record the 335–338 landings and reconcile the README
  (supersede/close decision no longer needed: the set landed 2026-10-09)
- **BOOP-431** — the named deferred contracts (202 / 222d / 289 / 292)
- **BOOP-432** — real billing integration behind the Stripe stub (decision-gated)
- **BOOP-433** — legacy webhook cutover (241e)
- **BOOP-434** — CI wave closeout ledger (397 / 399 / 404 / 405 / 406)

## Verification pass — second review, same day

Every load-bearing claim was re-checked against the repo — git
history included, not just the README. The first pass's underlying
findings held (the 371–374 collision, the unmeasured 346 rubric with
the sampler disabled at `RETRO_SAMPLER_INTERVAL=0`, the 335–338/279
conflict, all seven G6 deferrals, the CI closeout state, and the G8
items spot-checked: 310's either/or, 317's `anchor_context_sha`,
384's button gated on 378, the PR/ticket offset PR #386 = 401 and
PR #388 = 399). What the first pass got wrong, corrected in place:

- **G2's count**: ~60 → 103 (95 on the verification pass, +4 when
  the Future-list reconciliation reclassified 317/325/326/328); the
  landing-recording set gains 357–362
  (`Status: shipped` + verification tables) and 289's provenance-only
  Status section is named; 222's header blockquote is named as the
  signal class it uses; 339 (landed Oct 9) joins the backfill set.
- **G3**: five more drift sites (item 7) — the whole Future list, the
  line-267 CodeGraph mislabel, the conventions line, the 1332–1340
  pre-renumber paragraph, and the now-stale "Not started: 397".
- **G1**: the recovery wave's BOOP-370 has no file; BOOP-427 now
  drafts it as BOOP-426.
- **G7**: BOOP-397 landed mid-audit (PR #397, merge `200a683`,
  14:14 PT). The log's "not started" was true against the README
  snapshot and false against git — the lesson recorded in the method
  section: cross-check git, not only the README.
- **G5 correction, found while executing BOOP-427 / 428**: the 335–338
  set is not open — it landed 2026-10-09 (`7175bf6`, `dfa5d4d`), the
  decision the first pass gated on was already made and executed, and
  337 *removed* 279's OIDC design. The first pass's verification pass
  wrongly "confirmed" G5 by re-reading the same README; the
  357–362/363–367 "awaiting review" rows were the same error and are
  corrected above (PR #367 / PR #377).
- **BOOP-428's CI-AUDIT number mapping** was wrong: 375/377/378
  renumber to 396/398/399 (+21), not 396/397/398 — confirmed from the
  CI-AUDIT prose itself ("Do 378 first" sits in the BOOP-399/turbo
  paragraph; "375 and 377 are one line" matches 396's `maxRunners`
  and 398's `FROM` line).
- Ticket-file count: 162, not ~140.
- **Executed:** BOOP-427 ran on 2026-10-13 as **PR #411** — 371–374
  moved to **422–425** (old-number notes prepended to each file, the
  old files removed), the fileless 370 drafted as **BOOP-426**, and
  the recovery-wave references here and in the README updated. The
  audit's first target (407–410) had been taken by the auto-fix wave
  before the renumber could land — the collision the numbering block
  under Conventions now prevents.
- **Executed:** BOOP-428 ran on 2026-10-13 — Status sections on the
  landed tickets that lacked them, the README reconciliation above,
  the CI-AUDIT number fixes, and the `change-discipline.md`
  `adminOIDCAPI` fix. During execution git disproved three more
  README states (357–362 and 363–367 landed via PR #367 / PR #377;
  335–338 landed 2026-10-09), which is the G5 correction above and
  the reason the Future list is now struck through against git rather
  than the README. The auto-fix wave (407–414, PR #396) and the
  dogfood artifacts tickets (415–416) landed after the audit; the
  per-wave table records them, and their files still carry no status
  (415–416 are open plans, 407–414 landed without an in-file marker).

Audit complete: every ticket file present at audit time was reviewed;
the verification pass corrected the first pass's miscounts and misses
above, and the Executed bullets above record what landed since.