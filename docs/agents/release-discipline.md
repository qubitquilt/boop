# BoopPr Release Discipline

What happens _after_ merge: getting the change to the cluster,
closing the ticket honestly, and turning what the work surfaced
into follow-ups. The mechanics of building and deploying are in
[deployment.md](../deployment.md) and [operations.md](../operations.md);
this doc covers the closeout ritual around them.

## The closeout checklist

In order, after the PR merges:

### 1. The image actually lands — at release time, not merge time

A source merge alone does not deploy. CI builds the image
(each surface's build workflow — `build-receiver.yaml`,
`build-runner.yaml`, `build-cli.yaml`, `build-web-admin.yaml`,
`build-web-tenant.yaml`, `build-web-site.yaml`)
and publishes `main` tags; the digest sync no-ops. Production
moves only when a unified release ships the batch: one
`release.yaml` dispatch builds all six surfaces at one version,
publishes the GitHub release, and dispatches the digest sync
whose PR moves the pins ArgoCD rolls on. The change is **not
live** until that release completes and ArgoCD syncs. Procedure:
[release-runbook.md](../release-runbook.md). Mechanics:
[deployment.md](../deployment.md).

- Changes under `apps/k8s/overlays/pugquilt/` route to
  `@qubit-quilt-agent` through CODEOWNERS — they land through
  their own PR, never riding along with source changes.
- The `pugquilt` cluster is live. Post-merge verification is
  read-only inspection unless the runbook says otherwise.

### 2. Post-merge cluster verification

The receiver reads env once at boot, so a merged secret or env
change needs a rollout before it exists:

```sh
kubectl get deploy boop-receiver -n dev-tools -o json \
  | jq -r '.spec.template.spec.containers[0].env[].name'
kubectl logs deploy/boop-receiver -n dev-tools --tail=200 | grep -i <feature>
```

The receiver logs a named line at boot for most features. If the
line is absent, the feature did not boot, regardless of what the
manifest says. Anything auth-, secret-, or route-related needs this
step; the manifest renders never prove it. This is the
"post-merge — the receiver applies migrations and reads env at
boot" caveat the PR validation report defers.

### 3. The ticket status tells the truth

- `Done` when the exit criterion — including its validation —
  actually ran on the merged result, not when the PR merged.
  For image-affecting changes, that means **after** step 2.
- `Closes #NNN` closes the issue when the PR merges, and closing
  the issue moves the board Status to `Done` on its own.
- A ticket that merged with validation deferred says so — a
  comment on the ticket, or the exit criterion is a lie.

### 4. Follow-ups become tickets

A review, retro, or the merged work itself surfaces follow-ups;
each gets its own ticket with this work as its Source — never a
checklist appended to a ticket already in review:

- Declined findings from the PR's review rounds that remain worth
  taking (recorded in the commit body as "Declined, with
  reasons" — revisit only with new information).
- Nudges the change made real: a new surface, a renamed contract,
  a doc that needs the same update next time.
- The "stranded X after Y" class of designed consequences —
  document the exit, ticket the cleanup if it ever pays.

The precedent is BOOP-179: a closeout ledger ticket that
consolidated a wave's follow-ups. Use that shape when a whole
wave of work closes at once — one ticket gathering the stragglers
with each item's source cited, not one ticket per trivia.

### 5. The docs still say what the code does

`docs/receiver.md`, `docs/runner.md`, and `docs/secrets.md`
describe what the code does; when a merge changed their truth
and the PR did not update them, the closeout fixes it — same
commit as the knowledge, or a fast docs PR right behind the
merge. The development.md change-impact map moves with any
boundary that moved.

## What closeout does not include

- No per-merge deployment, and no release ceremony for
  docs-only or manifest-render changes by themselves: source
  merges publish `main` image tags only. Production moves via
  the unified release ([release-runbook.md](../release-runbook.md)),
  and this closeout's verification (step 2) applies after that
  release lands, not at merge time.
- No per-PR version bumps or changelogs. One changelog entry
  per unified release is authored at release time from the
  shipped batch (runbook step 3); a PR contributes its summary
  to that draft, not its own release notes.
- No re-running the PR's validation on main — CI covers the
  builds; only the steps CI cannot do (step 2) are the closeout's.
