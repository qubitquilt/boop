package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// WellKnownCLIClientID is the public OAuth client id the
// boop CLI presents during the loopback login flow
// (BOOP-46). It is not a secret (public client); the
// allow-list exists so an operator can revoke CLI access
// per tenant without touching the web OAuth surface.
const WellKnownCLIClientID = "boop-cli"

// TenantPlan is the pricing-tier a tenant is on. The values are
// the flat, no-seat ladder settled on #461 (free / team /
// business / enterprise); the receiver and the dashboard both
// index them as strings. A future pricing change that adds a
// tier is its own migration; the column is not normalised.
type TenantPlan string

const (
	PlanFree       TenantPlan = "free"
	PlanTeam       TenantPlan = "team"
	PlanBusiness   TenantPlan = "business"
	PlanEnterprise TenantPlan = "enterprise"
)

// BillingMode is the tenant's token payer (#464): platform
// tokens draw on the plan's bundled allowance; byok runs on
// the tenant's own provider profile / OpenRouter key.
type BillingMode string

const (
	BillingModePlatform BillingMode = "platform"
	BillingModeBYOK     BillingMode = "byok"
)

// OnboardingState is the state machine the onboarding
// controller (BOOP-14) drives a tenant_repo through. The
// values are the load-bearing control-flow constants; the
// runner's webhook path treats anything other than `ready`
// as "do not dispatch a Job for this repo" (BOOP-15).
type OnboardingState string

const (
	OnboardingPending      OnboardingState = "pending"
	OnboardingProvisioning OnboardingState = "provisioning"
	OnboardingReady        OnboardingState = "ready"
	OnboardingStale        OnboardingState = "stale"
	OnboardingFailed       OnboardingState = "failed"
)

// ErrUnknownTenant is the sentinel returned by GetTenant when
// no row matches the id. The dashboard's tenant detail page
// uses this to map to a 404 rather than a 500.
var ErrUnknownTenant = errors.New("store: unknown tenant")

// ErrUnknownTenantRepo is the sentinel returned by
// GetTenantRepo when no row matches the (tenant_id, owner,
// name) triple. Same shape as ErrUnknownTenant.
var ErrUnknownTenantRepo = errors.New("store: unknown tenant_repo")

