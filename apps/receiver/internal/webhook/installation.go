package webhook

// BOOP-23: per-tenant GitHub App onboarding.
//
// When a tenant installs the BoopPr GitHub App on their
// org, GitHub fires the `installation` event to the App's
// webhook URL. For BOOP-23 the receiver reads the same
// event at the per-tenant /webhook/{slug} path the
// BOOP-22 router created for that slug. The HMAC verify
// runs against the tenant's encrypted webhook secret
// (decrypted via BOOP-12's KMS provider), the same flow
// a pull_request webhook lands in. The handler is what
// turns a fresh install into a usable tenant row, a
// per-repo PVC + Lease + init Job (BOOP-14), an admin
// tenant_memberships row (BOOP-11), and a 24-hour
// session JWT in the X-Boop-Session-Setup response
// header so the installer's browser lands on
// /t/<slug>/home authenticated without a second login.
//
// The shared (homelab) App's install event keeps landing
// at /webhook/legacy (BOOP-22); the legacy handler
// verifies against cfg.WebhookSecret and acks the
// delivery, never triggering onboarding. Two coexisting
// webhook paths is the BOOP-23 migration window — the
// legacy path drops in a follow-up once every homelab
// install has been migrated to a per-tenant App.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// errReservedTenantSlug is returned by
// onboardTenantFromInstallation when the GitHub login that
// would become the tenant slug collides with a receiver route
// literal. Go's ServeMux prefers a literal over the {slug}
// pattern, so a tenant slugged "legacy" would have every
// webhook captured by the /webhook/legacy handler (the
// migration-window single-App route in main.go) and 401 with
// no hint that the slug is the cause (2026-09-17 review).
var errReservedTenantSlug = errors.New("reserved tenant slug")

// reservedTenantSlugLegacy mirrors the literal route in
// main.go. Extend this set if another literal webhook route
// ever lands next to /webhook/{slug}.
const reservedTenantSlugLegacy = "legacy"

// installationMeta is the slice of the installation
// payload the onboarding handler needs. The fields are
// deliberately narrow: the receiver persists only what
// later tickets (BOOP-30 tenant config, BOOP-31 PRs /
// reports, BOOP-32 admin) read. The full payload is on
// the wire but storing the rest is wasted bytes and a
// slow SELECT on every dashboard refresh.
//
// account_login is the GitHub login (org slug for an
// Organisation install, user login for a User install)
// and is the load-bearing tenant id — the BOOP-22
// webhook router keys the per-tenant URL on the same
// string.
type installationMeta struct {
	Action              string
	AccountLogin        string
	AccountType         string // "Organization" or "User"
	InstallationID      int64
	SenderLogin         string
	SenderID            int64
	ClientID            string
	ClientSecret        string // KMS-encrypted envelope before persist
	WebhookSecret       string // per-tenant App signing key; same KMS treatment
	Repositories        []installationRepo
	RepositoriesAdded   []installationRepo
	RepositoriesRemoved []installationRepo
}

// installationRepo is the (owner, name, default_branch)
// tuple the onboarding handler walks, plus the visibility
// the #462 Free eligibility check reads. Other fields
// (fork, archived) are not persisted today.
type installationRepo struct {
	Owner         string
	Name          string
	Private       bool
	DefaultBranch string
}

// installationPayload mirrors the GitHub App install
// webhook payload. The fields are deliberately narrow;
// go-github's `Installation` struct does not expose
// `client_id`, `client_secret`, or `webhook_secret`
// (those are App-management surfaces, not the
// installation object), so we project them onto our own
// shape. The struct is JSON-decoded once; the rest of
// the handler uses installationMeta so the public API
// of this package does not leak the wire shape.
type installationPayload struct {
	Action       *string                   `json:"action"`
	Installation *installationPayloadInst  `json:"installation"`
	Sender       *installationPayloadUser  `json:"sender"`
	Repositories []*installationPayloadRep `json:"repositories"`
	// The `installation_repositories` event uses
	// top-level `repositories_added` /
	// `repositories_removed` lists instead of
	// `repositories`. Decoding both into the same
	// struct is safe — GitHub only sets one per event.
	RepositoriesAdded   []*installationPayloadRep `json:"repositories_added"`
	RepositoriesRemoved []*installationPayloadRep `json:"repositories_removed"`
}

type installationPayloadInst struct {
	ID            *int64                   `json:"id"`
	ClientID      *string                  `json:"client_id"`
	ClientSecret  *string                  `json:"client_secret"`
	WebhookSecret *string                  `json:"webhook_secret"`
	Account       *installationPayloadUser `json:"account"`
}

