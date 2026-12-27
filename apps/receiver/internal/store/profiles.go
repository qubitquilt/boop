package store

// The runner profiles (BOOP-538, BOOP-564, BOOP-565, ADR-WORKFLOW-B-03).
//
// A profile is the runner type as data. The receiver resolves one per
// Job, and the profile's fields override the Job builder's defaults.
//
// Five profiles exist today: `review`, `review-autofix`, `triage`,
// `planning`, and `coding`.
// The profile's token_permissions carries the installation-token
// permission set the Job may mint for itself: a JSON object mapping
// GitHub permission names to `read` or `write`. The `review` profile
// cannot push (contents: read); the `review-autofix` profile can push
// (contents: write) to the branch the run is given, and the runner
// refuses a push to any other branch. The `triage` profile (BOOP-571,
// migration v77) reads repository contents and issues and writes issue
// comments, cannot push, runs with a 600s deadline on the `light`
// resource class, and holds `workflow:dispatch` scope. The `planning`
// profile (BOOP-572, migration v79) reads repository contents, metadata,
// and issues, does not write code and cannot push, runs with a 900s
// deadline on the `light` resource class, and holds `workflow:dispatch`
// scope. The `coding` profile (BOOP-573, migration v80) writes code:
// contents and pull_requests write, narrowed from the same App ceiling
// as review-autofix, on the standard resource class with an 1800s
// deadline inside the 3300s token TTL; its trust envelope is recorded
// in docs/references/2026-12-24-coding-trust-envelope.md. The profile row
// is the only place a permission set is defined — never a constant in
// the receiver — so a token is narrowed by exactly what the profile
// declares, and the App's own permission set is the ceiling no
// profile can exceed.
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

// tokenPermissionValue is the set of access levels a profile may
// declare. Anything else is refused at read time: the receiver never
// mints a token it cannot describe.
var tokenPermissionValue = map[string]bool{"read": true, "write": true}

// decodeTokenPermissions parses the token_permissions column (a JSON
// object of permission name → access level) and validates every value.
// An empty set is refused: a token with no permissions would only ever
// fail the run it was minted for, and a profile that declares none is a
// data bug, not a behaviour.
func decodeTokenPermissions(raw string) (map[string]string, error) {
	permissions := map[string]string{}
	if err := json.Unmarshal([]byte(raw), &permissions); err != nil {
		return nil, fmt.Errorf("decode the permission set: %w", err)
	}
	if len(permissions) == 0 {
		return nil, fmt.Errorf("the permission set is empty")
	}
	for name, access := range permissions {
		if !tokenPermissionValue[access] {
			return nil, fmt.Errorf("permission %q has access %q, want read or write", name, access)
		}
	}
	return permissions, nil
}

// The profile names the platform ships.
//
// A profile's name is also the run's facet (BOOP-522): one axis, not
// two. A facet names exactly one profile, and a profile names exactly
// one facet, so a Job's name and its run's profile agree by
// construction.
//
// Seven profiles exist today: `review`, `review-autofix`, `triage`
// (seeded in migration v77), `planning` (seeded in migration v79),
// `coding` (seeded in migration v80), `coding-foreman` (seeded
// in migration v81), and `learning` (seeded in migration v82).
// The list is complete anyway, because the
// run identity's length budget is a function of the facet: the budget
// has to hold for every facet the platform may use, not only the ones
// that exist today.
const (
	// ProfileReview is the review runner's profile. Reviews and
	// comments; its token cannot push.
	ProfileReview = "review"
	// ProfileReviewAutofix is the auto-fix runner's profile
	// (BOOP-565): it reviews, comments, and pushes the fix commit
	// to the branch the run is given — the PR's head branch — and
	// to nothing else. Its token carries contents: write.
	ProfileReviewAutofix = "review-autofix"
	// ProfileTriage is the triage runner's profile (BOOP-571,
	// migration v77). It reads issues and repo contents, writes
	// issue comments, cannot push, uses the light resource class
	// with a 600s deadline, and holds workflow:dispatch scope.
	ProfileTriage = "triage"
	// ProfilePlanning is the planning runner's profile (BOOP-572,
	// migration v79). It reads issues and repo contents, does not
	// write code and cannot push, uses the light resource class
	// with a 900s deadline, and holds workflow:dispatch scope.
	ProfilePlanning = "planning"
	// ProfileCoding is the coding runner's profile (BOOP-573,
	// migration v80). It writes the change and opens the pull
	// request; its token carries contents and pull_requests write.
	ProfileCoding = "coding"
	// ProfileCodingForeman is the coding foreman's profile
	// (BOOP-574, migration v81). It groups approved plans into
	// themes, dispatches coding runners, and merges at acceptance;
	// its token carries contents and pull_requests write and it
	// holds workflow:dispatch scope.
	ProfileCodingForeman = "coding-foreman"
	// ProfileLearning is the learning runner's profile (BOOP-575,
	// migration v82). It reads commits, issues, and pull requests; it
	// writes no code and cannot push, holds no workflow:dispatch scope,
	// and its only writes are knowledge entries in the receiver store
	// (trust envelope in
	// docs/references/2026-12-24-learning-trust-envelope.md).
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

// ValidFacet reports whether v is one of the platform's known facets.
func ValidFacet(v string) bool {
	for _, f := range Facets {
		if f == v {
			return true
		}
	}
	return false
}

// ToolWorkflowDispatch is the explicit capability token in a profile's
// enabled_tools list that grants a runner permission to dispatch
// downstream workflows via POST /api/runs/{id}/dispatch (BOOP-570).
// Profiles with an empty enabled_tools list do NOT hold this scope.
const ToolWorkflowDispatch = "workflow:dispatch"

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
	// ResourceClassLight is the lightweight envelope for fast,
	// read-heavy workflows such as triage (BOOP-571).
	ResourceClassLight = "light"
)