// Tenant is one row in the tenants table. The JSON tags are
// added so the future tenant API (BOOP-30) can serialise
// the row directly. Today's shape mirrors the BOOP-10
// design doc; a future column added to the table gets a
// matching field here with omitempty so old clients can
// ignore it.
//
// Encrypted fields are []byte today (raw KMS envelope bytes
// once BOOP-12 lands). The slice is nullable in the
// database; a nil/empty slice is the zero value the helpers
// write when the column is unset, and the read path leaves
// a nil slice when the column is NULL.
//
// tenants.daily_review_limit is deprecated (BOOP-383). The
// column remains in the database for schema compatibility, but
// this projection and every tenant write deliberately omit it.
type Tenant struct {
	ID                       string
	DisplayName              string
	Plan                     TenantPlan
	GitHubAppID              *int64
	GitHubAppClientID        string
	GitHubAppClientSecretEnc []byte
	WebhookSecretEnc         []byte
	OpenRouterAPIKeyEnc      []byte
	OpenRouterMonthlyBudget  *float64
	// PriceOverrideUSD is the #461 grandfather lock: migrated
	// solo tenants keep their $15/mo while on Team. NULL (nil)
	// means "use the ladder price"; the effective price is
	// EffectiveMonthlyPriceUSD. UpsertTenant never clears it
	// (a nil upsert keeps the stored lock, so redeliveries
	// cannot drop it); ClearTenantPriceOverride is the
	// clearing path, called by onboarding when it re-stamps a
	// different plan.
	PriceOverrideUSD     *int
	// BillingMode is the stored #464 choice: "platform"
	// (bundled token allowance) or "byok" (tenant's own key).
	// Empty/NULL reads through EffectiveBillingMode.
	BillingMode          BillingMode
	MonthlyReviewLimit   int
	PriorityClass            string
	StorageQuotaGB           int
	// MaxConcurrentReviews is the tenant's concurrency budget
	// (BOOP-551): how many reviews it may have in flight at once.
	// 0 reads as "use the plan's default", so a tenant that has
	// never been tuned follows the ladder.
	//
	// The column is deliberately absent from UpsertTenant: it is a
	// setting an operator sets, and the installation upsert would
	// otherwise reset it to 0 on every install event.
	MaxConcurrentReviews int
	Paused               bool
	// OffboardedAt / OffboardedBy are the BOOP-43
	// offboarding stamp (migration v17). OffboardedAt nil =
	// live tenant; non-nil = offboarded (webhooks ack
	// "ignored / tenant offboarded", the tenants list
	// renders the state).
	OffboardedAt *time.Time
	OffboardedBy string
	// AllowedCLIClientIDs is the BOOP-46 allow-list checked
	// before /auth/tenant/<slug>/cli-callback mints a CLI
	// session. Stored as a JSON array TEXT (migration v20;
	// BOOP-47 ports it to a real text[]). Seeded with
	// WellKnownCLIClientID at install time and backfilled
	// for existing tenants by the migration.
	AllowedCLIClientIDs []string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// EffectiveMonthlyPriceUSD is the price the billing surface
// shows: the grandfather override when one is set (#461),
// else the ladder price for the tenant's plan. The override
// is the solo->team migration lock, so it applies only
// while the tenant is on Team: a stale lock left on a row
// that has since been re-stamped Free (public-only reinstall)
// must never price that row at $15. Onboarding clears the
// column on a plan change (ClearTenantPriceOverride); this
// guard keeps the price right even if a clear is ever missed.
func (t Tenant) EffectiveMonthlyPriceUSD() int {
	if t.Plan == PlanTeam && t.PriceOverrideUSD != nil {
		return *t.PriceOverrideUSD
	}
	return PlanSpecFor(t.Plan).MonthlyPriceUSD
}

// EffectiveBillingMode resolves the tenant's token payer
// (#464): Free is BYOK-only by definition (no platform
// allowance exists on that tier); every other plan reads
// the stored choice, defaulting to platform for rows the
// v84 backfill or an onboarding stamp never set.
func (t Tenant) EffectiveBillingMode() BillingMode {
	if t.Plan == PlanFree {
		return BillingModeBYOK
	}
	if t.BillingMode == BillingModeBYOK {
		return BillingModeBYOK
	}
	return BillingModePlatform
}

// TenantRepo is one row in the tenant_repos table. The
// receiver webhook path joins (tenant_id, owner, name) to
// find the PVC and Lease for the Job (BOOP-15); the
// onboarding controller's poll loop joins
// onboarding_state to find rows to advance.
type TenantRepo struct {
	TenantID        string
	Owner           string
	Name            string
	PVCName         string
	LeaseName       string
	DefaultBranch   string
	LFSEnabled      bool
	OnboardingState OnboardingState
	LastSyncedAt    *time.Time
	LastSyncedSHA   string
	// ProvisioningSince is when the row last entered
	// "provisioning". The reconciler uses it as the age of an
	// onboarding attempt whose init Job is gone, so a wedged row
	// can be marked "failed" instead of reading as in-progress
	// forever. Nil on every non-provisioning state.
	ProvisioningSince *time.Time
}

// UpsertTenant writes the tenant row keyed by id. On
// conflict, the configurable fields are overwritten and the
// immutable fields (id, created_at) are left untouched. The
// mutable / immutable split mirrors UpsertRun: id and the
// timestamp of first sight are facts; everything else is
// operator or system input.
//
// paused is NOT in the conflict clause (BOOP-113): it is a
// gate, not a setting, and the only writer is PauseTenant.
// Installation onboarding never sets the field, so an
// unguarded rewrite would reset every operator pause to
// active on the next installation.updated webhook — GitHub
// delivers one whenever someone re-visits the App's install
// screen — silently and with no audit row. The INSERT column
// list keeps paused, so a brand-new row still gets its
// explicit value.
//
// The method returns the post-merge row so callers can echo
// it back in a response without a second SELECT.
func (s *Store) UpsertTenant(ctx context.Context, t Tenant) (Tenant, error) {
	if t.ID == "" {
		return Tenant{}, errors.New("store: UpsertTenant: empty id")
	}
	if t.DisplayName == "" {
		return Tenant{}, errors.New("store: UpsertTenant: empty display_name")
	}
	if t.Plan == "" {
		return Tenant{}, errors.New("store: UpsertTenant: empty plan")
	}
	now := time.Now().UTC()
	if t.CreatedAt.IsZero() {
		t.CreatedAt = now
	}
	t.UpdatedAt = now

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (
			id, display_name, plan, github_app_id,
			github_app_client_id,
			github_app_client_secret_enc,
			webhook_secret_enc,
			openrouter_api_key_enc,
			openrouter_monthly_budget_usd,
			price_override_usd,
			billing_mode,
			monthly_review_limit,
			priority_class, storage_quota_gb, paused,
			allowed_cli_client_ids,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
		ON CONFLICT(id) DO UPDATE SET
			display_name                = excluded.display_name,
			plan                        = excluded.plan,
			-- The four credential columns follow the
			-- "empty means no change" contract the
			-- installation onboarding documents: a
			-- payload (or an upsert built without
			-- credentials, e.g. the BOOP-47 smoke
			-- tenant) must not blank the secret a
			-- previous write stored. Stock GitHub's
			-- "updated" install events arrive with no
			-- credential fields at all, so an
			-- unguarded rewrite would 401 every
			-- delivery for that tenant afterwards.
			-- Both Go zero values (nil []byte and "")
			-- map to SQL NULL (nullBytes / nullString),
			-- so COALESCE covers the byte columns and
			-- the string columns alike.
			github_app_id               = COALESCE(excluded.github_app_id, tenants.github_app_id),
			github_app_client_id        = COALESCE(excluded.github_app_client_id, tenants.github_app_client_id),
			github_app_client_secret_enc = COALESCE(excluded.github_app_client_secret_enc, tenants.github_app_client_secret_enc),
			webhook_secret_enc          = COALESCE(excluded.webhook_secret_enc, tenants.webhook_secret_enc),
			openrouter_api_key_enc      = excluded.openrouter_api_key_enc,
			openrouter_monthly_budget_usd = excluded.openrouter_monthly_budget_usd,
			-- price_override_usd follows the credential
			-- contract: an upsert built without it (nil)
			-- must not clear a grandfather lock a previous
			-- write set. NULL in, existing value kept.
			price_override_usd          = COALESCE(excluded.price_override_usd, tenants.price_override_usd),
			-- billing_mode follows the same contract: an
			-- upsert that does not name a mode (empty -> NULL)
			-- never resets a stored choice.
			billing_mode                = COALESCE(excluded.billing_mode, tenants.billing_mode),
			monthly_review_limit        = excluded.monthly_review_limit,
			priority_class              = excluded.priority_class,
			storage_quota_gb            = excluded.storage_quota_gb,
			-- paused is deliberately absent (BOOP-113): it is
			-- a gate, not a setting, and PauseTenant is its
			-- only writer. See the doc comment above.
			allowed_cli_client_ids      = excluded.allowed_cli_client_ids,
			updated_at                  = excluded.updated_at
	`,
		t.ID, t.DisplayName, string(t.Plan), nullInt64Ptr(t.GitHubAppID),
		nullString(t.GitHubAppClientID),
		nullBytes(t.GitHubAppClientSecretEnc),
		nullBytes(t.WebhookSecretEnc),
		nullBytes(t.OpenRouterAPIKeyEnc),
		nullFloat64Ptr(t.OpenRouterMonthlyBudget),
		nullIntPtr(t.PriceOverrideUSD),
		nullString(string(t.BillingMode)),
		t.MonthlyReviewLimit,
		t.PriorityClass, t.StorageQuotaGB, boolToInt(t.Paused),
		marshalCLIClientIDs(t.AllowedCLIClientIDs),
		t.CreatedAt.Format(time.RFC3339Nano), t.UpdatedAt.Format(time.RFC3339Nano),
	)
	if err != nil {
		return Tenant{}, fmt.Errorf("store: upsert tenant: %w", err)
	}
	return s.GetTenant(ctx, t.ID)
}

// GetTenant returns the tenant row matching id, or
// ErrUnknownTenant if no such row exists. The encrypted
// columns are read into the matching []byte fields; a NULL
// column lands as a nil slice.
func (s *Store) GetTenant(ctx context.Context, id string) (Tenant, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, display_name, plan, github_app_id,
			COALESCE(github_app_client_id, ''),
			github_app_client_secret_enc,
			webhook_secret_enc,
			openrouter_api_key_enc,
			openrouter_monthly_budget_usd,
			price_override_usd,
			COALESCE(billing_mode, ''),
			monthly_review_limit,
			priority_class, storage_quota_gb, paused,
			COALESCE(allowed_cli_client_ids, '[]'),
			max_concurrent_reviews,
			offboarded_at, COALESCE(offboarded_by, ''),
			created_at, updated_at
		FROM tenants WHERE id = $1
	`, id)
	var (
		t            Tenant
		plan         string
		appID        sql.NullInt64
		clientSecret []byte
		webhookEnc   []byte
		openrouter   []byte
		budget       sql.NullFloat64
		priceCut     sql.NullInt64
		billingMode  string
		paused       int
		cliIDs       string
		offboardedAt sql.NullString
		offboardedBy string
		createdAt    string
		updatedAt    string
	)
	if err := row.Scan(
		&t.ID, &t.DisplayName, &plan, &appID,
		&t.GitHubAppClientID,
		&clientSecret, &webhookEnc, &openrouter,
		&budget,
		&priceCut,
		&billingMode,
		&t.MonthlyReviewLimit,
		&t.PriorityClass, &t.StorageQuotaGB, &paused,
		&cliIDs,
		&t.MaxConcurrentReviews,
		&offboardedAt, &offboardedBy,
		&createdAt, &updatedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Tenant{}, ErrUnknownTenant
		}
		return Tenant{}, fmt.Errorf("store: get tenant: %w", err)
	}
	t.Plan = TenantPlan(plan)
	if appID.Valid {
		v := appID.Int64
		t.GitHubAppID = &v
	}
	t.GitHubAppClientSecretEnc = clientSecret
	t.WebhookSecretEnc = webhookEnc
	t.OpenRouterAPIKeyEnc = openrouter
	if budget.Valid {
		v := budget.Float64
		t.OpenRouterMonthlyBudget = &v
	}
	if priceCut.Valid {
		v := int(priceCut.Int64)
		t.PriceOverrideUSD = &v
	}
	t.BillingMode = BillingMode(billingMode)
	t.Paused = paused != 0
	cliList, derr := unmarshalCLIClientIDs(cliIDs)
	if derr != nil {
		return Tenant{}, fmt.Errorf("store: get tenant %s: %w", id, derr)
	}
	t.AllowedCLIClientIDs = cliList
	if offboardedAt.Valid {
		if o, err := time.Parse(time.RFC3339Nano, offboardedAt.String); err == nil {
			t.OffboardedAt = &o
		}
	}
	t.OffboardedBy = offboardedBy
	if t, err := parseTenantTimes(t, createdAt, updatedAt); err != nil {
		return Tenant{}, err
	} else {
		return t, nil
	}
}