type installationPayloadUser struct {
	ID    *int64  `json:"id"`
	Login *string `json:"login"`
	Type  *string `json:"type"`
}

type installationPayloadRep struct {
	Name          *string                  `json:"name"`
	Private       *bool                    `json:"private"`
	DefaultBranch *string                  `json:"default_branch"`
	Owner         *installationPayloadUser `json:"owner"`
}

// parseInstallation decodes an `installation` webhook
// payload. The parse uses a custom struct because
// go-github v68 does not expose the per-tenant
// `client_id` / `client_secret` / `webhook_secret`
// fields on `Installation` — they are App-management
// surfaces delivered only inside the install webhook,
// not the canonical installation object.
//
// The handler accepts three actions: `created`,
// `updated` (both arrive on the `installation` event
// header), and `added` / `removed` (the
// `installation_repositories` event uses these action
// names). `deleted`, `suspend`, and `unsuspend` are
// not onboarding flows — the caller logs and acks
// them.
//
// Returns (meta, true) on a recognised action;
// (zero, false) on an action the handler does not
// handle (the caller writes an ignored ack).
func parseInstallation(body []byte) (installationMeta, bool, error) {
	var out installationMeta
	var p installationPayload
	if err := json.Unmarshal(body, &p); err != nil {
		return out, false, fmt.Errorf("parse webhook: %w", err)
	}
	if p.Action == nil {
		return out, false, errors.New("missing installation action")
	}
	if p.Installation == nil {
		return out, false, errors.New("missing installation object")
	}
	out.Action = *p.Action
	out.InstallationID = p.Installation.GetID()
	if p.Installation.Account != nil {
		if p.Installation.Account.Login != nil {
			out.AccountLogin = *p.Installation.Account.Login
		}
		if p.Installation.Account.Type != nil {
			out.AccountType = *p.Installation.Account.Type
		}
	}
	if p.Sender != nil {
		if p.Sender.Login != nil {
			out.SenderLogin = *p.Sender.Login
		}
		out.SenderID = p.Sender.GetID()
	}
	if p.Installation.ClientID != nil {
		out.ClientID = *p.Installation.ClientID
	}
	// GitHub encrypts the per-tenant App's
	// client_secret and webhook_secret with the App's
	// public key and delivers them only on `created`.
	// `updated` and the `repositories` event leave both
	// fields empty — the receiver must upsert tenant
	// metadata but skip re-encrypting empty credentials.
	if p.Installation.ClientSecret != nil && *p.Installation.ClientSecret != "" {
		out.ClientSecret = *p.Installation.ClientSecret
	}
	if p.Installation.WebhookSecret != nil && *p.Installation.WebhookSecret != "" {
		out.WebhookSecret = *p.Installation.WebhookSecret
	}
	switch out.Action {
	case "created", "updated":
		out.Repositories = reposFromPayload(p.Repositories)
		return out, true, nil
	case "added", "removed":
		// The `installation_repositories` event
		// uses these action names instead of
		// `repositories`. Both arrive on the
		// dedicated event header, so the dispatch
		// in handler.go already routed here.
		out.RepositoriesAdded = reposFromPayload(p.RepositoriesAdded)
		out.RepositoriesRemoved = reposFromPayload(p.RepositoriesRemoved)
		return out, true, nil
	default:
		// deleted / suspend / unsuspend are out of
		// scope for onboarding. Caller acks them.
		return out, false, nil
	}
}

// reposFromPayload projects the `repositories` array
// onto the (owner, name, default_branch) triple the
// onboarding handler persists. Same shape for both
// `installation.repositories` and the top-level
// `repositories_added` / `repositories_removed`.
func reposFromPayload(rs []*installationPayloadRep) []installationRepo {
	out := make([]installationRepo, 0, len(rs))
	for _, r := range rs {
		if r == nil || r.Owner == nil || r.Owner.Login == nil || r.Name == nil {
			continue
		}
		repo := installationRepo{
			Owner:         *r.Owner.Login,
			Name:          *r.Name,
			DefaultBranch: r.GetDefaultBranch(),
		}
		if r.Private != nil {
			repo.Private = *r.Private
		}
		out = append(out, repo)
	}
	return out
}

