package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// BOOP-23: a canonical GitHub App install payload
// (organisation, three repos, full credentials). Tests
// build on top of this so a future schema tweak touches
// one place; every payload field except `action` is
// fixed across the test suite.
const sampleInstallationCreatedBody = `{
	"action": "created",
	"installation": {
		"id": 1234567,
		"client_id": "Iv1.abc123def456",
		"client_secret": "encrypted-client-secret-from-github",
		"webhook_secret": "encrypted-webhook-secret-from-github",
		"account": {
			"id": 9999,
			"login": "qubitquilt",
			"type": "Organization"
		}
	},
	"sender": {
		"id": 4242,
		"login": "alice"
	},
	"repositories": [
		{"name": "boop", "owner": {"login": "qubitquilt"}, "default_branch": "main"},
		{"name": "runner", "owner": {"login": "qubitquilt"}, "default_branch": "main"},
		{"name": "infra", "owner": {"login": "qubitquilt"}, "default_branch": "develop"}
	]
}`

// BOOP-23: a `created` install payload with a
// single repo. Used by the
// `installation_repositories` follow-up tests so the
// add / remove events land on a known starting state.
const sampleInstallationSingleRepoBody = `{
	"action": "created",
	"installation": {
		"id": 1234567,
		"client_id": "Iv1.abc123def456",
		"client_secret": "encrypted-client-secret-from-github",
		"webhook_secret": "encrypted-webhook-secret-from-github",
		"account": {"id": 9999, "login": "qubitquilt", "type": "Organization"}
	},
	"sender": {"id": 4242, "login": "alice"},
	"repositories": [
		{"name": "boop", "owner": {"login": "qubitquilt"}, "default_branch": "main"}
	]
}`

// BOOP-23: parseInstallation accepts the
// `installation.created` payload. The fields the handler
// persists (account_login, sender, client_id, repos)
// come through with the expected types.
func TestParseInstallation_Created(t *testing.T) {
	meta, handled, err := parseInstallation([]byte(sampleInstallationCreatedBody))
	if err != nil {
		t.Fatalf("parseInstallation: %v", err)
	}
	if !handled {
		t.Fatal("handled = false, want true")
	}
	if meta.Action != "created" {
		t.Errorf("action = %q, want created", meta.Action)
	}
	if meta.AccountLogin != "qubitquilt" {
		t.Errorf("account_login = %q, want qubitquilt", meta.AccountLogin)
	}
	if meta.AccountType != "Organization" {
		t.Errorf("account_type = %q, want Organization", meta.AccountType)
	}
	if meta.InstallationID != 1234567 {
		t.Errorf("installation_id = %d, want 1234567", meta.InstallationID)
	}
	if meta.SenderID != 4242 {
		t.Errorf("sender_id = %d, want 4242", meta.SenderID)
	}
	if meta.SenderLogin != "alice" {
		t.Errorf("sender_login = %q, want alice", meta.SenderLogin)
	}
	if meta.ClientID != "Iv1.abc123def456" {
		t.Errorf("client_id = %q", meta.ClientID)
	}
	if meta.ClientSecret != "encrypted-client-secret-from-github" {
		t.Errorf("client_secret = %q", meta.ClientSecret)
	}
	if meta.WebhookSecret != "encrypted-webhook-secret-from-github" {
		t.Errorf("webhook_secret = %q", meta.WebhookSecret)
	}
	if len(meta.Repositories) != 3 {
		t.Fatalf("repos = %d, want 3", len(meta.Repositories))
	}
	wantRepos := []installationRepo{
		{Owner: "qubitquilt", Name: "boop", DefaultBranch: "main"},
		{Owner: "qubitquilt", Name: "runner", DefaultBranch: "main"},
		{Owner: "qubitquilt", Name: "infra", DefaultBranch: "develop"},
	}
	for i, want := range wantRepos {
		got := meta.Repositories[i]
		if got != want {
			t.Errorf("repo[%d] = %+v, want %+v", i, got, want)
		}
	}
}