// Profile is one runner type.
type Profile struct {
	// Name is the profile's name. It is the facet the run identity
	// hashes, so it has to be a stable, DNS-safe token.
	Name string `json:"name"`
	// TokenPermissions is the permission set the Job's installation
	// token is narrowed to: a JSON object mapping GitHub permission
	// names to "read" or "write" (e.g.
	// {"contents":"read","issues":"write"}). It cannot exceed the
	// App's own ceiling.
	TokenPermissions map[string]string `json:"token_permissions"`
	// RepositoryScope is the scope the token may act on: "repo" is
	// the single repository the run targets; "full" is the whole
	// installation.
	RepositoryScope string `json:"repository_scope"`
	// EnabledTools is the tool and capability set the runner may use.
	// Empty means the default runner tools the image ships, and never
	// grants privileged scopes such as ToolWorkflowDispatch
	// ("workflow:dispatch"), which require explicit opt-in via
	// HasDispatchScope.
	EnabledTools []string `json:"enabled_tools"`
	// Engine is the execution engine the runner hosts.
	Engine string `json:"engine"`
	// JobDeadlineSeconds overrides the Job's deadline when it is
	// positive. Zero means the receiver's own deadline applies.
	JobDeadlineSeconds int `json:"job_deadline_seconds"`
	// ResourceClass names the resource envelope the Job asks for.
	ResourceClass string `json:"resource_class"`
}

// HasDispatchScope reports whether the profile explicitly declares the
// workflow:dispatch capability (BOOP-570). An empty EnabledTools list
// means "default runner tools only" and never grants dispatch scope.
func (p Profile) HasDispatchScope() bool {
	for _, tool := range p.EnabledTools {
		if tool == ToolWorkflowDispatch {
			return true
		}
	}
	return false
}

// GetProfile returns the profile with the name. An unknown name is
// ErrUnknownProfile: the receiver refuses a Job it cannot describe,
// and the refusal happens at resolution rather than at Job create.
func (s *Store) GetProfile(ctx context.Context, name string) (Profile, error) {
	if name == "" {
		return Profile{}, ErrUnknownProfile
	}
	var (
		p           Profile
		permissions []byte
		tools       []byte
		enabled     sql.NullString
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		FROM profiles
		WHERE name = $1
	`, name).Scan(&p.Name, &permissions, &p.RepositoryScope, &tools,
		&p.Engine, &p.JobDeadlineSeconds, &enabled)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Profile{}, ErrUnknownProfile
		}
		return Profile{}, fmt.Errorf("store: get profile: %w", err)
	}
	perms, err := decodeTokenPermissions(string(permissions))
	if err != nil {
		return Profile{}, fmt.Errorf("store: get profile %q: %w", name, err)
	}
	p.TokenPermissions = perms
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
			p           Profile
			permissions []byte
			tools       []byte
			enabled     sql.NullString
		)
		if err := rows.Scan(&p.Name, &permissions, &p.RepositoryScope, &tools,
			&p.Engine, &p.JobDeadlineSeconds, &enabled); err != nil {
			return nil, fmt.Errorf("store: scan profile: %w", err)
		}
		perms, err := decodeTokenPermissions(string(permissions))
		if err != nil {
			return nil, fmt.Errorf("store: list profiles: decode the permission set of %q: %w", p.Name, err)
		}
		p.TokenPermissions = perms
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