// handleInstallation is the BOOP-23 entry point for the
// per-tenant webhook when the event is `installation`.
// The slug argument is the BOOP-22 routing result; the
// HMAC verify above this call already matched the
// slug's tenant row, so we know which tenant to onboard.
//
// Three flows:
//   - action == "created": full onboarding — upsert
//     tenant (with encrypted credentials), onboard each
//     repo via OnboardTenantRepo, insert the admin
//     tenant_memberships row for the installing user,
//     mint a session JWT, and reply with
//     X-Boop-Session-Setup so the installer's browser
//     can land on /t/<slug>/home authenticated.
//   - action == "updated": same path minus the JWT
//     reply (the user's already authenticated; we only
//     need to refresh credentials and metadata).
//   - action == "added" / "removed" (the
//     installation_repositories event's actions):
//     add / remove each repo via BOOP-14 / BOOP-15.
//     No JWT reply.
//
// All three flows ack the delivery on success. A
// storage or KMS failure returns 5xx so GitHub retries
// (a missed retry would strand the tenant in a half-
// provisioned state).
func (h *Handler) handleInstallation(ctx context.Context, w http.ResponseWriter, deliveryID string, slug, tenantID string, body []byte) {
	meta, handled, err := parseInstallation(body)
	if err != nil {
		h.logger.Warn("parse installation", "delivery", deliveryID, "tenant", tenantID, "err", err)
		http.Error(w, "parse installation", http.StatusBadRequest)
		return
	}
	if !handled {
		h.logger.Debug("ignored installation action", "delivery", deliveryID, "tenant", tenantID, "action", meta.Action)
		writeAck(w, "ignored", "installation action not handled", deliveryID)
		return
	}
	// Defence in depth: the slug and the payload's
	// account_login must agree. A tenant row whose
	// routing slug does not match the install payload
	// is either a misconfigured GitHub App or a hostile
	// proxy; either way we reject without onboarding.
	if slug != meta.AccountLogin {
		h.logger.Warn("installation slug mismatch", "delivery", deliveryID, "slug", slug, "account_login", meta.AccountLogin)
		http.Error(w, "installation slug mismatch", http.StatusBadRequest)
		return
	}

	switch meta.Action {
	case "created", "updated":
		if err := h.onboardTenantFromInstallation(ctx, meta, onboardingCredentials{}, false); err != nil {
			h.logger.Error("onboard tenant from installation", "delivery", deliveryID, "tenant", tenantID, "err", err)
			if errors.Is(err, errReservedTenantSlug) {
				// 2026-09-17 review: the account login
				// collides with a receiver route literal.
				// A 400 acks the delivery (no retry storm)
				// and the log names the fix (the org's
				// webhook routing must be adjusted by
				// hand — there is no automatic rename for
				// a GitHub login).
				http.Error(w, "reserved tenant slug", http.StatusBadRequest)
				return
			}
			http.Error(w, "onboard failed", http.StatusInternalServerError)
			return
		}
		if meta.Action == "created" {
			jwtStr, err := h.mintSessionJWT(tenantID, meta.SenderID, store.RoleAdmin)
			if err != nil {
				// Onboarding succeeded but the JWT
				// mint failed — surface a 5xx so
				// GitHub retries; the next attempt
				// finds the tenant row already
				// present (upsert is idempotent) and
				// re-mints the JWT. The user is not
				// stuck on a re-install.
				h.logger.Error("mint session jwt", "delivery", deliveryID, "tenant", tenantID, "err", err)
				http.Error(w, "mint session", http.StatusInternalServerError)
				return
			}
			w.Header().Set("X-Boop-Session-Setup", jwtStr)
		}
		writeAck(w, "accepted", "tenant onboarded", deliveryID)
	case "added", "removed":
		// The `installation_repositories` event's
		// action names arrived on the dedicated event
		// header (the dispatch in handler.go already
		// routed here). The shared helper owns parse
		// + sync + ack for both webhook paths (F5
		// lockstep).
		h.syncRepositoriesEvent(ctx, w, deliveryID, tenantID, meta)
		return
	}
}

