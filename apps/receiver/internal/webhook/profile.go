package webhook

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The runner profile resolution (BOOP-538, BOOP-564, BOOP-565,
// ADR-WORKFLOW-B-03).
//
// A profile is the runner type as data. The receiver resolves one per
// Job and the profile's fields override the Job builder's defaults.
//
// The refusal is the point: an unknown profile name is refused at
// resolution, not at Job create. The receiver does not build a Job it
// cannot describe, and the failure names the profile that is missing.

// ErrUnknownProfile is the sentinel a resolution returns when the
// profile does not exist.
var ErrUnknownProfile = store.ErrUnknownProfile

// mintRetryPause is the wait between the two installation-token
// mint attempts. It is a context-aware timer, not a bare Sleep, so a
// canceled or timed-out webhook stops waiting immediately.
const mintRetryPause = 300 * time.Millisecond

// resolveProfile reads the profile the Job is built for. An empty name
// is the review profile: today every Job the receiver creates is a
// review.
func (h *Handler) resolveProfile(ctx context.Context, name string) (store.Profile, error) {
	if name == "" {
		name = store.ProfileReview
	}
	if h.store == nil {
		// A receiver without a store cannot read a profile. The
		// review profile's fields are built in rather than a refusal:
		// the legacy path has no store at all. The narrowed set
		// matches what the seeded review row carries after migration
		// v67 — the built-in copy is not a loophole around it.
		return store.Profile{
			Name: store.ProfileReview,
			TokenPermissions: map[string]string{
				"contents":      "read",
				"metadata":      "read",
				"issues":        "write",
				"pull_requests": "write",
			},
			RepositoryScope:    "repo",
			Engine:             store.EngineOpencode,
			JobDeadlineSeconds: 0,
			ResourceClass:      store.ResourceClassStandard,
		}, nil
	}
	profile, err := h.store.GetProfile(ctx, name)
	if err != nil {
		if errors.Is(err, store.ErrUnknownProfile) {
			return store.Profile{}, fmt.Errorf("%w: %q", ErrUnknownProfile, name)
		}
		return store.Profile{}, fmt.Errorf("resolve the profile %q: %w", name, err)
	}
	return profile, nil
}

// flagAutoFix is the wire key of the auto_fix feature flag (the
// runner's FLAG_AUTO_FIX in apps/runner/src/lib/flags.ts).
const flagAutoFix = "auto_fix"

// profileForFlags maps the run's resolved flag set onto the profile
// the run is dispatched under (BOOP-565; the one receiver routing
// the auto_fix flag performs — the maintainer's 2026-11-18 call). A
// run whose resolved flags carry auto_fix=true runs as
// review-autofix, whose token carries contents: write and pushes
// only to the branch the run is given. Every other flag gates
// runner behavior only, never routing.
//
// #465: auto-fix eligibility is also a tier property
// (PlanSpec.AutoFixEligible). The per-tenant flag still
// governs within an eligible tier, but an ineligible plan
// (Free) never dispatches the write profile — the run goes
// out as a plain review and the flag is stripped by the
// caller so the runner's fix stage never arms.
func profileForFlags(flags map[string]bool, autoFixEligible bool) string {
	if flags[flagAutoFix] && autoFixEligible {
		return store.ProfileReviewAutofix
	}
	return store.ProfileReview
}

// autoFixEligibleForTenant resolves the #465 tier gate for a
// tenant id. A tenant that cannot be read is not eligible:
// the conservative answer is a plain review, never the
// write profile.
func (h *Handler) autoFixEligibleForTenant(ctx context.Context, tenantID string) bool {
	if h.store == nil || tenantID == "" {
		return false
	}
	t, err := h.store.GetTenant(ctx, tenantID)
	if err != nil {
		h.logger.Warn("auto-fix eligibility lookup failed; dispatching plain review", "tenant", tenantID, "err", err)
		return false
	}
	return store.PlanSpecFor(t.Plan).AutoFixEligible
}

// installationTokenScope resolves the repository filter the Job's
// installation token is narrowed to, from the profile's repository
// scope and the run's repository:
//   - "repo": the single repository the run targets (the receiver
//     passes the bare repository name; GitHub's access-token API
//     filters on names within the installation).
//   - "full": the whole installation — the pre-BOOP-564 scope. Valid
//     data, but it is a wider credential and no shipped profile
//     declares it.
//
// Anything else is refused: the receiver does not mint a token it
// cannot describe, the same rule the scope parse applies at the token
// API.
func installationTokenScope(profile store.Profile, repo string) ([]string, error) {
	switch profile.RepositoryScope {
	case "repo":
		if repo == "" {
			return nil, fmt.Errorf("profile %q scopes the token to the run's repository, but the run has none", profile.Name)
		}
		return []string{repo}, nil
	case "full":
		return nil, nil
	default:
		return nil, fmt.Errorf("profile %q declares repository_scope %q, want repo or full", profile.Name, profile.RepositoryScope)
	}
}

// mintJobInstallationToken mints the Job's narrowed GitHub
// installation token (BOOP-564). It resolves exactly like the other
// per-Job credentials on this path: the profile's permission set and
// repository scope are the only inputs, a failed mint fails the
// submission rather than degrading the Job, and the token is minted
// at submission time — one mint per Job, never a shared or cached
// credential.
//
// The one bounded retry (BOOP-564): a transient GitHub API failure
// would otherwise cancel the run with nothing durable behind it, and
// GitHub's own redelivery policy for failed App webhooks is not a
// contract this code can lean on. The mint is idempotent and carries
// no side effects, so one short retry after a brief pause covers the
// common single-call blip; a persistent failure still fails the
// submission closed — no Job, no unauthenticated runner — and the
// run row is closed by the caller.
//
// Tests inject Handler.jobTokenMinter; a nil ghClient with a nil
// minter is a submission failure, never a silently uncredentialed
// Job.
func (h *Handler) mintJobInstallationToken(ctx context.Context, installationID int64, profile store.Profile, repo string) (string, error) {
	repositories, err := installationTokenScope(profile, repo)
	if err != nil {
		return "", err
	}
	if len(profile.TokenPermissions) == 0 {
		return "", fmt.Errorf("profile %q declares no token_permissions", profile.Name)
	}
	mint := func() (string, error) {
		if h.jobTokenMinter != nil {
			return h.jobTokenMinter(ctx, installationID, profile.TokenPermissions, repositories)
		}
		if h.ghClient == nil {
			return "", fmt.Errorf("github client not configured; refusing to build a Job without its credential")
		}
		client := h.ghClient.ClientFor(installationID)
		return client.CreateNarrowedInstallationToken(ctx, profile.TokenPermissions, repositories)
	}
	token, err := mint()
	if err == nil {
		return token, nil
	}
	h.logger.Warn("retrying the installation token mint",
		"installation", installationID, "err", err)
	// Context-aware pause: a canceled or timed-out webhook ends the
	// wait early instead of sitting out the full interval. A
	// cancellation during the pause is itself a failed mint — the
	// caller fails the submission closed. (Uncanceled requests still
	// wait the whole pause; this timer buys early cancellation, not
	// shorter waits.)
	pause := h.mintRetryPause
	if pause == 0 {
		pause = mintRetryPause
	}
	timer := time.NewTimer(pause)
	defer timer.Stop()
	select {
	case <-timer.C:
		// The timer and the context can become ready together, and
		// Go's select picks at random when both cases are ready.
		// Cancellation must win: never start a second mint for a
		// request that is already dead.
		if cerr := ctx.Err(); cerr != nil {
			return "", fmt.Errorf("mint installation token: %w", cerr)
		}
	case <-ctx.Done():
		return "", fmt.Errorf("mint installation token: %w", ctx.Err())
	}
	token, err = mint()
	if err != nil {
		return "", fmt.Errorf("mint installation token: %w", err)
	}
	return token, nil
}