// BOOP-23: `updated` lands on the same parse path and
// preserves the empty credentials (so the upsert does
// not blank the existing encrypted blobs).
func TestParseInstallation_UpdatedOmitsCredentials(t *testing.T) {
	body := `{
		"action": "updated",
		"installation": {
			"id": 1234567,
			"account": {"login": "qubitquilt", "type": "Organization"}
		},
		"sender": {"id": 4242, "login": "alice"}
	}`
	meta, handled, err := parseInstallation([]byte(body))
	if err != nil {
		t.Fatalf("parseInstallation: %v", err)
	}
	if !handled {
		t.Fatal("handled = false, want true")
	}
	if meta.Action != "updated" {
		t.Errorf("action = %q, want updated", meta.Action)
	}
	if meta.ClientSecret != "" || meta.WebhookSecret != "" || meta.ClientID != "" {
		t.Errorf("credentials leaked into updated payload: %+v", meta)
	}
}

// BOOP-23: `installation_repositories` events use the
// top-level `repositories_added` / `repositories_removed`
// arrays and the actions `added` / `removed`.
func TestParseInstallation_RepositoriesAdded(t *testing.T) {
	body := `{
		"action": "added",
		"installation": {"id": 7, "account": {"login": "qubitquilt"}},
		"sender": {"id": 4242, "login": "alice"},
		"repositories_added": [
			{"name": "newrepo", "owner": {"login": "qubitquilt"}, "default_branch": "main"}
		],
		"repositories_removed": []
	}`
	meta, handled, err := parseInstallation([]byte(body))
	if err != nil {
		t.Fatalf("parseInstallation: %v", err)
	}
	if !handled {
		t.Fatal("handled = false, want true")
	}
	if meta.Action != "added" {
		t.Errorf("action = %q, want added", meta.Action)
	}
	if len(meta.RepositoriesAdded) != 1 || meta.RepositoriesAdded[0].Name != "newrepo" {
		t.Errorf("repos_added = %+v", meta.RepositoriesAdded)
	}
	if len(meta.RepositoriesRemoved) != 0 {
		t.Errorf("repos_removed = %+v, want empty", meta.RepositoriesRemoved)
	}
}

// BOOP-23: parse rejects the unhandled actions the
// receiver acks as ignored (deleted / suspend /
// unsuspend). The handler returns (zero, false) and
// the caller writes an ignored ack.
func TestParseInstallation_IgnoresDeleted(t *testing.T) {
	body := `{"action":"deleted","installation":{"id":1,"account":{"login":"x"}}}`
	if _, handled, err := parseInstallation([]byte(body)); err != nil {
		t.Fatalf("err: %v", err)
	} else if handled {
		t.Errorf("deleted action should be unhandled")
	}
}