// onboardTenantFromInstallation is the BOOP-23/c/d
// core: encrypt the per-tenant credentials, upsert the
// tenants row, run OnboardTenantRepo for each repo,
// upsert the admin tenant_memberships row.
//
// newTenantOnly (BOOP-114) provisions a NEW tenant deactivated:
// the caller passes true only when the delivery revealed an
// account with no prior row (the legacy signup path), and the
// tenant lands paused right after the upsert — visible in the
// admin queue, running nothing until an operator resumes it.
// Existing rows pass false: an install webhook never touches
// the paused state of a tenant that already exists (BOOP-113
// made the upsert respect that; this parameter must not
// undo it). The name is the precondition, not the effect
// (review of #377 F1): true is safe only for an account with
// no prior row, and renaming it keeps a future caller from
// reading "deactivate" as a general-purpose action.
//
// The repo loop is gated on the tenant's own paused state, not
// on the action: a paused tenant — fresh signup or
// operator-paused — gets its tenant_repos rows written (so the
// admin console and the activation pass see the full repo
// list) but no PVC, Lease, or init Job. Provisioning moves to
// activation: pauseTenant's resume branch runs OnboardTenantRepo
// for every repo whose onboarding_state is not ready.
//
// The function is idempotent on re-call. The first
// install on a fresh tenant walks every branch; a
// re-delivered `updated` event finds the tenant row
// already present and re-upserts metadata without
// re-creating PVC / Lease / init Jobs (the per-repo
// upsert is the only durable side effect on the
// repeated path; OnboardTenantRepo is already-exists
// tolerant).
//
// cred carries the credential fallbacks (see
// onboardingCredentials): per column, the wire payload wins
// when it carries the field, otherwise the override fills in,
// and a both-empty column stays untouched (the UpsertTenant
// COALESCE contract).
//
// Applying the fallback rewrites meta.ClientID /
// meta.ClientSecret / meta.WebhookSecret on the meta
// this function receives (round-2 O2): callers must not read
// those three fields after the call and expect the wire
// payload. Re-run parseInstallation where the wire shape
// matters.
// freeEligible reports whether an install may stamp the
// Free plan (#462): at least one repository, and every one
// of them public. An empty list proves nothing about
// visibility, so it stamps the paid entry tier instead —
// the operator can downgrade a tenant by hand once the
// install's repos are known public.
func freeEligible(repos []installationRepo) bool {
	if len(repos) == 0 {
		return false
	}
	for _, r := range repos {
		if r.Private {
			return false
		}
	}
	return true
}

