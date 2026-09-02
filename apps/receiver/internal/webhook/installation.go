package webhook

// BOOP-241: per-tenant GitHub App onboarding.
//
// When a tenant installs the BoopPr GitHub App on their
// org, GitHub fires the `installation` event to the App's
// webhook URL. For BOOP-241 the receiver reads the same
// event at the per-tenant /webhook/{slug} path the
// BOOP-240 router created for that slug. The HMAC verify
// runs against the tenant's encrypted webhook secret
// (decrypted via BOOP-212's KMS provider), the same flow
// a pull_request webhook lands in. The handler is what
// turns a fresh install into a usable tenant row, a
// per-repo PVC + Lease + init Job (BOOP-214), an admin
// tenant_memberships row (BOOP-211), and a 24-hour
// session JWT in the X-Boop-Session-Setup response
// header so the installer's browser lands on
// /t/<slug>/home authenticated without a second login.
//
// The shared (homelab) App's install event keeps landing
// at /webhook/legacy (BOOP-240d); the legacy handler
// verifies against cfg.WebhookSecret and acks the
// delivery, never triggering onboarding. Two coexisting
// webhook paths is the BOOP-241e migration window — the
// legacy path drops in a follow-up once every homelab
// install has been migrated to a per-tenant App.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// installationMeta is the slice of the installation
// payload the onboarding handler needs. The fields are
// deliberately narrow: the receiver persists only what
// later tickets (BOOP-273 tenant config, BOOP-274 PRs /
// reports, BOOP-275 admin) read. The full payload is on
// the wire but storing the rest is wasted bytes and a
// slow SELECT on every dashboard refresh.
//
// account_login is the GitHub login (org slug for an
// Organisation install, user login for a User install)
// and is the load-bearing tenant id — the BOOP-240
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
// triple the onboarding handler walks. Other fields
// (private, fork, archived) are not persisted today.
type installationRepo struct {
	Owner         string
	Name          string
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
		out = append(out, installationRepo{
			Owner:         *r.Owner.Login,
			Name:          *r.Name,
			DefaultBranch: r.GetDefaultBranch(),
		})
	}
	return out
}

// handleInstallation is the BOOP-241 entry point for the
// per-tenant webhook when the event is `installation`.
// The slug argument is the BOOP-240 routing result; the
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
//     add / remove each repo via BOOP-214 / BOOP-215.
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
		if err := h.onboardTenantFromInstallation(ctx, meta); err != nil {
			h.logger.Error("onboard tenant from installation", "delivery", deliveryID, "tenant", tenantID, "err", err)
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
		if err := h.syncInstallationRepositories(ctx, tenantID, meta); err != nil {
			h.logger.Error("sync installation repositories", "delivery", deliveryID, "tenant", tenantID, "err", err)
			http.Error(w, "sync repositories failed", http.StatusInternalServerError)
			return
		}
		writeAck(w, "accepted", "repositories synced", deliveryID)
	}
}

// onboardTenantFromInstallation is the BOOP-241b/c/d
// core: encrypt the per-tenant credentials, upsert the
// tenants row, run OnboardTenantRepo for each repo,
// upsert the admin tenant_memberships row.
//
// The function is idempotent on re-call. The first
// install on a fresh tenant walks every branch; a
// re-delivered `updated` event finds the tenant row
// already present and re-upserts metadata without
// re-creating PVC / Lease / init Jobs (the per-repo
// upsert is the only durable side effect on the
// repeated path; OnboardTenantRepo is already-exists
// tolerant).
func (h *Handler) onboardTenantFromInstallation(ctx context.Context, meta installationMeta) error {
	if h.store == nil {
		return errors.New("onboard: data layer disabled")
	}
	if h.kmsProvider == nil {
		return errors.New("onboard: kms provider not configured")
	}
	if meta.AccountLogin == "" {
		return errors.New("onboard: empty account login")
	}

	// BOOP-241b: encrypt the credentials GitHub
	// delivered. Empty values are preserved as nil bytes
	// (the upsert path treats them as "no change for
	// this column") so a re-delivered `updated` payload
	// with no client_secret field does not blank the
	// existing blob.
	var clientSecretEnc, webhookSecretEnc []byte
	if meta.ClientSecret != "" {
		ct, err := h.kmsProvider.Encrypt(ctx, []byte(meta.ClientSecret))
		if err != nil {
			return fmt.Errorf("onboard: encrypt client_secret: %w", err)
		}
		clientSecretEnc = ct
	}
	if meta.WebhookSecret != "" {
		ct, err := h.kmsProvider.Encrypt(ctx, []byte(meta.WebhookSecret))
		if err != nil {
			return fmt.Errorf("onboard: encrypt webhook_secret: %w", err)
		}
		webhookSecretEnc = ct
	}

	appID := meta.InstallationID
	tenant := store.Tenant{
		ID:                       meta.AccountLogin,
		DisplayName:              meta.AccountLogin,
		Plan:                     store.PlanSolo,
		GitHubAppID:              &appID,
		GitHubAppClientID:        meta.ClientID,
		GitHubAppClientSecretEnc: clientSecretEnc,
		WebhookSecretEnc:         webhookSecretEnc,
		// BOOP-241 onboarding lands new tenants on the
		// `solo` plan by default. The plan ladder upgrade
		// (BOOP-260) is the path to power_solo / team /
		// enterprise. The display_name defaults to the
		// account login so the dashboard's tenant list
		// shows something useful until the admin lands
		// on /t/<slug>/settings and renames it.
		PriorityClass:  "boop-low",
		StorageQuotaGB: 10,
	}
	if _, err := h.store.UpsertTenant(ctx, tenant); err != nil {
		return fmt.Errorf("onboard: upsert tenant: %w", err)
	}

	// BOOP-241d: admin membership for the installing
	// user. UpsertMembership is idempotent on
	// (tenant_id, user_id); a re-delivered `created`
	// event lands on the same row. github_login is the
	// sender's GitHub login so the dashboard's members
	// list renders even before the user logs in via
	// OAuth (BOOP-250).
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

	// BOOP-241c: per-repo onboarding. The
	// OnboardTenantRepo helper is the BOOP-214b entry
	// point; it creates the PVC, Lease, and init Job
	// and writes the tenant_repos row. We call it once
	// per repo in the install payload. A repo that
	// already has a tenant_repo row falls through to
	// the helper's already-exists-tolerant path so a
	// re-delivery does not duplicate K8s objects.
	for _, r := range meta.Repositories {
		if r.Owner == "" || r.Name == "" {
			continue
		}
		if _, err := h.OnboardTenantRepo(ctx, meta.AccountLogin, r.Owner, r.Name); err != nil {
			return fmt.Errorf("onboard: onboard repo %s/%s: %w", r.Owner, r.Name, err)
		}
	}
	return nil
}