// BOOP-23: parse rejects malformed JSON and missing
// fields. Each failure mode returns an error so the
// caller can 400.
func TestParseInstallation_Malformed(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"not json", "{"},
		{"missing action", `{"installation":{"id":1,"account":{"login":"x"}}}`},
		{"missing installation", `{"action":"created"}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, _, err := parseInstallation([]byte(c.body)); err == nil {
				t.Errorf("parseInstallation(%q) = nil, want error", c.body)
			}
		})
	}
}

// BOOP-23: the full happy path — a `created` install
// drives the tenant row, encrypted credentials, the
// admin membership, the per-repo K8s objects, and
// returns a session JWT in the X-Boop-Session-Setup
// response header. This is the exit criterion the
// ticket names.
func TestHandleInstallation_OnboardCreated(t *testing.T) {
	ctx := context.Background()
	st := storetest.Open(t)

	h, kube := newOnboardingHandler(t)
	h.store = st
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	h.cfg.TargetNamespace = "dev-tools"
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-001", "qubitquilt", "qubitquilt", []byte(sampleInstallationCreatedBody))

	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}
	jwtStr := w.Header().Get("X-Boop-Session-Setup")
	if jwtStr == "" {
		t.Fatal("X-Boop-Session-Setup header missing on created install")
	}

	// Tenant row exists with the encrypted credentials.
	tenant, err := st.GetTenant(ctx, "qubitquilt")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.DisplayName != "qubitquilt" {
		t.Errorf("display_name = %q, want qubitquilt", tenant.DisplayName)
	}
	if tenant.GitHubAppID == nil || *tenant.GitHubAppID != 1234567 {
		t.Errorf("github_app_id = %v, want 1234567", tenant.GitHubAppID)
	}
	if tenant.GitHubAppClientID != "Iv1.abc123def456" {
		t.Errorf("client_id = %q", tenant.GitHubAppClientID)
	}
	if string(tenant.GitHubAppClientSecretEnc) != "encrypted-client-secret-from-github" {
		t.Errorf("client_secret_enc = %q", tenant.GitHubAppClientSecretEnc)
	}
	if string(tenant.WebhookSecretEnc) != "encrypted-webhook-secret-from-github" {
		t.Errorf("webhook_secret_enc = %q", tenant.WebhookSecretEnc)
	}
	if tenant.Plan != store.PlanFree {
		t.Errorf("plan = %q, want solo", tenant.Plan)
	}

	// Admin membership for the sender.
	mem, err := st.GetMembership(ctx, "qubitquilt", 4242)
	if err != nil {
		t.Fatalf("get membership: %v", err)
	}
	if mem.Role != store.RoleAdmin {
		t.Errorf("role = %q, want admin", mem.Role)
	}
	if mem.GitHubLogin != "alice" {
		t.Errorf("github_login = %q, want alice", mem.GitHubLogin)
	}

	// Per-repo rows + K8s PVC + Lease.
	repos, err := st.ListTenantRepos(ctx, "qubitquilt")
	if err != nil {
		t.Fatalf("list tenant_repos: %v", err)
	}
	if len(repos) != 3 {
		t.Fatalf("repos = %d, want 3: %+v", len(repos), repos)
	}
	// BOOP-394: the payload's default_branch lands on the row
	// and the init Job. The sample's infra repo defaults to
	// develop — the installation path must record it, not a
	// hardcoded main.
	infra, err := st.GetTenantRepo(ctx, "qubitquilt", "qubitquilt", "infra")
	if err != nil {
		t.Fatalf("get infra repo: %v", err)
	}
	if infra.DefaultBranch != "develop" {
		t.Errorf("infra default_branch = %q, want develop", infra.DefaultBranch)
	}
	infraJob, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-qubitquilt-qubitquilt-infra", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get infra init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, infraJob); baseRef != "develop" {
		t.Errorf("infra PR_BASE_REF = %q, want develop", baseRef)
	}
	pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(ctx, "boop-qubitquilt-qubitquilt-boop", metav1.GetOptions{})
	if err != nil {
		t.Errorf("pvc not created: %v", err)
	} else if pvc.Name != "boop-qubitquilt-qubitquilt-boop" {
		t.Errorf("pvc name = %q", pvc.Name)
	}
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-qubitquilt-qubitquilt-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Errorf("lease not created: %v", err)
	} else if lease.Name != "boop-qubitquilt-qubitquilt-boop-lock" {
		t.Errorf("lease name = %q", lease.Name)
	}

	// JWT decodes with the same secret + carries the
	// expected claims.
	claims := decodeSessionJWT(t, jwtStr, "test-session-jwt-secret")
	if claims.Subject != "4242" {
		t.Errorf("sub = %q, want 4242", claims.Subject)
	}
	if len(claims.Tenants) != 1 {
		t.Fatalf("tenants = %d, want 1", len(claims.Tenants))
	}
	if claims.Tenants[0].ID != "qubitquilt" || claims.Tenants[0].Role != "admin" {
		t.Errorf("tenant claim = %+v", claims.Tenants[0])
	}
	if claims.ID == "" {
		t.Error("jti is empty")
	}
	if claims.ExpiresAt == nil || claims.ExpiresAt.Time.Sub(claims.IssuedAt.Time) != auth.SessionJWTTTL {
		t.Errorf("exp-iat = %v, want %v", claims.ExpiresAt.Time.Sub(claims.IssuedAt.Time), auth.SessionJWTTTL)
	}
}

// BOOP-23: a re-delivered `created` event finds the
// tenant row already present and re-upserts without
// duplicating K8s objects. The full onboarding path
// stays idempotent.
func TestHandleInstallation_OnboardIsIdempotent(t *testing.T) {
	ctx := context.Background()
	h, kube := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"

	w1 := httptest.NewRecorder()
	h.handleInstallation(ctx, w1, "delivery-001", "qubitquilt", "qubitquilt", []byte(sampleInstallationCreatedBody))
	if w1.Code >= 300 {
		t.Fatalf("first install: status %d body=%s", w1.Code, w1.Body.String())
	}

	w2 := httptest.NewRecorder()
	h.handleInstallation(ctx, w2, "delivery-002", "qubitquilt", "qubitquilt", []byte(sampleInstallationCreatedBody))
	if w2.Code >= 300 {
		t.Fatalf("re-install: status %d", w2.Code)
	}
	if got := w2.Header().Get("X-Boop-Session-Setup"); got == "" {
		t.Error("re-install: X-Boop-Session-Setup missing")
	}

	// Three PVCs, three Leases — no duplicates.
	pvcs, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list pvcs: %v", err)
	}
	if len(pvcs.Items) != 3 {
		t.Errorf("pvcs = %d, want 3 after re-install", len(pvcs.Items))
	}
	leases, err := kube.CoordinationV1().Leases("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list leases: %v", err)
	}
	if len(leases.Items) != 3 {
		t.Errorf("leases = %d, want 3 after re-install", len(leases.Items))
	}
}

// BOOP-23: an `updated` action upserts the tenant
// without re-emitting the session JWT. The header
// appears only on `created`.
func TestHandleInstallation_UpdatedDoesNotEmitJWT(t *testing.T) {
	ctx := context.Background()
	h, _ := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"

	body := `{
		"action": "updated",
		"installation": {
			"id": 1234567,
			"client_id": "Iv1.abc123def456",
			"account": {"login": "qubitquilt", "type": "Organization"}
		},
		"sender": {"id": 4242, "login": "alice"},
		"repositories": []
	}`
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-003", "qubitquilt", "qubitquilt", []byte(body))
	if w.Code >= 300 {
		t.Fatalf("status = %d", w.Code)
	}
	if got := w.Header().Get("X-Boop-Session-Setup"); got != "" {
		t.Errorf("updated: X-Boop-Session-Setup should be empty, got %q", got)
	}
	// Tenant still created.
	if _, err := h.store.GetTenant(ctx, "qubitquilt"); err != nil {
		t.Errorf("tenant missing after updated: %v", err)
	}
}

// BOOP-23: the slug in the URL and the
// account_login in the payload must agree. A mismatch
// is rejected at the boundary — a misrouted delivery
// cannot onboard the wrong tenant.
func TestHandleInstallation_RejectsSlugMismatch(t *testing.T) {
	ctx := context.Background()
	h, _ := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-004", "acme", "acme", []byte(sampleInstallationCreatedBody))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
	if !strings.Contains(w.Body.String(), "installation slug mismatch") {
		t.Errorf("body = %q, want slug-mismatch error", w.Body.String())
	}
}

// BOOP-23: `installation_repositories` with
// action=added runs OnboardTenantRepo for each new
// repo. The tenant + per-repo rows reflect the
// additions.
func TestHandleInstallation_RepositoriesAdded(t *testing.T) {
	ctx := context.Background()
	h, kube := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"

	// First, onboard the tenant with one repo.
	w0 := httptest.NewRecorder()
	h.handleInstallation(ctx, w0, "delivery-005", "qubitquilt", "qubitquilt", []byte(sampleInstallationSingleRepoBody))
	if w0.Code >= 300 {
		t.Fatalf("initial onboard: status %d body=%s", w0.Code, w0.Body.String())
	}

	// Then a repositories event adds runner.
	addBody := `{
		"action": "added",
		"installation": {"id": 1234567, "account": {"login": "qubitquilt"}},
		"sender": {"id": 4242, "login": "alice"},
		"repositories_added": [
			{"name": "runner", "owner": {"login": "qubitquilt"}, "default_branch": "main"}
		],
		"repositories_removed": []
	}`
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-006", "qubitquilt", "qubitquilt", []byte(addBody))
	if w.Code >= 300 {
		t.Fatalf("add: status %d", w.Code)
	}
	repos, err := h.store.ListTenantRepos(ctx, "qubitquilt")
	if err != nil {
		t.Fatalf("list repos: %v", err)
	}
	if len(repos) != 2 {
		t.Errorf("after add: repos = %d, want 2: %+v", len(repos), repos)
	}
	// New PVC + Lease for the runner repo.
	if _, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(ctx, "boop-qubitquilt-qubitquilt-runner", metav1.GetOptions{}); err != nil {
		t.Errorf("runner PVC not created: %v", err)
	}
}

// BOOP-114: a paused tenant's `installation_repositories` added
// event records the repo without provisioning it — no PVC, Lease,
// or init Job until an operator's resume runs the pass.
func TestHandleInstallation_RepositoriesAddedToPausedTenant(t *testing.T) {
	ctx := context.Background()
	h, kube := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"

	// Onboard the tenant, then pause it (the signup-queue state).
	w0 := httptest.NewRecorder()
	h.handleInstallation(ctx, w0, "delivery-paused-add-000", "qubitquilt", "qubitquilt", []byte(sampleInstallationSingleRepoBody))
	if w0.Code >= 300 {
		t.Fatalf("initial onboard: status %d body=%s", w0.Code, w0.Body.String())
	}
	if err := h.store.PauseTenant(ctx, "qubitquilt", true); err != nil {
		t.Fatalf("pause: %v", err)
	}

	addBody := `{
		"action": "added",
		"installation": {"id": 1234567, "account": {"login": "qubitquilt"}},
		"sender": {"id": 4242, "login": "alice"},
		"repositories_added": [
			{"name": "runner", "owner": {"login": "qubitquilt"}, "default_branch": "main"}
		],
		"repositories_removed": []
	}`
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-paused-add-001", "qubitquilt", "qubitquilt", []byte(addBody))
	if w.Code >= 300 {
		t.Fatalf("add: status %d", w.Code)
	}

	repos, err := h.store.ListTenantRepos(ctx, "qubitquilt")
	if err != nil {
		t.Fatalf("list repos: %v", err)
	}
	if len(repos) != 2 {
		t.Fatalf("after add: repos = %d, want 2: %+v", len(repos), repos)
	}
	// The added repo is recorded, not provisioned.
	runner := repos[1]
	if runner.Name != "runner" || runner.OnboardingState != store.OnboardingPending || runner.PVCName != "" {
		t.Errorf("runner row = %+v, want a pending row with no PVC", runner)
	}
	// And no K8s object appeared for it.
	if _, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(ctx, "boop-qubitquilt-qubitquilt-runner", metav1.GetOptions{}); err == nil {
		t.Errorf("runner PVC exists, want none while the tenant is paused")
	}
}

// BOOP-23: `installation_repositories` with
// action=removed deletes the tenant_repo row. The
// receiver does not delete the PVC synchronously; the
// test asserts only the DB row was removed.
func TestHandleInstallation_RepositoriesRemoved(t *testing.T) {
	ctx := context.Background()
	h, _ := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"

	w0 := httptest.NewRecorder()
	h.handleInstallation(ctx, w0, "delivery-007", "qubitquilt", "qubitquilt", []byte(sampleInstallationCreatedBody))
	if w0.Code >= 300 {
		t.Fatalf("initial: status %d", w0.Code)
	}
	preRepos, _ := h.store.ListTenantRepos(ctx, "qubitquilt")
	if len(preRepos) != 3 {
		t.Fatalf("pre: repos = %d, want 3", len(preRepos))
	}

	rmBody := `{
		"action": "removed",
		"installation": {"id": 1234567, "account": {"login": "qubitquilt"}},
		"sender": {"id": 4242, "login": "alice"},
		"repositories_added": [],
		"repositories_removed": [
			{"name": "infra", "owner": {"login": "qubitquilt"}, "default_branch": "develop"}
		]
	}`
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-008", "qubitquilt", "qubitquilt", []byte(rmBody))
	if w.Code >= 300 {
		t.Fatalf("rm: status %d", w.Code)
	}
	postRepos, _ := h.store.ListTenantRepos(ctx, "qubitquilt")
	if len(postRepos) != 2 {
		t.Errorf("after rm: repos = %d, want 2: %+v", len(postRepos), postRepos)
	}
	if _, err := h.store.GetTenantRepo(ctx, "qubitquilt", "qubitquilt", "infra"); !isErrUnknownRepo(err) {
		t.Errorf("infra row should be gone; err = %v", err)
	}
}

// BOOP-23 / BOOP-24: mintSessionJWT emits a signed HS256
// JWT with the right claim shape. The dashboard's auth
// middleware (BOOP-24) reads the same shape, so this
// is the wire contract.
func TestMintSessionJWT(t *testing.T) {
	h := &Handler{sessions: mustSessionManager(t, "the-secret")}
	tok, err := h.mintSessionJWT("qubitquilt", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mintSessionJWT: %v", err)
	}
	claims := decodeSessionJWT(t, tok, "the-secret")
	if claims.Subject != "4242" {
		t.Errorf("sub = %q", claims.Subject)
	}
	if len(claims.Tenants) != 1 || claims.Tenants[0].ID != "qubitquilt" || claims.Tenants[0].Role != "admin" {
		t.Errorf("tenants claim = %+v", claims.Tenants)
	}
	if claims.ID == "" {
		t.Error("jti empty")
	}
}

// BOOP-23 / BOOP-24: the mint path rejects an empty
// secret (the receiver refuses to start without one; this
// is the boot guard's twin at handler time) plus the
// empty-tenant / zero-user inputs.
func TestMintSessionJWT_RejectsEmptySecret(t *testing.T) {
	if _, err := auth.NewSessionManager(""); err == nil {
		t.Error("empty secret should fail at manager construction")
	}
	h := &Handler{sessions: mustSessionManager(t, "set")}
	if _, err := h.mintSessionJWT("", 4242, store.RoleAdmin); err == nil {
		t.Error("empty tenant should fail")
	}
	if _, err := h.mintSessionJWT("qubitquilt", 0, store.RoleAdmin); err == nil {
		t.Error("zero user should fail")
	}
}

// BOOP-23: handleInstallation with action=deleted
// acks the delivery as ignored (the receiver does not
// remove tenant rows on uninstall today; that follows
// in BOOP-243 — uninstall is its own ticket).
func TestHandleInstallation_IgnoredDeleted(t *testing.T) {
	ctx := context.Background()
	h, _ := newOnboardingHandler(t)
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	body := `{
		"action": "deleted",
		"installation": {"id": 1, "account": {"login": "qubitquilt"}},
		"sender": {"id": 4242, "login": "alice"}
	}`
	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-009", "qubitquilt", "qubitquilt", []byte(body))
	if w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx", w.Code)
	}
	if !strings.Contains(w.Body.String(), "ignored") {
		t.Errorf("body = %q, want ignored ack", w.Body.String())
	}
}

// mustSessionManager builds the shared auth.SessionManager
// the BOOP-24 refactor moved JWT minting into. Tests set
// h.sessions directly (the production wiring injects one
// manager into both the webhook handler and the auth
// routes).
func mustSessionManager(t *testing.T, secret string) *auth.SessionManager {
	t.Helper()
	m, err := auth.NewSessionManager(secret)
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	return m
}

// decodeSessionJWT parses a session JWT with the given
// secret. Used by the install-flow tests to assert the
// claim shape without coupling to the jwt library's
// error wording.
func decodeSessionJWT(t *testing.T, raw, secret string) *SessionClaims {
	t.Helper()
	parsed, err := jwt.ParseWithClaims(raw, &SessionClaims{}, func(tok *jwt.Token) (any, error) {
		if _, ok := tok.Method.(*jwt.SigningMethodHMAC); !ok {
			t.Fatalf("unexpected signing method: %v", tok.Header["alg"])
		}
		return []byte(secret), nil
	})
	if err != nil {
		t.Fatalf("parse jwt: %v", err)
	}
	if !parsed.Valid {
		t.Fatal("parsed.Valid = false")
	}
	claims, ok := parsed.Claims.(*SessionClaims)
	if !ok {
		t.Fatalf("claims type = %T, want *SessionClaims", parsed.Claims)
	}
	return claims
}

// isErrUnknownRepo checks whether a tenant_repo lookup
// failed because the row is gone (the BOOP-23 remove
// path expects this exact sentinel).
func isErrUnknownRepo(err error) bool {
	return err != nil && (strings.Contains(err.Error(), "unknown tenant_repo") || err == store.ErrUnknownTenantRepo)
}

// Touch unused imports so the helper compiles even when
// the install-flow tests do not exercise every branch.
// io and json stay referenced via decodeSessionJWT's
// callers; slog stays referenced via the handler
// constructor.
var (
	_ = json.Marshal
	_ = io.Discard
	_ = slog.LevelInfo
)

// #461/#464: a reinstall that re-stamps a different plan
// (here: a grandfathered Team tenant whose repos are all
// public, so onboarding stamps Free) clears the $15 price
// lock with the plan change, keeps the stored BYOK mode,
// and the Free row reports the $0 ladder price — never a
// stale $15.
func TestHandleInstallation_PlanChangeClearsGrandfatherLock(t *testing.T) {
	ctx := context.Background()
	st := storetest.Open(t)

	h, _ := newOnboardingHandler(t)
	h.store = st
	h.kmsProvider = kms.NewNoop()
	h.sessions = mustSessionManager(t, "test-session-jwt-secret")
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	h.cfg.TargetNamespace = "dev-tools"

	override := 15
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "qubitquilt", DisplayName: "qubitquilt", Plan: store.PlanTeam,
		PriceOverrideUSD: &override, BillingMode: store.BillingModeBYOK,
	}); err != nil {
		t.Fatalf("seed grandfathered tenant: %v", err)
	}

	w := httptest.NewRecorder()
	h.handleInstallation(ctx, w, "delivery-gf", "qubitquilt", "qubitquilt", []byte(sampleInstallationCreatedBody))
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}

	tenant, err := st.GetTenant(ctx, "qubitquilt")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.Plan != store.PlanFree {
		t.Errorf("plan = %q, want free (all sample repos are public)", tenant.Plan)
	}
	if tenant.BillingMode != store.BillingModeBYOK {
		t.Errorf("billing_mode = %q, want byok (stored choice preserved)", tenant.BillingMode)
	}
	if tenant.PriceOverrideUSD != nil {
		t.Errorf("price_override = %d, want cleared on plan change", *tenant.PriceOverrideUSD)
	}
	if got := tenant.EffectiveMonthlyPriceUSD(); got != 0 {
		t.Errorf("effective price = %d, want 0 on Free", got)
	}
}

// #464: a store error (not merely "no such tenant") during
// onboarding fails closed before the upsert. The recomputed
// default must never reach UpsertTenant on a lookup failure:
// it would write platform over a stored BYOK choice.
func TestOnboardTenantFromInstallation_StoreOutageFailsClosed(t *testing.T) {
	ctx := context.Background()
	st := storetest.Open(t)

	h, _ := newOnboardingHandler(t)
	h.store = st
	h.kmsProvider = kms.NewNoop()

	meta, _, err := parseInstallation([]byte(sampleInstallationCreatedBody))
	if err != nil {
		t.Fatalf("parse installation: %v", err)
	}
	if err := st.DB().Close(); err != nil {
		t.Fatalf("close store db: %v", err)
	}
	err = h.onboardTenantFromInstallation(ctx, meta, onboardingCredentials{}, false)
	if err == nil || !strings.Contains(err.Error(), "lookup existing tenant") {
		t.Fatalf("onboard during outage err = %v, want the lookup failure, before any upsert", err)
	}
}