func (h *Handler) onboardTenantFromInstallation(ctx context.Context, meta installationMeta, cred onboardingCredentials, newTenantOnly bool) error {
	if h.store == nil {
		return errors.New("onboard: data layer disabled")
	}
	if h.kmsProvider == nil {
		return errors.New("onboard: kms provider not configured")
	}
	if meta.AccountLogin == "" {
		return errors.New("onboard: empty account login")
	}
	if meta.AccountLogin == reservedTenantSlugLegacy {
		return fmt.Errorf("onboard: account login %q: %w", meta.AccountLogin, errReservedTenantSlug)
	}
	meta.ClientID = firstNotEmpty(meta.ClientID, cred.ClientID)
	meta.ClientSecret = firstNotEmpty(meta.ClientSecret, cred.ClientSecret)
	meta.WebhookSecret = firstNotEmpty(meta.WebhookSecret, cred.WebhookSecret)

	// BOOP-23: encrypt the credentials GitHub
	// delivered. Empty values are preserved as nil bytes
	// (the upsert path treats them as "no change for
	// this column") so a re-delivered `updated` payload
	// with no client_secret field does not blank the
	// existing blob.
	var clientSecretEnc, webhookSecretEnc []byte
	if meta.ClientSecret != "" {
		ct, err := kms.Seal(ctx, h.kmsProvider, []byte(meta.ClientSecret))
		if err != nil {
			return fmt.Errorf("onboard: encrypt client_secret: %w", err)
		}
		clientSecretEnc = ct
	}
	if meta.WebhookSecret != "" {
		ct, err := kms.Seal(ctx, h.kmsProvider, []byte(meta.WebhookSecret))
		if err != nil {
			return fmt.Errorf("onboard: encrypt webhook_secret: %w", err)
		}
		webhookSecretEnc = ct
	}

	appID := meta.InstallationID
	// BOOP-26 / #461: the new tenant's limits come from the
	// plan ladder (internal/store/pricing.go) — the same
	// table docs/pricing.md publishes. #462: Free is for
	// public repositories only, so the stamp is Free when
	// every repo the install carries is public; any private
	// repo (or no repo list at all) stamps the paid entry
	// tier, Team. The webhook path re-checks visibility per
	// delivery (resolveIntentFromDelivery), so a Free tenant
	// that later adds a private repo simply gets no runs
	// there — never a silent upgrade.
	spec := store.PlanSpecFor(store.PlanTeam)
	if freeEligible(meta.Repositories) {
		spec = store.PlanSpecFor(store.PlanFree)
	}
	// #464 defaults: new paid tenants draw on the bundled
	// platform allowance; Free is BYOK-only. A reinstall must
	// never flip a stored choice, so an existing row's mode
	// rides through untouched (empty preserves via the
	// upsert's COALESCE contract).
	billingMode := store.BillingModePlatform
	if spec.Plan == store.PlanFree {
		billingMode = store.BillingModeBYOK
	}
	// The lookup distinguishes "no row yet" from "the store
	// could not answer". Only the first may fall through to
	// the recomputed default above: on any other error the
	// upsert would write that non-empty default over a
	// stored BYOK choice, so a transient store error on a
	// redelivery would silently flip the tenant to platform.
	// Fail closed instead (the submit gate's rule): return
	// the error and let GitHub redeliver.
	planChanged := false
	if existing, gerr := h.store.GetTenant(ctx, meta.AccountLogin); gerr == nil {
		billingMode = existing.BillingMode
		planChanged = existing.Plan != spec.Plan
	} else if !errors.Is(gerr, store.ErrUnknownTenant) {
		return fmt.Errorf("onboard: lookup existing tenant: %w", gerr)
	}
	tenant := store.Tenant{
		ID:                       meta.AccountLogin,
		DisplayName:              meta.AccountLogin,
		Plan:                     spec.Plan,
		BillingMode:              billingMode,
		GitHubAppID:              &appID,
		GitHubAppClientID:        meta.ClientID,
		GitHubAppClientSecretEnc: clientSecretEnc,
		WebhookSecretEnc:         webhookSecretEnc,
		// BOOP-46: the well-known CLI client id rides onto
		// the row at install time so `boop auth login` works
		// against the tenant from day one. The allow-list is
		// operator-editable (public client ids, not secrets).
		AllowedCLIClientIDs: []string{store.WellKnownCLIClientID},
		// The spec's values ride onto the row so the
		// priority class and BOOP-14 PVC sizing match
		// the tier. The display name defaults to the
		// account login so the
		// dashboard's tenant list shows something useful
		// until the admin lands on /t/<slug>/settings and
		// renames it.
		PriorityClass:  spec.PriorityClass,
		StorageQuotaGB: spec.StorageQuotaGB,
	}
	row, err := h.store.UpsertTenant(ctx, tenant)
	if err != nil {
		return fmt.Errorf("onboard: upsert tenant: %w", err)
	}

	// #461: the grandfather price lock ends with the plan it
	// was granted on. UpsertTenant's COALESCE contract keeps
	// a stored override across nil-override upserts (so a
	// same-plan redelivery cannot drop it), which means a
	// re-stamp onto a different plan must clear it explicitly
	// — otherwise a Free row would keep reporting the $15
	// lock. The off-Team clause also mops up a lock a failed
	// clear left behind on an earlier redelivery.
	if row.PriceOverrideUSD != nil && (planChanged || spec.Plan != store.PlanTeam) {
		if err := h.store.ClearTenantPriceOverride(ctx, row.ID); err != nil {
			return fmt.Errorf("onboard: clear price override after plan change: %w", err)
		}
		row.PriceOverrideUSD = nil
	}

	// BOOP-114: a new signup connects but does not run. The row
	// lands paused so the admin tenant list is the queue; the
	// Info line names the tenant and the installer so the queue
	// is greppable. PauseTenant — not the upsert's paused column
	// — is the writer (BOOP-113).
	if newTenantOnly {
		if err := h.store.PauseTenant(ctx, meta.AccountLogin, true); err != nil {
			return fmt.Errorf("onboard: pause new tenant: %w", err)
		}
		row.Paused = true
		h.logger.Info("signup provisioned deactivated; waiting on operator resume",
			"tenant", meta.AccountLogin, "installer", meta.SenderLogin, "installation", meta.InstallationID)
	}

	// BOOP-23: admin membership for the installing
	// user. UpsertMembership is idempotent on
	// (tenant_id, user_id); a re-delivered `created`
	// event lands on the same row. github_login is the
	// sender's GitHub login so the dashboard's members
	// list renders even before the user logs in via
	// OAuth (BOOP-24).
	if meta.SenderID != 0 && meta.SenderLogin != "" {
		m := store.Membership{
			TenantID:    meta.AccountLogin,
			UserID:      meta.SenderID,
			Role:        store.RoleAdmin,
			GitHubLogin: meta.SenderLogin,
		}
		if _, err := h.store.UpsertMembership(ctx, m); err != nil {
			return fmt.Errorf("onboard: upsert membership: %w", err)
		}
	}

	// BOOP-23: per-repo onboarding. The
	// OnboardTenantRepo helper is the BOOP-14 entry
	// point; it creates the PVC, Lease, and init Job
	// and writes the tenant_repos row. We call it once
	// per repo in the install payload. A repo that
	// already has a tenant_repo row falls through to
	// the helper's already-exists-tolerant path so a
	// re-delivery does not duplicate K8s objects.
	//
	// BOOP-114: a paused tenant gets the tenant_repos row only
	// (no PVC, Lease, or init Job) — the resume endpoint
	// provisions anything whose onboarding_state is not ready.
	// The row is written only when missing so a paused LIVE
	// tenant's ready rows keep their PVC / Lease names
	// (UpsertTenantRepo's conflict clause overwrites them).
	for _, r := range meta.Repositories {
		if r.Owner == "" || r.Name == "" {
			continue
		}
		if row.Paused {
			if err := h.ensureTenantRepoRow(ctx, meta.AccountLogin, r.Owner, r.Name, r.DefaultBranch); err != nil {
				return fmt.Errorf("onboard: record repo %s/%s: %w", r.Owner, r.Name, err)
			}
			continue
		}
		if _, err := h.OnboardTenantRepo(ctx, meta.AccountLogin, r.Owner, r.Name, r.DefaultBranch); err != nil {
			return fmt.Errorf("onboard: onboard repo %s/%s: %w", r.Owner, r.Name, err)
		}
	}
	return nil
}