// parseTenantTimes resolves the SQLite text timestamps into
// time.Time values. Pulled out so GetTenant reads as a
// flat list of column-scan binds; the alternative is
// inlining two time.Parse calls and a third error path.
func parseTenantTimes(t Tenant, createdAt, updatedAt string) (Tenant, error) {
	if c, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		t.CreatedAt = c
	} else {
		return t, fmt.Errorf("store: parse tenant created_at: %w", err)
	}
	if u, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		t.UpdatedAt = u
	} else {
		return t, fmt.Errorf("store: parse tenant updated_at: %w", err)
	}
	return t, nil
}

// marshalCLIClientIDs serializes the allow-list for the
// tenants.allowed_cli_client_ids column. A nil/empty list
// stores as '[]' (never NULL) so the migration's backfill
// predicate stays simple.
func marshalCLIClientIDs(ids []string) string {
	if len(ids) == 0 {
		return "[]"
	}
	b, err := json.Marshal(ids)
	if err != nil {
		// json.Marshal on []string cannot fail; the
		// guard keeps the signature total anyway.
		return "[]"
	}
	return string(b)
}

// unmarshalCLIClientIDs parses the column back into the
// struct field. Malformed JSON is a data error, not a
// silent empty list — a corrupted allow-list would
// otherwise flip CLI access open or shut without a trace.
func unmarshalCLIClientIDs(s string) ([]string, error) {
	if s == "" {
		return nil, nil
	}
	var ids []string
	if err := json.Unmarshal([]byte(s), &ids); err != nil {
		return nil, fmt.Errorf("parse allowed_cli_client_ids: %w", err)
	}
	return ids, nil
}

