package store

// The runner profiles (BOOP-538, ADR-WORKFLOW-B-03).
//
// A profile is the runner type as data. The receiver resolves one per
// Job, and the profile's fields override the Job builder's defaults.
//
// One profile exists today, `review`, and it reproduces today's
// behaviour exactly: the full-scope installation token, the App
// private key mount, the standard deadline and the standard resource
// envelope. The credential questions are open (ADR-WORKFLOW-B-03,
// questions 2, 3 and 4), so nothing here narrows a token, removes the
// App key mount, or splits autofix into its own profile.
//
// The profile's name is the facet the run identity hashes (BOOP-522),
// so a Job's name and its run's profile agree by construction.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
)

// ErrUnknownProfile is the sentinel a profile lookup returns when no
// profile carries the name.
var ErrUnknownProfile = errors.New("store: unknown profile")

// The profile names the platform ships.
//
// A profile's name is also the run's facet (BOOP-522): one axis, not
// two. A facet names exactly one profile, and a profile names exactly
// one facet, so a Job's name and its run's profile agree by
// construction.
//
// Only `review` exists as a profile today. The rest are the runners
// the factory phase adds (BOOP-565, BOOP-571 to BOOP-575). The list
// is complete anyway, because the run identity's length budget is a
// function of the facet: the budget has to hold for every facet the
// platform may use, not only the ones that exist today.
const (
	// ProfileReview is the review runner's profile.
	ProfileReview = "review"
	// ProfileReviewAutofix is the auto-fix runner's profile
	// (BOOP-565). It does not exist yet.
	ProfileReviewAutofix = "review-autofix"
	// ProfileTriage is the triage runner's profile (BOOP-571). It
	// does not exist yet.
	ProfileTriage = "triage"
	// ProfilePlanning is the planning runner's profile (BOOP-572).
	// It does not exist yet.
	ProfilePlanning = "planning"
	// ProfileCoding is the coding runner's profile (BOOP-573). It
	// does not exist yet.
	ProfileCoding = "coding"
	// ProfileCodingForeman is the coding foreman's profile
	// (BOOP-574). It does not exist yet.
	ProfileCodingForeman = "coding-foreman"
	// ProfileLearning is the learning runner's profile (BOOP-575).
	// It does not exist yet.
	ProfileLearning = "learning"
)

// Facets is every facet the platform may name.
//
// The order is the order the factory phase introduces them in, and
// the longest one decides the run identity's length budget.
var Facets = []string{
	ProfileReview,
	ProfileReviewAutofix,
	ProfileTriage,
	ProfilePlanning,
	ProfileCoding,
	ProfileCodingForeman,
	ProfileLearning,
}

// The engines a profile may name.
//
// EngineOpencode is the runner's embedded OpenCode host, and the only
// value today. A second engine lands behind a contract: the same tool
// surface, the same telemetry, the same artifacts.
const EngineOpencode = "opencode"

// The resource classes a profile may name.
//
// The class is a name, not a resource envelope: the receiver resolves
// it, and the tenant's own per-tenant override still wins over it.
const (
	// ResourceClassStandard is the receiver's default envelope.
	ResourceClassStandard = "standard"
)

// Profile is one runner type.
type Profile struct {
	// Name is the profile's name. It is the facet the run identity
	// hashes, so it has to be a stable, DNS-safe token.
	Name string `json:"name"`
	// TokenPermissions is the permission set the Job's token carries.
	// "full" is today's behaviour: the installation token the
	// receiver mints with the App's own scopes.
	TokenPermissions string `json:"token_permissions"`
	// RepositoryScope is the scope the token may act on: "full" is
	// the whole installation.
	RepositoryScope string `json:"repository_scope"`
	// EnabledTools is the tool set the runner may use. Empty means
	// every tool the image ships.
	EnabledTools []string `json:"enabled_tools"`
	// Engine is the execution engine the runner hosts.
	Engine string `json:"engine"`
	// JobDeadlineSeconds overrides the Job's deadline when it is
	// positive. Zero means the receiver's own deadline applies.
	JobDeadlineSeconds int `json:"job_deadline_seconds"`
	// ResourceClass names the resource envelope the Job asks for.
	ResourceClass string `json:"resource_class"`
}

// GetProfile returns the profile with the name. An unknown name is
// ErrUnknownProfile: the receiver refuses a Job it cannot describe,
// and the refusal happens at resolution rather than at Job create.
func (s *Store) GetProfile(ctx context.Context, name string) (Profile, error) {
	if name == "" {
		return Profile{}, ErrUnknownProfile
	}
	var (
		p       Profile
		tools   []byte
		enabled sql.NullString
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		FROM profiles
		WHERE name = $1
	`, name).Scan(&p.Name, &p.TokenPermissions, &p.RepositoryScope, &tools,
		&p.Engine, &p.JobDeadlineSeconds, &enabled)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Profile{}, ErrUnknownProfile
		}
		return Profile{}, fmt.Errorf("store: get profile: %w", err)
	}
	p.ResourceClass = enabled.String
	if len(tools) > 0 {
		if err := json.Unmarshal(tools, &p.EnabledTools); err != nil {
			return Profile{}, fmt.Errorf("store: get profile: decode the tool set: %w", err)
		}
	}
	return p, nil
}

// ListProfiles returns every profile, by name.
func (s *Store) ListProfiles(ctx context.Context) ([]Profile, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		FROM profiles
		ORDER BY name ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("store: list profiles: %w", err)
	}
	defer rows.Close()
	var out []Profile
	for rows.Next() {
		var (
			p       Profile
			tools   []byte
			enabled sql.NullString
		)
		if err := rows.Scan(&p.Name, &p.TokenPermissions, &p.RepositoryScope, &tools,
			&p.Engine, &p.JobDeadlineSeconds, &enabled); err != nil {
			return nil, fmt.Errorf("store: scan profile: %w", err)
		}
		p.ResourceClass = enabled.String
		if len(tools) > 0 {
			if err := json.Unmarshal(tools, &p.EnabledTools); err != nil {
				return nil, fmt.Errorf("store: list profiles: decode the tool set: %w", err)
			}
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list profiles rows: %w", err)
	}
	return out, nil
}