// ensureTenantRepoRow records the (tenant, owner, name) triple
// the install payload carried, without provisioning anything:
// no PVC, no Lease, no init Job. The row lands in the pending
// state so pauseTenant's resume branch — which provisions every
// repo whose onboarding_state is not ready — picks it up at
// activation.
//
// defaultBranch is the repository's default branch from the
// installation payload (BOOP-394); it lands on the row so the
// resume branch provisions onto the correct ref.
//
// An existing row is left untouched: an operator-paused live
// tenant's rows carry PVC / Lease names and a ready (or
// in-flight provisioning) state that must survive the webhook.
func (h *Handler) ensureTenantRepoRow(ctx context.Context, tenantID, owner, name, defaultBranch string) error {
	if _, err := h.store.GetTenantRepo(ctx, tenantID, owner, name); err == nil {
		return nil
	} else if !errors.Is(err, store.ErrUnknownTenantRepo) {
		return fmt.Errorf("read tenant_repo: %w", err)
	}
	if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            name,
		DefaultBranch:   defaultBranch,
		OnboardingState: store.OnboardingPending,
	}); err != nil {
		return fmt.Errorf("upsert tenant_repo: %w", err)
	}
	return nil
}

// handleLegacyInstallation is the free-signup PoC branch:
// an `installation` event delivered to /webhook/legacy by
// the PLATFORM App (BOOP-22 route). The per-tenant path
// above assumes the per-tenant App's own webhook secret
// fired the delivery, which stock GitHub still does not
// provide — a fresh signup's installation arrives through
// this branch instead.
//
// The branch reuses onboardTenantFromInstallation with
// credentials supplied by the platform App: when the payload
// carries no client_id / client_secret (stock GitHub's
// shape), the platform App's values ride an explicit
// credentials override so the tenant's login leg (BOOP-24)
// resolves immediately, and a fresh row also carries
// WEBHOOK_SECRET as its webhook secret so its first PR event
// HMAC-verifies instead of landing in the 503-retry limb.
// An existing row's blob is never rewritten (the COALESCE
// contract + the empty-override rule above).
//
// A 503 with "platform OAuth not configured" makes GitHub
// retry, so a deployment that boots before the boop-secrets
// PLATFORM_OAUTH_* keys land self-heals on redelivery.
func (h *Handler) handleLegacyInstallation(ctx context.Context, w http.ResponseWriter, deliveryID string, body []byte) {
	meta, handled, err := parseInstallation(body)
	if err != nil {
		h.logger.Warn("parse legacy installation", "delivery", deliveryID, "err", err)
		http.Error(w, "parse installation", http.StatusBadRequest)
		return
	}
	if !handled {
		h.logger.Debug("ignored legacy installation action", "delivery", deliveryID, "action", meta.Action)
		writeAck(w, "ignored", "installation action not handled", deliveryID)
		return
	}
	if h.store == nil {
		// Data layer disabled: the free-signup PoC is a
		// no-op. Ack so GitHub does not retry forever.
		h.logger.Warn("legacy installation: data layer disabled", "delivery", deliveryID)
		writeAck(w, "ignored", "data layer disabled", deliveryID)
		return
	}
	if meta.AccountLogin == "" {
		h.logger.Warn("legacy installation: empty account login", "delivery", deliveryID)
		http.Error(w, "empty account login", http.StatusBadRequest)
		return
	}
	if meta.AccountLogin == reservedTenantSlugLegacy {
		h.logger.Warn("legacy installation: reserved slug", "delivery", deliveryID)
		http.Error(w, "reserved tenant slug", http.StatusBadRequest)
		return
	}
	// Secret-presence probe: does this account already carry a
	// webhook blob? A missing blob on a fresh row is stamped from
	// WEBHOOK_SECRET below (the B1 contract), and — BOOP-114 —
	// "no row yet" is what marks the install as a NEW signup the
	// deactivation below applies to. An existing row (the homelab
	// seed, a queued signup, a resumed tenant) is never re-gated:
	// the activation state belongs to the admin queue, not to the
	// next webhook GitHub happens to send.
	known, kerr := h.store.HasWebhookSecret(ctx, meta.AccountLogin)
	if kerr != nil && !errors.Is(kerr, store.ErrUnknownTenant) {
		h.logger.Warn("legacy installation: secret presence", "delivery", deliveryID, "account", meta.AccountLogin, "err", kerr)
		http.Error(w, "onboard failed", http.StatusServiceUnavailable)
		return
	}
	// Stamp the credentials the row will live with. Stock
	// GitHub omitted all three fields; the overrides come from
	// the handler config. Because UpsertTenant follows the
	// "empty means no change" COALESCE contract, a zero
	// override field (and an empty wire field) leaves an
	// existing column untouched — the PoC preserves a seeded
	// row's blob while stamping a fresh row.
	//
	// Webhook secret (B1 fix): a legacy-onboarded row MUST
	// carry a secret its future deliveries verify against —
	// resolveVerifySecret resolves the row by installation id
	// and decrypts ITS blob, ignoring the env fallback. A row
	// that landed without one 503s every subsequent PR event
	// forever. The presence question rides the store's
	// HasWebhookSecret contract so the handler does not read
	// the column shape (round-2 F1). New rows (no blob yet)
	// get the platform App's shared WEBHOOK_SECRET; a seeded
	// row keeps its blob.
	clientID := firstNotEmpty(meta.ClientID, h.cfg.PlatformOAuthClientID)
	clientSecret := firstNotEmpty(meta.ClientSecret, h.cfg.PlatformOAuthClientSecret)
	if clientID == "" || clientSecret == "" {
		h.logger.Warn("legacy installation: platform OAuth not configured", "delivery", deliveryID, "account", meta.AccountLogin)
		http.Error(w, "platform OAuth not configured", http.StatusServiceUnavailable)
		return
	}
	creds := onboardingCredentials{ClientID: clientID, ClientSecret: clientSecret}
	// `known` doubles as the stamp predicate — nothing between
	// the probe above and here writes a secret, so a second
	// HasWebhookSecret round-trip would answer the same question.
	if !known {
		creds.WebhookSecret = h.cfg.WebhookSecret
	}
	if err := h.onboardTenantFromInstallation(ctx, meta, creds, !known); err != nil {
		h.logger.Error("legacy onboarding", "delivery", deliveryID, "account", meta.AccountLogin, "err", err)
		http.Error(w, "onboard failed", http.StatusInternalServerError)
		return
	}
	// F2: the setup JWT is NOT minted here. The legacy branch's
	// response goes to GitHub, never to a browser that would
	// read X-Boop-Session-Setup — the /signup/done page picks
	// the flow up through /api/signup/status →
	// /auth/tenant/<slug>/login instead. A failed mint would
	// only 500 a webhook nobody needed the header for.
	h.logger.Info("legacy onboarding complete", "delivery", deliveryID, "account", meta.AccountLogin, "sender", meta.SenderLogin, "plan", string(store.PlanTeam))
	writeAck(w, "accepted", "tenant onboarded", deliveryID)
}