// ListTenants returns every tenant row, ordered by id
// ascending. The dashboard's admin tenants-list view
// (BOOP-36) renders this directly. A future BOOP-32
// admin metrics endpoint may want a paginated variant; the
// current unfiltered form is enough for the v8 surface.
func (s *Store) ListTenants(ctx context.Context) ([]Tenant, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM tenants ORDER BY id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("store: list tenants: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("store: scan tenant id: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenants rows: %w", err)
	}
	out := make([]Tenant, 0, len(ids))
	for _, id := range ids {
		t, err := s.GetTenant(ctx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

// PauseTenant sets the paused column on the matching tenant
// and stamps updated_at. Used by the dashboard's tenant
// detail page (BOOP-39) and by the receiver's webhook
// path (the inverse of the legacy IsInstallationPaused
// check; BOOP-12 replaces the installations lookup with
// this).
//
// A missing tenant is a no-op: the dashboard's pause toggle
// can race the operator deleting a tenant and we should not
// surface that race as a 500.
func (s *Store) PauseTenant(ctx context.Context, id string, paused bool) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenants
		SET paused = $1, updated_at = $2
		WHERE id = $3
	`, boolToInt(paused), time.Now().UTC().Format(time.RFC3339Nano), id)
	if err != nil {
		return fmt.Errorf("store: pause tenant: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("store: pause tenant rows: %w", err)
	} else if n == 0 {
		return nil
	}
	return nil
}

// ClearTenantPriceOverride nulls the #461 grandfather lock
// and stamps updated_at. This is the clearing path the
// UpsertTenant COALESCE contract deliberately does not
// provide (a nil override there means "keep"): onboarding
// calls it when a re-stamp changes the tenant's plan, so
// the lock ends with the plan it was granted on. A missing
// tenant is a no-op, like PauseTenant.
func (s *Store) ClearTenantPriceOverride(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenants
		SET price_override_usd = NULL, updated_at = $1
		WHERE id = $2
	`, time.Now().UTC().Format(time.RFC3339Nano), id)
	if err != nil {
		return fmt.Errorf("store: clear tenant price override: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("store: clear tenant price override rows: %w", err)
	} else if n == 0 {
		return nil
	}
	return nil
}

// LookupTenantBySlug returns the tenant whose id matches the
// given slug, or ErrUnknownTenant if no such row exists.
// BOOP-22 wires the receiver's webhook routing to the
// tenant id: the receiver's Traefik IngressRoute CR names
// its prefix after the slug, so the slug is the primary key
// for resolving a webhook before HMAC verify. The id column
// is the primary key on the table, so the lookup is O(1) and
// safe to run on every webhook that lands.
//
// An empty slug is rejected (the column is NOT NULL and a
// future caller that forgets to populate it would otherwise
// match the first row in the table).
func (s *Store) LookupTenantBySlug(ctx context.Context, slug string) (Tenant, error) {
	if slug == "" {
		return Tenant{}, ErrUnknownTenant
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT id FROM tenants WHERE id = $1 LIMIT 1
	`, slug)
	var id string
	if err := row.Scan(&id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Tenant{}, ErrUnknownTenant
		}
		return Tenant{}, fmt.Errorf("store: lookup tenant by slug: %w", err)
	}
	return s.GetTenant(ctx, id)
}

// LookupTenantByInstallation returns the tenant whose
// github_app_id matches the given GitHub installation id,
// or ErrUnknownTenant if no such row exists. The lookup
// uses idx_tenants_github_app_id so it is O(log n) — the
// hot path the receiver's webhook handler runs on every
// PR webhook.
//
// The returned tenant carries the encrypted
// webhook_secret_enc byte slice as-is; the caller (the
// webhook handler) is responsible for KMS decryption.
// The store layer is intentionally crypto-free: the kms
// package owns the provider, and the boundary is the
// Encrypted/Decrypted split.
//
// A zero or negative installationID is rejected (a
// negative id can never match a github_app_id column).
func (s *Store) LookupTenantByInstallation(ctx context.Context, installationID int64) (Tenant, error) {
	if installationID <= 0 {
		return Tenant{}, ErrUnknownTenant
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT id FROM tenants
		WHERE github_app_id = $1
		LIMIT 1
	`, installationID)
	var id string
	if err := row.Scan(&id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Tenant{}, ErrUnknownTenant
		}
		return Tenant{}, fmt.Errorf("store: lookup tenant by installation: %w", err)
	}
	return s.GetTenant(ctx, id)
}

// HasWebhookSecret reports whether the tenant's
// webhook_secret_enc column carries a non-empty blob. The
// question ("does this row carry a webhook secret") lives on the
// data side so callers — the legacy onboarding branch decides
// between stamping the platform secret and leaving an existing
// blob alone — do not read the persistence shape (round-2 F1).
// Unknown tenants read as ErrUnknownTenant; a store
// failure reads as an error the caller 503s on.
func (s *Store) HasWebhookSecret(ctx context.Context, id string) (bool, error) {
	if id == "" {
		return false, errors.New("store: HasWebhookSecret: empty tenant id")
	}
	var present bool
	err := s.db.QueryRowContext(ctx, `
		SELECT (webhook_secret_enc IS NOT NULL AND octet_length(webhook_secret_enc) > 0)
		FROM tenants WHERE id = $1
	`, id).Scan(&present)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, ErrUnknownTenant
		}
		return false, fmt.Errorf("store: has webhook secret: %w", err)
	}
	return present, nil
}

