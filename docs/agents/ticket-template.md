# Ticket template

Fill-in guide for a Kaneo BOOP ticket. Write the result to a file
and pass it with `kaneo task create … -F <file>`. Bracketed text is
guidance — replace it, do not ship it. Delete a section when it
adds nothing; every section you keep must earn its place.

Full rules: [ticket-discipline.md](./ticket-discipline.md).

---

## Title

`<surface> — <observable outcome>`

- Scope prefix when it helps (`runner —`, `infra —`, `[Tier N]` for
  the competitive backlog); omit it for repo-wide work.
- State the outcome, not the task list.

```sh
kaneo task create "<title>" -p BOOP --priority medium -F ticket.md
```

## Description body

```markdown
## What and why

<!-- 2–3 sentences. The behavior change and what it fixes or unlocks.
     Name real files and symbols — this is the reader's entry point
     into the code. If the change crosses a surface boundary, say
     which side owns what. -->

## Why it matters

<!-- Only when there is evidence: the incident, retro, review round,
     or competitor gap that motivates the work, with its citation
     (PR #, retro filename, ticket id). Delete this section for
     self-evident work. -->

## Exit criterion

<!-- The observable state that gates "done", checkable without asking.
     1. The behavior or state, in the user's or operator's terms.
     2. The surfaces it lands on.
     3. The validation that proves it — taken from the
        change-discipline validation matrix, naming the actual
        commands or test files. "Done when implemented" is not an
        exit criterion. -->

## Surfaces

<!-- Bullet list of files or components, from the surfaces table in
     the root AGENTS.md. Both sides of any cross-surface contract
     (Job env var, OpenAPI schema, cookie, review header) appear
     here or the ticket is not ready. Generated files and migrations
     count as surfaces. -->

## Source

<!-- Where the ticket came from — never blank.
     e.g. "BOOP-438 review rounds 3 (F1) on qubitquilt/boop#480"
     or "CodeRabbit 9.2 (C1)" or "maintainer, 2026-10-16". -->
```

## After creation

```sh
kaneo task view BOOP-<N>   # body rendered? GitHub mirror appeared?
```

- Verify the body rendered and the mirror landed. Fix the ticket, not
  the next reader's assumptions.
- Parent it under the epic if it belongs to a backlog (BOOP-296 and
  its tiers); standalone tickets stay unparented.
- Move status only when work starts: `to-do → in-progress → in-review → done`.

## Before writing, check

- [ ] `kaneo search` and `kaneo task list -p BOOP --open` found no duplicate.
- [ ] One exit criterion, one PR when possible — if this needs a
      build order, it is probably two tickets.
- [ ] Any product decision inside is already settled with the
      maintainer; the ticket records the call, not the debate.
- [ ] The exit criterion names validation from the change-discipline
      matrix for every surface listed.
