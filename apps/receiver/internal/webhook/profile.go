package webhook

import (
	"context"
	"errors"
	"fmt"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The runner profile resolution (BOOP-538, ADR-WORKFLOW-B-03).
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

// resolveProfile reads the profile the Job is built for. An empty name
// is the review profile: today every Job the receiver creates is a
// review.
func (h *Handler) resolveProfile(ctx context.Context, name string) (store.Profile, error) {
	if name == "" {
		name = store.ProfileReview
	}
	if h.store == nil {
		// A receiver without a store cannot read a profile. The
		// review profile reproduces today's behaviour exactly, so
		// the built-in copy is the answer rather than a refusal:
		// the legacy path has no store at all.
		return store.Profile{
			Name:               store.ProfileReview,
			TokenPermissions:   "full",
			RepositoryScope:    "full",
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