// UpsertTenantRepo writes the tenant_repo row keyed by the
// composite (tenant_id, owner, name) triple. On conflict the
// configurable fields are overwritten. The (tenant_id,
// owner, name) keys are immutable — they identify the
// (GitHub customer, GitHub repo) the row is about.
//
// default_branch follows the "empty means no change" COALESCE
// contract the tenant credential columns use (BOOP-394): a caller
// with no resolution available hands in "" and the stored value
// survives — a re-onboard cannot clobber the branch a previous
// onboarding recorded. A caller that resolved the branch (the
// installation payload, or a GitHub API fetch) writes it, so a
// repo whose default branch changed updates the column together
// with the init Job env it feeds. The INSERT slot coerces "" to
// 'main' so a fresh row never stores an empty branch.
//
// last_synced_at / last_synced_sha follow the same contract. The
// only writer with a fresh sync to report is
// CompleteTenantRepoOnboarding, whose dedicated UPDATE is
// authoritative; every caller of this helper is starting an
// attempt, not finishing one, so it carries no stamp. Writing
// excluded.last_synced_at straight through — the shape this
// helper used until the repo-onboarding fix — erased the stamp on
// every resync and every re-delivered installation event, so a
// repo that had synced an hour earlier rendered as "never".
//
// provisioning_since is stamped here, not by the callers: entering
// "provisioning" is what starts the reconciler's clock, and one
// derivation keeps the age honest across the console, the webhook,
// and the resume path. A caller may hand in an explicit value
// (tests do); otherwise "now" is used. A non-provisioning state
// clears it, so the age never outlives the attempt it describes.
func (s *Store) UpsertTenantRepo(ctx context.Context, r TenantRepo) (TenantRepo, error) {
	if r.TenantID == "" || r.Owner == "" || r.Name == "" {
		return TenantRepo{}, errors.New("store: UpsertTenantRepo: empty key")
	}
	if r.OnboardingState == "" {
		r.OnboardingState = OnboardingPending
	}
	if r.OnboardingState == OnboardingProvisioning {
		if r.ProvisioningSince == nil {
			now := time.Now().UTC()
			r.ProvisioningSince = &now
		}
	} else {
		r.ProvisioningSince = nil
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_repos (
			tenant_id, owner, name,
			pvc_name, lease_name,
			default_branch, lfs_enabled,
			onboarding_state,
			last_synced_at, last_synced_sha,
			provisioning_since
		) VALUES ($1, $2, $3, $4, $5, COALESCE(NULLIF($6, ''), 'main'), $7, $8, $9, $10, $11)
		ON CONFLICT(tenant_id, owner, name) DO UPDATE SET
			pvc_name         = excluded.pvc_name,
			lease_name       = excluded.lease_name,
			-- The raw $6 parameter (not excluded.default_branch,
			-- which already carries the INSERT-time 'main'
			-- coercion) so an empty caller value keeps the
			-- stored branch instead of rewriting it to 'main'.
			default_branch   = COALESCE(NULLIF($6, ''), tenant_repos.default_branch),
			lfs_enabled      = excluded.lfs_enabled,
			onboarding_state = excluded.onboarding_state,
			-- An attempt start never erases the last completed
			-- sync. See the doc comment.
			last_synced_at   = COALESCE(excluded.last_synced_at, tenant_repos.last_synced_at),
			last_synced_sha  = COALESCE(NULLIF(excluded.last_synced_sha, ''), tenant_repos.last_synced_sha),
			provisioning_since = excluded.provisioning_since
	`,
		r.TenantID, r.Owner, r.Name,
		nullString(r.PVCName), nullString(r.LeaseName),
		r.DefaultBranch, boolToInt(r.LFSEnabled),
		string(r.OnboardingState),
		nullTimePtr(r.LastSyncedAt), nullString(r.LastSyncedSHA),
		nullTimePtr(r.ProvisioningSince),
	)
	if err != nil {
		return TenantRepo{}, fmt.Errorf("store: upsert tenant_repo: %w", err)
	}
	return s.GetTenantRepo(ctx, r.TenantID, r.Owner, r.Name)
}

// tenantRepoColumns is the column list every tenant_repos read
// projects, in the order scanTenantRepo consumes it. One list so a
// new column cannot reach the single-row read and miss the list
// reads (or the reverse).
const tenantRepoColumns = `
		tenant_id, owner, name,
		COALESCE(pvc_name, ''),
		COALESCE(lease_name, ''),
		default_branch, lfs_enabled, onboarding_state,
		last_synced_at,
		COALESCE(last_synced_sha, ''),
		provisioning_since`

// tenantRepoScanner is the receiver both *sql.Row and *sql.Rows
// satisfy, so the single-row read and the list reads share one
// scan.
type tenantRepoScanner interface {
	Scan(dest ...any) error
}

// scanTenantRepo projects one tenant_repos row. The two timestamps
// arrive through sql.NullString because database/sql renders a
// Postgres timestamptz as RFC3339Nano text (see the time.Time arm
// of convertAssign); parseNullTime reads them back.
func scanTenantRepo(sc tenantRepoScanner) (TenantRepo, error) {
	var (
		r           TenantRepo
		lfs         int
		state       string
		synced      sql.NullString
		provisioned sql.NullString
	)
	if err := sc.Scan(
		&r.TenantID, &r.Owner, &r.Name,
		&r.PVCName, &r.LeaseName,
		&r.DefaultBranch, &lfs, &state,
		&synced,
		&r.LastSyncedSHA,
		&provisioned,
	); err != nil {
		return TenantRepo{}, err
	}
	r.LFSEnabled = lfs != 0
	r.OnboardingState = OnboardingState(state)
	r.LastSyncedAt = parseNullTime(synced)
	r.ProvisioningSince = parseNullTime(provisioned)
	return r, nil
}

// parseNullTime turns a nullable timestamp the driver rendered as
// text into a *time.Time. An unparseable value reads as absent
// rather than failing the row: the columns are advisory, and a
// malformed one must not take the repo list down with it.
func parseNullTime(ns sql.NullString) *time.Time {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, ns.String)
	if err != nil {
		return nil
	}
	return &t
}

// GetTenantRepo returns the tenant_repo row matching the
// composite key, or ErrUnknownTenantRepo if no such row
// exists.
func (s *Store) GetTenantRepo(ctx context.Context, tenantID, owner, name string) (TenantRepo, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+tenantRepoColumns+`
		FROM tenant_repos
		WHERE tenant_id = $1 AND owner = $2 AND name = $3
	`, tenantID, owner, name)
	r, err := scanTenantRepo(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TenantRepo{}, ErrUnknownTenantRepo
		}
		return TenantRepo{}, fmt.Errorf("store: get tenant_repo: %w", err)
	}
	return r, nil
}

// GetTenantRepoByLeaseName returns the tenant_repo row matching the
// given K8s Lease name, or ErrUnknownTenantRepo if no such row
// exists. Used by the reconciler's orphaned-Lease sweep (#1447) to
// resolve (owner, repo) for queue draining when the holder's run row
// has been pruned or was never written.
func (s *Store) GetTenantRepoByLeaseName(ctx context.Context, leaseName string) (TenantRepo, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+tenantRepoColumns+`
		FROM tenant_repos
		WHERE lease_name = $1
		LIMIT 1
	`, leaseName)
	r, err := scanTenantRepo(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TenantRepo{}, ErrUnknownTenantRepo
		}
		return TenantRepo{}, fmt.Errorf("store: get tenant_repo by lease: %w", err)
	}
	return r, nil
}

// ListTenantRepos returns every tenant_repo row for the
// given tenant, ordered by (owner, name). Used by the
// tenant detail page (BOOP-39) and by the repos settings
// screen.
//
// One query. The previous shape selected the keys and then
// called GetTenantRepo per row — an N+1 that grew with every
// repo a tenant onboarded.
func (s *Store) ListTenantRepos(ctx context.Context, tenantID string) ([]TenantRepo, error) {
	return s.listTenantRepos(ctx,
		`WHERE tenant_id = $1 ORDER BY owner ASC, name ASC`, tenantID)
}

// ListProvisioningTenantRepos returns every row still inside an
// onboarding attempt, across all tenants. The reconciler walks it
// each tick to tell a slow onboarding from a wedged one, so it is
// cluster-wide by design — the caller is the receiver, not a
// tenant-scoped request.
//
// The provisioning_since filter keeps the walk off rows that
// somehow carry the state with no clock (a row written before the
// v50 column existed): those have no age to compare and are left
// alone rather than guessed at.
func (s *Store) ListProvisioningTenantRepos(ctx context.Context) ([]TenantRepo, error) {
	return s.listTenantRepos(ctx,
		`WHERE onboarding_state = $1 AND provisioning_since IS NOT NULL
		 ORDER BY tenant_id ASC, owner ASC, name ASC`,
		string(OnboardingProvisioning))
}

// listTenantRepos runs one tenant_repos read with the caller's
// WHERE / ORDER BY tail and projects every row through
// scanTenantRepo.
func (s *Store) listTenantRepos(ctx context.Context, where string, args ...any) ([]TenantRepo, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+tenantRepoColumns+`
		FROM tenant_repos `+where, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant_repos: %w", err)
	}
	defer rows.Close()
	out := []TenantRepo{}
	for rows.Next() {
		r, err := scanTenantRepo(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan tenant_repo: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenant_repos rows: %w", err)
	}
	return out, nil
}

// RemoveTenantRepo deletes the tenant_repo row matching the
// composite (tenant_id, owner, name) triple. BOOP-23's
// `installation.repositories` removed-list path; a missing
// row is a no-op (the operator may have already deleted
// the row directly via the dashboard).
func (s *Store) RemoveTenantRepo(ctx context.Context, tenantID, owner, name string) error {
	if tenantID == "" || owner == "" || name == "" {
		return errors.New("store: RemoveTenantRepo: empty key")
	}
	_, err := s.db.ExecContext(ctx,
		`DELETE FROM tenant_repos WHERE tenant_id = $1 AND owner = $2 AND name = $3`,
		tenantID, owner, name)
	if err != nil {
		return fmt.Errorf("store: remove tenant_repo: %w", err)
	}
	return nil
}

// MarkOnboardingState advances the onboarding_state column
// for the matching tenant_repo. Used by the onboarding
// controller (BOOP-14) to record its state-machine
// transitions.
//
// provisioning_since moves with the state, and only it: entering
// "provisioning" stamps the attempt clock, every other state clears
// it. A re-mark of "provisioning" on a row that never left it
// therefore RESTARTS that clock — it is a new attempt, not a
// continuation, and the reconciler's grace measures from the last
// entry. A caller that re-marks provisioning as a liveness nudge would
// hold a wedged row out of "failed" indefinitely; if that is ever
// wanted, it needs its own method, not this one. The rest of the row
// is untouched — UpsertTenantRepo is the path for PVC name, lease name,
// and the last-synced fields.
//
// A missing tenant_repo is a no-op (the controller may be
// racing the operator deleting the row) so the helper does
// not surface an error in that case.
func (s *Store) MarkOnboardingState(ctx context.Context, tenantID, owner, name string, state OnboardingState) error {
	if state == "" {
		return errors.New("store: MarkOnboardingState: empty state")
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE tenant_repos
		SET onboarding_state = $1,
			-- provisioning_since is the age of the attempt the
			-- state describes. Keeping it on "ready" would hand a
			-- later re-onboard a stale age, and the reconciler
			-- would mark that attempt failed on its first tick.
			-- Entering "provisioning" is always the start of an
			-- attempt, so the clock is stamped unconditionally:
			-- a row that never left provisioning and is marked
			-- again is a fresh attempt, not a continuation, and a
			-- kept age would make the reconciler believe a brand-new
			-- attempt had already run past its grace.
			provisioning_since = CASE WHEN $1 = 'provisioning'
				THEN now()
				ELSE NULL END
		WHERE tenant_id = $2 AND owner = $3 AND name = $4
	`, string(state), tenantID, owner, name)
	if err != nil {
		return fmt.Errorf("store: mark onboarding state: %w", err)
	}
	return nil
}