// syncInstallationRepositories handles the BOOP-241f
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
	for _, r := range meta.RepositoriesAdded {
		if r.Owner == "" || r.Name == "" {
			continue
		}
		if _, err := h.OnboardTenantRepo(ctx, tenantID, r.Owner, r.Name); err != nil {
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

// SessionClaims is the BOOP-241 / BOOP-250 session JWT
// shape. The fields are minimal — the dashboard reads
// sub, tenants, exp, iat, and jti; everything else is
// noise. The struct is shared with BOOP-250 (which
// mints the same shape on /auth/tenant/<slug>/callback);
// keeping the wire shape identical here means the
// dashboard's auth middleware (BOOP-250d) can verify
// the onboarding JWT without a second code path.
//
// jti is the random per-token identifier the revocation
// list (BOOP-250c) keys on. We mint a fresh jti on every
// issue so a replayed JWT (stolen from the installer's
// browser session) can be revoked independently of the
// signing secret.
type SessionClaims struct {
	Tenants []SessionTenantClaim `json:"tenants"`
	jwt.RegisteredClaims
}

// SessionTenantClaim is the per-tenant entry inside the
// session JWT. The dashboard's RBAC middleware (BOOP-251)
// reads `role` and gates `/api/tenants/<id>/*` calls
// accordingly.
type SessionTenantClaim struct {
	ID   string `json:"id"`
	Role string `json:"role"`
}

// sessionJWTTTL is the lifetime of a session JWT minted
// by the installation handler. 24 hours matches
// BOOP-250's "24h expiry, refresh-on-use" contract. A
// refresh pass is BOOP-250e's job; the install JWT is a
// one-shot token that the onboarding page exchanges for
// the cookie immediately.
const sessionJWTTTL = 24 * time.Hour

// mintSessionJWT issues a 24h HS256 JWT for the given
// tenant + user pair. The signing secret is
// cfg.SessionJWTSecret (sourced from
// BOOP_SESSION_JWT_SECRET in main.go). The secret must
// be non-empty — the receiver refuses to start without
// it (a misconfigured cluster must not silently ship
// un-signed JWTs).
//
// The role parameter is recorded on the tenant claim so
// the dashboard's RBAC middleware (BOOP-251) does not
// need a second DB lookup on the install JWT.
//
// jti is a 16-byte random hex string. The revocation
// list (BOOP-250c) drops it from the in-memory allow
// list on /auth/logout; a stolen install JWT can be
// revoked by blacklisting the jti without rotating the
// signing secret.
func (h *Handler) mintSessionJWT(tenantID string, userID int64, role store.Role) (string, error) {
	if h.cfg.SessionJWTSecret == "" {
		return "", errors.New("mint session jwt: BOOP_SESSION_JWT_SECRET is unset")
	}
	if tenantID == "" {
		return "", errors.New("mint session jwt: empty tenant_id")
	}
	if userID == 0 {
		return "", errors.New("mint session jwt: zero user_id")
	}
	jti, err := randomHex(16)
	if err != nil {
		return "", fmt.Errorf("mint session jwt: jti: %w", err)
	}
	now := time.Now().UTC()
	claims := SessionClaims{
		Tenants: []SessionTenantClaim{{ID: tenantID, Role: string(role)}},
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   strconv.FormatInt(userID, 10),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(sessionJWTTTL)),
			ID:        jti,
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := tok.SignedString([]byte(h.cfg.SessionJWTSecret))
	if err != nil {
		return "", fmt.Errorf("mint session jwt: sign: %w", err)
	}
	return signed, nil
}

// randomHex returns a random n-byte hex string. n is
// the number of random bytes (the hex output is 2n
// chars). Used to mint the per-token jti that the
// session revocation list keys on.
func randomHex(n int) (string, error) {
	if n <= 0 {
		return "", errors.New("randomHex: non-positive length")
	}
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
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