// onboardingCredentials rides explicit fallbacks into
// onboardTenantFromInstallation: zero fields leave the matching
// column untouched (the UpsertTenant COALESCE contract). The
// per-tenant path passes the zero value; the legacy path passes
// the platform App's OAuth surface (and WEBHOOK_SECRET on a
// fresh row). Keeping it a parameter keeps parseInstallation's
// output shape equal to the wire payload — no mid-flight
// mutation that a future caller would trip over (F4).
type onboardingCredentials struct {
	ClientID      string
	ClientSecret  string
	WebhookSecret string
}

// firstNotEmpty returns the first non-empty argument.
func firstNotEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// syncRepositoriesEvent is the shared sync + ack leg both
// webhook paths ride for `installation_repositories`
// deliveries (F5): the per-tenant path no longer keeps its own
// inline copy, so new repo transitions land in one place.
// Callers hand in the meta they already parsed, so a delivery
// is decoded exactly once along each path (round-2 O1).
func (h *Handler) syncRepositoriesEvent(ctx context.Context, w http.ResponseWriter, deliveryID, tenantID string, meta installationMeta) {
	if err := h.syncInstallationRepositories(ctx, tenantID, meta); err != nil {
		h.logger.Error("sync repositories", "delivery", deliveryID, "tenant", tenantID, "err", err)
		http.Error(w, "sync repositories failed", http.StatusInternalServerError)
		return
	}
	writeAck(w, "accepted", "repositories synced", deliveryID)
}