// MarkOnboardingFailedIfProvisioning marks a tenant_repo "failed" only
// while it is still the provisioning attempt the caller read.
//
// The caller is the reconciler, which decides from a row snapshot its
// List handed it. Two things can move between that List and this write:
// the completion callback flipping the row "ready" — a sync that
// actually succeeded must not be failed after the fact — and a resync
// restamping provisioning_since for a fresh attempt, whose age must not
// be judged by the stale snapshot. Both are closed by compare-and-set on
// the two columns the decision was made from, the same shape
// ReleaseLease applies to holderIdentity. A false return means the row
// moved on and nothing was written; that is the answer, not an error.
//
// A missing row is a no-op, matching MarkOnboardingState.
func (s *Store) MarkOnboardingFailedIfProvisioning(ctx context.Context, tenantID, owner, name string, since time.Time) (bool, error) {
	if tenantID == "" || owner == "" || name == "" {
		return false, errors.New("store: MarkOnboardingFailedIfProvisioning: empty key")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenant_repos
		SET onboarding_state = $1, provisioning_since = NULL
		WHERE tenant_id = $2 AND owner = $3 AND name = $4
			AND onboarding_state = $5
			AND provisioning_since = $6
	`, string(OnboardingFailed), tenantID, owner, name,
		string(OnboardingProvisioning), nullTimePtr(&since))
	if err != nil {
		return false, fmt.Errorf("store: mark onboarding failed: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: mark onboarding failed: rows affected: %w", err)
	}
	return n > 0, nil
}

// MarkOnboardingFailedIfUnchanged marks a tenant_repo "failed" only
// while it still holds the exact onboarding_state and provisioning_since
// the caller just read. The admin resume pass needs this wider guard
// than MarkOnboardingFailedIfProvisioning: a failure before the row
// upsert (PVC, Lease, token, tenant load) leaves the row "pending"
// with no attempt clock, while a failure after it leaves the row
// "provisioning" with a fresh clock. Compare-and-set on both columns
// means a completion callback flipping the row "ready" or a newer
// attempt restamping the clock is never overwritten.
func (s *Store) MarkOnboardingFailedIfUnchanged(ctx context.Context, tenantID, owner, name string, expected OnboardingState, since *time.Time) (bool, error) {
	if tenantID == "" || owner == "" || name == "" || expected == "" {
		return false, errors.New("store: MarkOnboardingFailedIfUnchanged: empty key or state")
	}
	if expected == OnboardingReady {
		return false, nil
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenant_repos
		SET onboarding_state = $1, provisioning_since = NULL
		WHERE tenant_id = $2 AND owner = $3 AND name = $4
			AND onboarding_state = $5
			AND provisioning_since IS NOT DISTINCT FROM $6
	`, string(OnboardingFailed), tenantID, owner, name, string(expected), nullTimePtr(since))
	if err != nil {
		return false, fmt.Errorf("store: mark onboarding failed if unchanged: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: mark onboarding failed if unchanged: rows affected: %w", err)
	}
	return n > 0, nil
}

