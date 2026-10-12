# BOOP-414: auth — record the 335–338 landings and reconcile the README

## Status

Superseded from its original shape on 2026-10-12: this ticket was
drafted as a decision-gated close/supersede of an "open" set, but
git shows the set **landed on 2026-10-09** — `7175bf6` (337 + 336),
`dfa5d4d` (335 + 338), fix-ups `c71dd9c` and `358b5c1`. The decision
this ticket gated on was already made and executed by the maintainer
in those commits. What remains is the bookkeeping below, folded into
BOOP-412's README reconciliation.

**Executed 2026-10-12** alongside BOOP-412: the residual grep
(`grep -rn "BOOP_ADMIN_OIDC|adminOIDCAPI" docs/ apps/`) shows no
operator doc tells anyone to configure the retired env — the
remaining hits are the ticket files' own history, the README's
supersession note, the dated phase-11 plan, and BOOP-337's
deliberate stale-env boot warning (`oidc_stale_env_test.go`) that
tells operators to remove the leftovers. Item 4 closed; items 1–3
landed in the BOOP-412 commit.

## Original premise (kept for the record)

The audit read the 335–338 set as open, drafted against a BOOP-279
that had landed with the other design (OIDC), needing a
close/supersede decision per ticket. 337's landed commit records the
actual decision: 279's OIDC admin login never worked — `github.com`
is not an OIDC issuer, so `GET /auth/admin/login` 503'd from day one
— and 337 replaced it with the GitHub OAuth flow, deleting the OIDC
client, the nonce cookie, the `BOOP_ADMIN_OIDC_*` env block, and the
go-oidc dependency.

## Residual work (owned by BOOP-412 unless noted)

1. Status sections on 335–338 recording the landings above.
2. README: strike the four from the Future list; correct the
   phase-11 bullet's 279 description (OIDC → superseded by 337 in
   code); fix the landing paragraph that still calls the waves
   "awaiting review".
3. `docs/agents/change-discipline.md` no longer cites the deleted
   `adminOIDCAPI` idiom — done alongside BOOP-412.
4. If any operator doc still describes configuring
   `BOOP_ADMIN_OIDC_*`: `docs/secrets.md` was already corrected by
   `dfa5d4d`/`358b5c1`; a final grep for `BOOP_ADMIN_OIDC` across
   `docs/` closes it out.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G5 and its correction.
- BOOP-412 — the README reconciliation that owns the edits.