// syncInstallationRepositories handles the BOOP-23
// `installation_repositories` event: for each added
// repo, OnboardTenantRepo (PVC + Lease + init Job); for
// each removed repo, delete the tenant_repos row. The
// receiver does not delete the PVC synchronously — the
// init Job's PVC is shared with future reviews and a
// stray delete would race an in-flight run. The
// receiver logs a follow-up so an operator sees the
// intent; the actual PVC GC is operator-driven via
// the dashboard's tenant settings page (a future
// follow-up).
//
// The two halves are best-effort per repo: a failure
// on one repo is logged but does not stop the loop, so
// a transient K8s API hiccup on the first repo does not
// strand the rest of the add/remove list.
func (h *Handler) syncInstallationRepositories(ctx context.Context, tenantID string, meta installationMeta) error {
	// BOOP-114: a paused tenant records added repos without
	// provisioning them — the resume endpoint provisions
	// everything not yet ready at activation, so nothing runs
	// (no PVC, Lease, or init Job) until an operator says so.
	paused := false
	if t, err := h.store.GetTenant(ctx, tenantID); err != nil {
		// The tenant row was just verified by the caller
		// (the slug or the membership path); an unknown
		// row here would be a mid-flight delete. Fail
		// open on the read — matching the loop's
		// log-and-continue contract below — rather than
		// 500 a delivery GitHub would only redeliver.
		h.logger.Warn("read tenant for repo sync", "tenant", tenantID, "err", err)
	} else {
		paused = t.Paused
	}
	for _, r := range meta.RepositoriesAdded {
		if r.Owner == "" || r.Name == "" {
			continue
		}
		if paused {
			if err := h.ensureTenantRepoRow(ctx, tenantID, r.Owner, r.Name, r.DefaultBranch); err != nil {
				h.logger.Warn("record paused tenant repo", "tenant", tenantID, "owner", r.Owner, "name", r.Name, "err", err)
			}
			continue
		}
		if _, err := h.OnboardTenantRepo(ctx, tenantID, r.Owner, r.Name, r.DefaultBranch); err != nil {
			h.logger.Warn("add tenant repo", "tenant", tenantID, "owner", r.Owner, "name", r.Name, "err", err)
		}
	}
	for _, r := range meta.RepositoriesRemoved {
		if r.Owner == "" || r.Name == "" {
			continue
		}
		if err := h.store.RemoveTenantRepo(ctx, tenantID, r.Owner, r.Name); err != nil {
			h.logger.Warn("remove tenant repo", "tenant", tenantID, "owner", r.Owner, "name", r.Name, "err", err)
			continue
		}
		h.logger.Info("tenant repo removed; PVC cleanup is operator-driven", "tenant", tenantID, "owner", r.Owner, "name", r.Name)
	}
	return nil
}

// SessionClaims and SessionTenantClaim are the BOOP-23 /
// BOOP-24 session JWT shapes. The implementation moved to
// internal/auth (BOOP-24) — the webhook package mints
// through auth.SessionManager so the install header and the
// OAuth callback produce byte-identical tokens — and the
// aliases keep this package's public surface (and the
// install-flow tests' decodeSessionJWT helper) stable.
type (
	SessionClaims      = auth.SessionClaims
	SessionTenantClaim = auth.SessionTenantClaim
)

// mintSessionJWT delegates to the shared auth.SessionManager.
// See internal/auth/session.go for the claim shape, the 24h
// TTL, and the jti semantics the revocation list (BOOP-24)
// keys on.
func (h *Handler) mintSessionJWT(tenantID string, userID int64, role store.Role) (string, error) {
	if h.sessions == nil {
		return "", errors.New("mint session jwt: session manager not configured")
	}
	return h.sessions.Mint(tenantID, userID, role)
}

// GetID is a nil-safe getter for the payload's
// installation id. Used in the parse path so the
// nil-check happens once.
func (i *installationPayloadInst) GetID() int64 {
	if i == nil || i.ID == nil {
		return 0
	}
	return *i.ID
}

// GetID is a nil-safe getter for the payload's sender
// id. Used in the parse path so the nil-check happens
// once.
func (u *installationPayloadUser) GetID() int64 {
	if u == nil || u.ID == nil {
		return 0
	}
	return *u.ID
}

// GetDefaultBranch is a nil-safe getter for the
// payload's repo default_branch. Falls back to "main"
// so the onboarding handler can persist a usable
// value when GitHub omits the field (older payloads,
// user-installed Apps).
func (r *installationPayloadRep) GetDefaultBranch() string {
	if r == nil || r.DefaultBranch == nil || *r.DefaultBranch == "" {
		return "main"
	}
	return *r.DefaultBranch
}