// CountTenantReviewsToday returns the number of run
// rows for a tenant created since the given UTC
// midnight. The query joins on `runs.tenant_id`
// (the BOOP-21 column) and filters by `created_at`,
// so the KPI counts review rows accepted since the
// start of the UTC day.
//
// The query uses `idx_runs_tenant_created` (added in
// migration v10) so the lookup is O(log n) as the
// runs table grows. `tenant_id IS NOT NULL` keeps the
// backfill window clean: pre-BOOP-10 rows do not
// resolve, and a tenant-scoped counter that silently
// counted them would either over-count or under-count
// depending on which side of the join the backfill
// happened to land on.
//
// Returns (count, nil) on success, (0, err) on
// driver-level error.
func (s *Store) CountTenantReviewsToday(ctx context.Context, tenantID string, midnightUTC time.Time) (int64, error) {
	if tenantID == "" {
		return 0, errors.New("store: CountTenantReviewsToday: empty tenant id")
	}
	var count int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM runs
		WHERE tenant_id = $1
		  AND created_at >= $2
		  -- BOOP-143: canceled runs stay out of the
		  -- reviews-today usage count. The row remains in
		  -- history; it is only excluded from this aggregate.
		  AND status != 'canceled'
	`, tenantID, midnightUTC.UTC().Format(time.RFC3339Nano)).Scan(&count); err != nil {
		return 0, fmt.Errorf("store: count tenant reviews today: %w", err)
	}
	return count, nil
}

// OffboardTenant stamps the BOOP-43 offboarding columns.
// The offboard endpoint deletes the tenant's IngressRoute CR
// + repo PVCs/Leases FIRST and calls this last, so a failed
// K8s cleanup leaves the tenant live and retryable.
//
// Returns ErrUnknownTenant when no row matches (the caller
// maps that to a 404). An already-offboarded tenant is a
// no-op returning nil — the UPDATE's "AND offboarded_at IS
// NULL" guard matches zero rows and the sentinel is not
// raised; the CALLER does its own already-offboarded
// pre-check (mapping it to a 409) because the store's
// no-op cannot be distinguished from a fresh stamp. There
// is deliberately no un-offboard.
func (s *Store) OffboardTenant(ctx context.Context, id, offboardedBy string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenants
		SET offboarded_at = $1, offboarded_by = $2, paused = 1, updated_at = $3
		WHERE id = $4 AND offboarded_at IS NULL
	`, now, offboardedBy, now, id)
	if err != nil {
		return fmt.Errorf("store: offboard tenant: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// Either unknown or already offboarded — distinguish
		// for the caller's 404 vs 409 mapping.
		if _, err := s.GetTenant(ctx, id); err != nil {
			return err
		}
		return nil
	}
	return nil
}

// ListTenantIDs returns every tenant id, ascending. The KMS backfill
// walks this list; it deliberately does not hydrate full tenant rows.
//
// This and the other migration accessors in this file and secrets.go
// (TenantEncryptedBlobs, UpdateTenantEncryptedBlobs, ListTenantSecretEncs,
// UpdateTenantSecretEnc) exist only for the one-time KMS backfill. Delete
// them together once no deployment can still hold noop-era plaintext.
func (s *Store) ListTenantIDs(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM tenants ORDER BY id ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant ids: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("store: scan tenant id: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenant ids rows: %w", err)
	}
	return ids, nil
}

// TenantEncryptedBlobs returns the three legacy KMS columns for one
// tenant. A tenant row that does not exist returns ErrUnknownTenant.
// Migration accessor; see ListTenantIDs for the removal note.
func (s *Store) TenantEncryptedBlobs(ctx context.Context, id string) (client, webhook, openrouter []byte, err error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT github_app_client_secret_enc, webhook_secret_enc, openrouter_api_key_enc
		FROM tenants WHERE id = $1
	`, id)
	if err := row.Scan(&client, &webhook, &openrouter); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil, nil, ErrUnknownTenant
		}
		return nil, nil, nil, fmt.Errorf("store: tenant encrypted blobs: %w", err)
	}
	return client, webhook, openrouter, nil
}

// UpdateTenantEncryptedBlobs replaces the three legacy KMS columns only
// when they still hold the values the caller read, and reports whether a
// row was written. A false return means a concurrent writer changed at
// least one column first, so the caller's snapshot is stale and must not
// be written. It deliberately does not touch updated_at: a KMS migration
// is not a tenant edit. Migration accessor; see ListTenantIDs.
func (s *Store) UpdateTenantEncryptedBlobs(ctx context.Context, id string, oldClient, oldWebhook, oldOpenRouter, client, webhook, openrouter []byte) (bool, error) {
	if id == "" {
		return false, errors.New("store: UpdateTenantEncryptedBlobs: empty tenant_id")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenants
		SET github_app_client_secret_enc = $1,
		    webhook_secret_enc = $2,
		    openrouter_api_key_enc = $3
		WHERE id = $4
		  AND github_app_client_secret_enc IS NOT DISTINCT FROM $5
		  AND webhook_secret_enc IS NOT DISTINCT FROM $6
		  AND openrouter_api_key_enc IS NOT DISTINCT FROM $7
	`, nullBytes(client), nullBytes(webhook), nullBytes(openrouter), id,
		nullBytes(oldClient), nullBytes(oldWebhook), nullBytes(oldOpenRouter))
	if err != nil {
		return false, fmt.Errorf("store: update tenant encrypted blobs: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: update tenant encrypted blobs rows: %w", err)
	}
	return n > 0, nil
}
