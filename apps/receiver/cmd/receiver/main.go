package main

import (
	"bytes"
	"context"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
	"github.com/michaelruelas/boop-receiver/internal/workflow"
	"github.com/michaelruelas/boop-receiver/personas"
	prtypeexperts "github.com/michaelruelas/boop-receiver/pr_type_experts"
	"github.com/michaelruelas/boop-receiver/skills"
)

// version is set at build time via -ldflags.
var version = "dev"

// commit is set at build time via -ldflags.
var commit = "unknown"

// The receiver's shutdown budget.
//
// The pod's termination grace period is 30 seconds: the Kubernetes
// default, which the receiver's Deployment does not override. The
// two budgets below have to fit inside it, because a shutdown that
// overruns the grace period is a pod killed mid-drain, which is
// the outcome the drain exists to avoid.
const (
	// serverShutdownTimeout is how long the HTTP server gets to
	// finish its in-flight requests. The webhook's own timeout is
	// 8 seconds, so this covers one slow request and its margin.
	serverShutdownTimeout = 15 * time.Second
	// drainTimeout is how long the durable orchestrator's drain
	// gets (BOOP-523). It is both the budget the receiver waits
	// and the budget DBOS gives each of its own shutdown phases.
	drainTimeout = 10 * time.Second
)

// acceptsJSON reports whether the Accept header is
// missing, is `*/*`, or contains `application/json` or
// `application/*`. The two permissive cases (missing
// header, `*/*`) match curl's default behavior: a client
// that does not pick a content type is implicitly
// consenting to anything, and JSON is the only thing on
// offer. A browser that hits the URL with `Accept:
// text/html,...` is rejected with 406, which is the
// right answer for an API that has no HTML surface to
// render. The CLI and any tailnet agent that sets
// `Accept: application/json` pass.
func acceptsJSON(accept string) bool {
	if accept == "" || accept == "*/*" {
		return true
	}
	for _, part := range strings.Split(accept, ",") {
		mediaType := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
		if mediaType == "application/json" || mediaType == "application/*" {
			return true
		}
	}
	return false
}

// enforceJSONAccept wraps a handler so a GET request
// without an Accept header that includes application/json
// is rejected with 406. POSTs pass through unchanged
// (the body shape is a request contract, not a response
// shape). The /webhook and /health routes are not gated
// — the former because GitHub does not send Accept, the
// latter because cluster probers usually omit it.
func enforceJSONAccept(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && !acceptsJSON(r.Header.Get("Accept")) {
			w.Header().Set("Accept", "application/json")
			http.Error(w, "Accept: application/json required", http.StatusNotAcceptable)
			return
		}
		next(w, r)
	}
}

// registerUnauthenticatedRoutes wires the routes that must answer
// with no session at all: liveness, the receiver's own build stamp,
// and metrics. No session middleware and no Accept gate — the
// consoles reach /api/version same-origin through the /api/* proxy
// rewrites with no cookie, and cluster probers reach /health the
// same way. Extracted from main so the registration itself (not a
// hand-built copy in tests) is what the cmd/receiver tests pin.
func registerUnauthenticatedRoutes(mux *http.ServeMux, h *webhook.Handler) {
	mux.HandleFunc("GET /health", h.Health)
	// GET /api/version is the receiver's own build stamp,
	// unauthenticated like /health: no session middleware, so the
	// consoles reach it same-origin through the /api/* proxy
	// rewrites with no cookie at all.
	mux.HandleFunc("GET /api/version", h.Version)
	mux.HandleFunc("GET /metrics", h.Metrics)
}

// retiredOIDCEnvKeys are the BOOP-36 admin OIDC variables
// BOOP-87 removed. They are read by nothing in this binary.
var retiredOIDCEnvKeys = []string{
	"BOOP_ADMIN_OIDC_ISSUER",
	"BOOP_ADMIN_OIDC_CLIENT_ID",
	"BOOP_ADMIN_OIDC_CLIENT_SECRET",
	"BOOP_ADMIN_OIDC_REDIRECT_URL",
}

// warnStaleAdminOIDCEnv points an operator at an unmigrated
// deployment.
//
// BOOP-87 removed the OIDC admin login. An upgrade that leaves
// the old variables set in the Secret or the manifest gets no
// other signal: the receiver ignores them silently, the admin
// login route 503s, and the logs say only that admin SSO is
// disabled. That reads like a missing credential and sends
// someone to the wrong place, because the credential they are
// looking at (BOOP_ADMIN_OIDC_*) is one this binary has never
// read and never will.
//
// The warning names the variables to delete. It is the only
// place the retired names survive in the code, and deliberately
// so: BOOP-88's "no doc tells an operator to configure
// BOOP_ADMIN_OIDC_*" is about documentation, and a boot log
// that says "delete these" is the opposite of configuring them.
func warnStaleAdminOIDCEnv(logger *slog.Logger) {
	stale := make([]string, 0, len(retiredOIDCEnvKeys))
	for _, key := range retiredOIDCEnvKeys {
		if os.Getenv(key) != "" {
			stale = append(stale, key)
		}
	}
	if len(stale) == 0 {
		return
	}
	logger.Warn("admin SSO: ignoring retired BOOP_ADMIN_OIDC_* env (removed by BOOP-87; admin sign-in is GitHub OAuth now). Remove these from the Secret and the Deployment, they have no effect.",
		"stale_vars", strings.Join(stale, ","))
}

// resolveRepoMode reads the configured working-tree mode and says
// so when the value names no mode this receiver knows.
//
// The warning IS the observable behaviour: an unknown value falls
// back to the shared mode, and without the warning a typo in the
// env var would disable the isolated mode with nothing to say why
// the reviews still serialise. The function exists so the warning
// can be tested - the warning was the whole change, and a test that
// only pinned the parse left the suite green with the warning
// deleted.
func resolveRepoMode(raw string, logger *slog.Logger) string {
	if !webhook.KnownRepoMode(raw) {
		logger.Warn("BOOP_REPO_MODE names no known mode; falling back to the default mode",
			"value", raw,
			"fallback", webhook.RepoModeDefault,
			"known_modes", webhook.RepoModeNames())
	}
	return webhook.ParseRepoMode(raw)
}

// logDataLayerEnabled emits the boot line naming the enabled
// data layer. The database attribute is the redacted DSN
// (BOOP-1562): scheme, host, and database name only, so the
// credential in BOOP_DATABASE_URL never reaches the logs.
// Extracted from main so the emission site itself is pinned
// by a capture-logger test in this package.
func logDataLayerEnabled(logger *slog.Logger, cfg webhook.Config) {
	logger.Info("data layer enabled", "database", cfg.RedactedDBPath())
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: parseLevel(os.Getenv("LOG_LEVEL")),
	}))
	slog.SetDefault(logger)

	appID, err := parseInt64(getenv("GITHUB_APP_ID", "0"))
	if err != nil || appID == 0 {
		logger.Error("GITHUB_APP_ID is required and must be a non-zero integer", "err", err)
		os.Exit(1)
	}
	privKeyPEM := os.Getenv("GITHUB_APP_PRIVATE_KEY")
	if privKeyPEM == "" {
		logger.Error("GITHUB_APP_PRIVATE_KEY is required")
		os.Exit(1)
	}
	privKey, err := parseRSAPrivateKey(privKeyPEM)
	if err != nil {
		logger.Error("parse GITHUB_APP_PRIVATE_KEY", "err", err)
		os.Exit(1)
	}

	// BOOP-566 / BOOP-567: the runner's isolation. Resolved before
	// the config is built, because a flag that is on without a node
	// selection has to stop the boot rather than park every review.
	isolation, err := webhook.IsolationFromEnv(
		os.Getenv("BOOP_RUNNER_ISOLATION") == "1",
		os.Getenv("BOOP_RUNNER_RUNTIME_CLASS"),
		os.Getenv("BOOP_RUNNER_NODE_SELECTOR"),
	)
	if err != nil {
		logger.Error("the runner isolation setting is not usable", "err", err)
		os.Exit(1)
	}
	if isolation.Enabled {
		logger.Info("the runner jobs run under an isolation runtime",
			"runtime_class", isolation.RuntimeClass,
			"node_selector", isolation.NodeSelector)
	}

	// The working-tree mode is read once, here, where the logger
	// exists.
	repoMode := resolveRepoMode(os.Getenv("BOOP_REPO_MODE"), logger)

	cfg := webhook.Config{
		Port:            getenv("PORT", "8080"),
		WebhookSecret:   os.Getenv("WEBHOOK_SECRET"),
		JobImage:        getenv("JOB_IMAGE", "ghcr.io/qubitquilt/boop-runner:stable"),
		TargetNamespace: getenv("TARGET_NAMESPACE", "dev-tools"),
		// The onboarding PVC requests ReadWriteMany, so this must
		// name an RWX-capable class where the cluster's default is
		// not one. Empty keeps the default (the previous behaviour).
		TenantPVCStorageClass: os.Getenv("TENANT_PVC_STORAGE_CLASS"),
		// QUB-115: the operator-facing origin for BOOP_RUN_URL
		// (the tenant run-view link the runner renders in its
		// summary comment). Empty = no run link in comments.
		PublicBaseURL: os.Getenv("PUBLIC_API_URL"),
		BotLogin:      os.Getenv("BOT_LOGIN"), // optional; if empty, the receiver ignores all issue_comment events with sender == self check
		// BOOP-47: the data layer is Postgres. The DSN
		// comes from BOOP_DATABASE_URL; an empty value
		// keeps the data-layer-disabled boot mode legal.
		DBPath: os.Getenv("BOOP_DATABASE_URL"),
		// Build stamp (per-surface versioning): the -ldflags vars
		// above, served at GET /api/version and stamped onto the
		// deep-health and admin system-health bodies.
		Version: version,
		Commit:  commit,
		// BOOP-17: RustFS endpoint + credentials. The bucket
		// itself is provisioned by the standalone bootstrap-bucket
		// Job (apps/k8s/base/rustfs/bootstrap-bucket-job.yaml);
		// the receiver never owns the bucket. BOOP-18 reads
		// these at handler time to mint presigned PUT / GET URLs;
		// main.go surfaces them on Config so the handler does not
		// need to re-read env at every call. Empty values are
		// preserved (the handler refuses to issue a presigned
		// URL when any of the three is unset, surfacing the
		// misconfiguration as a 503 rather than a panicked
		// run-detail load).
		RustFSEndpoint:        getenv("RUSTFS_ENDPOINT", "http://rustfs.rustfs.svc.cluster.local:9000"),
		RustFSPublicEndpoint:  os.Getenv("RUSTFS_PUBLIC_ENDPOINT"),
		RustFSAccessKey:       os.Getenv("RUSTFS_ACCESS_KEY"),
		RustFSSecretKey:       os.Getenv("RUSTFS_SECRET_KEY"),
		RustFSBucket:          getenv("RUSTFS_BUCKET", "boop-artifacts"),
		RustFSBucketRetention: parseIntEnv("RUSTFS_BUCKET_RETENTION_DAYS", 90),
		// BOOP-18: PUT URL defaults to 15 minutes
		// (per-artifact retention window); GET URL
		// defaults to 5 minutes. Operators tighten
		// either via the env vars; the defaults here
		// are the ticket numbers.
		RustFSPutTTLSeconds: 15 * 60,
		RustFSGetTTLSeconds: 5 * 60,
		// BOOP-39: the platform-level OpenRouter key the
		// models/test probe authenticates with. The receiver
		// Deployment maps the boop-secrets OPENROUTER_API_KEY
		// here (the runner's copy is the file mount); empty
		// keeps the test-connection endpoint at 503.
		OpenRouterAPIKey: os.Getenv("BOOP_OPENROUTER_API_KEY"),
		// BOOP-13: per-Job HMAC secret. The receiver
		// refuses to start without this; the legacy
		// RUNNER_TOKEN env var is kept for the
		// /api/runs/{id}/rerun API surface (which
		// cannot anchor on a jobName because it
		// creates one) but is otherwise inert.
		JobTokenSecret: os.Getenv("BOOP_JOB_TOKEN_SECRET"),
		// BOOP-23 / BOOP-24: HS256 session-JWT signer.
		// Built below from BOOP_SESSION_JWT_SECRET and
		// injected into the webhook handler AND the auth
		// routes, so the install header and the OAuth
		// callback mint through the same manager (and
		// logout's revocation list sees both). Kept
		// separate from BOOP_JOB_TOKEN_SECRET so a session
		// rotation does not invalidate runner auth.
		// Wired after the boot checks.
		Sessions: nil,
		// BOOP-12: KMS provider. Wired below after
		// NewFromEnv returns. KeepLegacyWebhookSecret is
		// the legacy fallback's opt-in switch
		// (BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1): while set,
		// legacy-path deliveries whose installation has no
		// tenant row still verify against WEBHOOK_SECRET —
		// which is what the platform App's install
		// deliveries need while signups onboard through
		// /webhook/legacy. Unset closes the fallback and
		// those deliveries 401 (BOOP-112 wiring).
		KMSProvider:             nil, // set after NewFromEnv
		KeepLegacyWebhookSecret: os.Getenv("BOOP_KEEP_LEGACY_WEBHOOK_SECRET") == "1",
		// BOOP-307: optional repo-relative CI artifact path stamped
		// onto every review Job. Empty (the default) means no
		// artifact is injected.
		CIArtifactPath: os.Getenv("BOOP_CI_ARTIFACT_PATH"),
		// BOOP-309: the diff-size routing table the runner picks
		// the run's model from. Empty (the default) means no
		// routing: the run keeps its configured model.
		ModelRoutingJSON: os.Getenv("BOOP_MODEL_ROUTING_JSON"),
		// BOOP-566 / BOOP-567: the runner's isolation. The flag
		// is off by default, so the receiver boots exactly as it
		// does today and the runner Job runs under the cluster's
		// default runtime. Turning it on requires a node
		// selection: the receiver refuses to boot without one,
		// because a runner pod that lands on a node with no shim
		// would sit pending with no error to read.
		Isolation: isolation,
		// BOOP-523: the durable orchestrator's platform switch. It
		// is an environment variable and not a feature_flags row:
		// that table has no platform scope, and the receiver reads
		// its environment once at boot. It defaults off, so the
		// receiver behaves exactly as it does today until someone
		// turns it on.
		OrchestratorDBOS: os.Getenv("BOOP_ORCHESTRATOR_DBOS") == "1",
		// Free-signup PoC: the platform App's OAuth surface for
		// legacy-onboarded tenants (see handler.go Config).
		PlatformOAuthClientID:     os.Getenv("BOOP_PLATFORM_OAUTH_CLIENT_ID"),
		PlatformOAuthClientSecret: os.Getenv("BOOP_PLATFORM_OAUTH_CLIENT_SECRET"),
		// QUB-101: retention knobs. Env-driven so the same
		// image can run with a 7-day retention in staging and
		// 365-day in prod. Empty / unparseable values fall
		// through to the store package's defaults inside
		// StartRetentionLoop.
		Retention:      parseDurationEnv("DB_RETENTION", 0),
		CleanupEvery:   parseDurationEnv("DB_CLEANUP_INTERVAL", 0),
		VacuumInterval: parseDurationEnv("DB_VACUUM_INTERVAL", 0),
		// QUB-101: backup knobs. Dir is /backups by default;
		// the boop-receiver-backups PVC mounts there. Empty
		// Dir disables the loop (useful for tests and for
		// clusters that run their own snapshot tooling).
		BackupDir:   getenv("BACKUP_DIR", "/backups"),
		BackupEvery: parseDurationEnv("BACKUP_EVERY", 0),
		BackupKeep:  parseIntEnv("BACKUP_KEEP", 0),
		// LLMProvider selects the runner's model provider. The
		// default keeps OpenRouter; "opencode" switches the runner's
		// embedded host to the OpenCode provider.
		LLMProvider: getenv("BOOP_LLM_PROVIDER", "openrouter"),
		// BOOP-551: "shared" (the default) checks out into the
		// tenant PVC's shared directory and takes the per-repo
		// Lease. "isolated" gives each review its own directory and
		// borrows objects from a git cache on the PVC, so several
		// reviews of one repository may run at once. An unknown
		// value falls back to the shared mode, with a warning above.
		RepoMode: repoMode,
		// QUB-106: model id forwarded to every runner Job as
		// OPENROUTER_MODEL. Sourced from the receiver's own
		// env (typically set in the receiver Deployment
		// manifest, see apps/k8s/base/deployment.yaml). An
		// empty value is preserved so the runner's existing
		// "unset or empty" throw (apps/runner/src/lib/openrouter.mjs)
		// fires loudly on the first review instead of
		// silently landing a Job that always fails.
		OpenRouterModel: os.Getenv("OPENROUTER_MODEL"),
		// App identity forwarded to every runner Job as
		// OPENROUTER_HTTP_REFERER / OPENROUTER_APP_TITLE /
		// OPENROUTER_APP_CATEGORIES. The runner's sdk.ts
		// reads them via buildAppIdentity and passes the
		// populated subset to new OpenRouter({...}) so every
		// outbound call carries the BoopPr HTTP-Referer /
		// X-OpenRouter-Title / X-OpenRouter-Categories headers. Empty values
		// are preserved (no override) so the runner's
		// buildAppIdentity can drop them — a half-configured
		// cluster does not ship a blank X-OpenRouter-Title header.
		OpenRouterHTTPReferer:   os.Getenv("OPENROUTER_HTTP_REFERER"),
		OpenRouterAppTitle:      os.Getenv("OPENROUTER_APP_TITLE"),
		OpenRouterAppCategories: os.Getenv("OPENROUTER_APP_CATEGORIES"),
	}

	if cfg.WebhookSecret == "" {
		logger.Error("WEBHOOK_SECRET is required")
		os.Exit(1)
	}
	// BOOP-13: per-Job HMAC secret is required. An
	// empty secret would mean every runner POST 401s,
	// so we fail at boot rather than on the first
	// webhook. The legacy RUNNER_TOKEN env var is
	// still read (for /api/runs/{id}/rerun) but no
	// longer guards the runner POSTs.
	if cfg.JobTokenSecret == "" {
		logger.Error("BOOP_JOB_TOKEN_SECRET is required (per-Job HMAC secret; see BOOP-13)")
		os.Exit(1)
	}
	// BOOP-23 / BOOP-24: session JWT secret is
	// required for the App install flow and the OAuth
	// callback. The X-Boop-Session-Setup response header
	// carries a JWT signed with this secret; the auth
	// middleware (BOOP-24) verifies the same secret on
	// every gated route. An empty secret would silently
	// ship un-signed JWTs.
	if os.Getenv("BOOP_SESSION_JWT_SECRET") == "" {
		logger.Error("BOOP_SESSION_JWT_SECRET is required (HS256 secret for per-tenant session JWTs; see BOOP-23/BOOP-24)")
		os.Exit(1)
	}
	sessions, err := auth.NewSessionManager(os.Getenv("BOOP_SESSION_JWT_SECRET"))
	if err != nil {
		logger.Error("init session manager", "err", err)
		os.Exit(1)
	}
	// BOOP-25: platform-admin allow list. Comma-separated
	// GitHub user ids from BOOP_PLATFORM_ADMIN_IDS; every
	// mint / refresh stamps the platform_admin claim when
	// the subject is on the list, and RequirePlatformAdmin
	// gates /api/admin/* on it. An empty list is legal but
	// means the admin surface 403s every caller — warned
	// at boot so the misconfiguration is visible before
	// the first operator login.
	platformAdminIDs := parseInt64List(os.Getenv("BOOP_PLATFORM_ADMIN_IDS"))
	sessions.SetPlatformAdminIDs(platformAdminIDs)
	if len(platformAdminIDs) == 0 {
		logger.Warn("BOOP_PLATFORM_ADMIN_IDS is unset: /api/admin/* will return 403 for every caller (BOOP-25)")
	} else {
		logger.Info("platform admins configured", "count", len(platformAdminIDs))
	}
	cfg.Sessions = sessions

	// BOOP-87: the platform-admin sign-in layer. The admin
	// session secret is its own HS256 key
	// (BOOP_ADMIN_SESSION_JWT_SECRET) so a tenant-session
	// rotation never touches admin sessions and vice versa.
	// The session manager exists whenever the secret is set —
	// the RequireSession fallback (the admin UI's data path)
	// needs only the signer — while the LOGIN route also needs
	// the BoopPr App's GitHub OAuth credentials, which the
	// free-signup install flow already reads
	// (BOOP_PLATFORM_OAUTH_CLIENT_ID / _SECRET). Missing
	// credentials disable just the login route, which 503s;
	// the rest of the receiver boots.
	var adminSessions *auth.SessionManager
	if adminSecret := os.Getenv("BOOP_ADMIN_SESSION_JWT_SECRET"); adminSecret != "" {
		adminSessions, err = auth.NewSessionManager(adminSecret)
		if err != nil {
			logger.Error("init admin session manager", "err", err)
			os.Exit(1)
		}
		if cfg.PlatformOAuthClientID != "" && cfg.PlatformOAuthClientSecret != "" {
			logger.Info("admin login enabled", "org", "qubitquilt", "client_id_set", true)
		} else {
			logger.Info("admin session gate enabled; admin login disabled (BOOP_PLATFORM_OAUTH_CLIENT_ID/_SECRET unset, BOOP-87)")
		}
	} else {
		logger.Info("admin SSO disabled (BOOP_ADMIN_SESSION_JWT_SECRET unset, BOOP-87)")
	}
	warnStaleAdminOIDCEnv(logger)

	// BOOP-12: KMS provider. The webhook handler refuses
	// to start without one; the noop provider is the dev /
	// CI default and the only supported value today. A
	// future commit adds openbao-transit once the cluster
	// side is wired (BOOP-52 multi-cluster will land
	// per-cluster KMS, not a single global one).
	kmsProvider, err := kms.NewFromEnv()
	if err != nil {
		logger.Error("init kms provider", "err", err)
		os.Exit(1)
	}
	logger.Info("kms provider", "name", kmsProvider.Name())
	cfg.KMSProvider = kmsProvider
	// BOOP-112: the fallback is now actually gated, so this
	// line reports what the code does. The enabled state is
	// the one to notice — it is the posture that lets
	// legacy-path deliveries for unknown installations verify.
	if cfg.KeepLegacyWebhookSecret {
		logger.Warn("legacy webhook secret fallback ENABLED (BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1); webhooks for unknown tenants verify against WEBHOOK_SECRET")
	} else {
		logger.Info("legacy webhook secret fallback disabled (BOOP_KEEP_LEGACY_WEBHOOK_SECRET!=1); webhooks for unknown tenants will be rejected")
	}

	// Where GitHub traffic goes. Resolved once, here, and threaded
	// through both collaborators below — the App client and the
	// OAuth flow. Unset means real GitHub, so production behavior
	// is unchanged; the variable exists so a local dev loop or a
	// future fake host can be pointed at without a rebuild.
	githubEndpoints, err := boopgithub.FromBase(os.Getenv("BOOP_GITHUB_BASE_URL"))
	if err != nil {
		// Not a boot failure: webhooks must keep flowing on the
		// real GitHub even when an operator mistyped the var.
		logger.Warn("BOOP_GITHUB_BASE_URL is invalid; falling back to real GitHub", "err", err)
		githubEndpoints = boopgithub.RealGitHub()
	}
	if base := githubEndpoints.Base; base != boopgithub.RealGitHub().Base {
		logger.Warn("github base overridden", "base", base)
	}

	mgr := boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      appID,
		PrivateKey: privKey,
		Endpoints:  githubEndpoints,
	})

	h, err := webhook.NewHandler(cfg, mgr, logger)
	if err != nil {
		logger.Error("init handler", "err", err)
		os.Exit(1)
	}
	// BOOP-12 (212e): seed the homelab tenant on a fresh
	// database. The first time the receiver boots after the
	// BOOP-10 migration, the tenants table is empty and
	// every webhook would fall through to the legacy
	// cfg.WebhookSecret path. Seeding here means the next
	// webhook verifies against the encrypted blob on disk,
	// not the env var — which is the goal. On a non-empty
	// tenants table (production rollout day, multi-tenant
	// clusters) the seed is a no-op.
	if h.Store() != nil {
		// Global fixtures (personas, skills, pr_type_experts) seed
		// unconditionally; the homelab tenant only on a fresh DB.
		if err := seedGlobalFixtures(context.Background(), h.Store(), logger); err != nil {
			logger.Error("seed global fixtures", "err", err)
			os.Exit(1)
		}
		if err := seedHomelabTenant(context.Background(), h.Store(), kmsProvider, logger); err != nil {
			logger.Error("seed homelab tenant", "err", err)
			os.Exit(1)
		}
		// BOOP: seal rows written before a real KMS was configured.
		// Idempotent; a failure stops boot rather than serving
		// plaintext beside a live transit key.
		if kmsProvider.Sealing() {
			if os.Getenv("BOOP_KMS_BACKFILL") != "0" {
				if _, err := kms.Backfill(context.Background(), h.Store(), kmsProvider, logger); err != nil {
					logger.Error("kms backfill failed; refusing to boot",
						"provider", kmsProvider.Name(),
						"err", err,
						"hint", "check BOOP_KMS_TRANSIT_{ADDR,KEY,TOKEN}, that the transit key exists, and that OpenBao is reachable")
					os.Exit(1)
				}
			}
		} else if sealed, err := kms.SealedRows(context.Background(), h.Store()); err != nil {
			logger.Error("kms provider check failed; refusing to boot", "provider", kmsProvider.Name(), "err", err)
			os.Exit(1)
		} else if sealed > 0 {
			// kms.Open rejects a sealed blob under noop, so every row
			// counted here would fail to decrypt. Fail the boot rather
			// than come up with a broken tenant surface.
			logger.Error("kms provider is the noop identity but stored rows are sealed; sealed tenant secrets cannot be read under noop",
				"provider", kmsProvider.Name(), "sealed_rows", sealed,
				"hint", "set BOOP_KMS_PROVIDER=openbao-transit with the key that sealed these rows")
			os.Exit(1)
		}
	}
	if h.Store() == nil {
		logger.Warn("data layer disabled: BOOP_DATABASE_URL is empty or could not be opened; /api/runs, /api/stats, /api/installations, and the runner POST endpoints are 503")
	} else {
		logDataLayerEnabled(logger, cfg)
	}
	// QUB-106: log the OpenRouter model the receiver is
	// forwarding so an operator can confirm the wire-up from
	// receiver startup logs alone. An empty value is the
	// pre-fix bug shape: every review Job's runner will throw
	// "OPENROUTER_MODEL is unset or empty" at the sniff gate
	// and never post a summary. Warn at startup so the
	// misconfiguration is visible before the first webhook
	// arrives, instead of only after a stuck run shows up
	// in the runs view.
	if cfg.OpenRouterModel == "" {
		logger.Warn("OPENROUTER_MODEL is unset: every review Job will fail with 'OPENROUTER_MODEL is unset or empty' at the sniff gate")
	} else {
		logger.Info("OPENROUTER_MODEL", "value", cfg.OpenRouterModel)
	}
	// QUB-115: log the public surface so an operator can
	// confirm the Ingress is wired correctly without
	// `curl /api/runs` from a tailnet node. The URL comes
	// from PUBLIC_API_URL on the receiver Deployment; if
	// unset we fall back to the in-cluster address (no
	// public exposure). The receiver does not validate the
	// URL — the operator is responsible for the value.
	if publicURL := os.Getenv("PUBLIC_API_URL"); publicURL != "" {
		logger.Info("public api", "url", publicURL)
	} else {
		logger.Info("public api", "url", "(unset — /api/* is in-cluster only; reach it via port-forward)")
	}
	// Free-signup PoC (BOOP-23 legacy onboarding): log the
	// platform OAuth wiring so the PoC's failure mode — installs
	// acking 503 "platform OAuth not configured" — is visible at
	// boot instead of on GitHub's first webhook redelivery.
	switch {
	case os.Getenv("BOOP_PLATFORM_OAUTH_CLIENT_ID") != "" && os.Getenv("BOOP_PLATFORM_OAUTH_CLIENT_SECRET") != "":
		logger.Info("platform oauth", "state", "configured")
	case os.Getenv("BOOP_PLATFORM_OAUTH_CLIENT_ID") != "":
		logger.Warn("platform oauth incomplete", "missing", "BOOP_PLATFORM_OAUTH_CLIENT_SECRET")
	default:
		logger.Warn("platform oauth not configured", "impact", "legacy installation foreign created onboarding acks 503 until BOOP_PLATFORM_OAUTH_CLIENT_ID/SECRET land")
	}

	// BOOP-17: log the RustFS config so an operator can spot a
	// misconfiguration (missing Secret, unset endpoint) without
	// firing a webhook. A blank AccessKey/SecretKey pair is the
	// preset shape of a fresh deployment before the cluster
	// operator has populated the Secret; BOOP-18's presign
	// handlers refuse to issue a URL until both keys are set,
	// so the visible-to-operator surface for that state is
	// the /api/runs/{id}/artifacts/* 503.
	logger.Info("rustfs", "endpoint", cfg.RustFSEndpoint, "public_endpoint", cfg.RustFSPublicEndpoint, "bucket", cfg.RustFSBucket, "retention_days", cfg.RustFSBucketRetention, "credentials_set", cfg.RustFSAccessKey != "" && cfg.RustFSSecretKey != "")

	// QUB-115: wrap the public API surface in a small
	// middleware that enforces `Accept: application/json`
	// on GETs. The CLI and a tailnet agent both send the
	// header by default; a browser that hits the URL
	// directly does not, and a 406 keeps the contract
	// explicit. The /webhook path is GitHub's HMAC; we do
	// not gate the webhook on Accept (GitHub does not send
	// it). The /health path is internal liveness; it also
	// does not require Accept (cluster probers usually omit
	// it).
	//
	// BOOP-22: webhook routing splits the legacy single-App
	// path from the per-tenant path. The legacy path stays
	// at /webhook/legacy for the migration window
	// (BOOP-22, BOOP-23). The per-tenant path is
	// /webhook/{slug}; the slug is the tenant id and the
	// Traefik IngressRoute routes the prefix here. A bare
	// /webhook (no slug) returns 404 — the receiver
	// deliberately does not accept un-routed webhooks so a
	// misconfigured GitHub App cannot accidentally land on
	// the legacy secret.
	mux := http.NewServeMux()
	mux.HandleFunc("POST /webhook/{slug}", h.HandleTenantWebhook)
	mux.HandleFunc("POST /webhook/legacy", h.HandleWebhook)
	// Unauthenticated routes (health, build stamp, metrics): see
	// registerUnauthenticatedRoutes.
	registerUnauthenticatedRoutes(mux, h)
	// BOOP-24: session identity layer. Login starts the
	// per-tenant App's GitHub OAuth flow; callback exchanges
	// the code, verifies the tenant_memberships row, and
	// issues the boop_session cookie; logout revokes the
	// jti; /api/me echoes the verified claims (the exit
	// criterion's smoke path). RequireSession is the gate
	// the tenant + admin API surfaces (BOOP-25+) wrap
	// their handlers in.
	authHandler, err := auth.NewHandler(auth.Config{
		Sessions:        sessions,
		Store:           h.Store(),
		KMS:             kmsProvider,
		PublicBaseURL:   os.Getenv("PUBLIC_API_URL"),
		GitHubEndpoints: githubEndpoints,
		// BOOP-87: the admin flow runs on the same GitHub
		// App OAuth surface the tenant flow uses, so the
		// credentials are the platform pair already read
		// above. All three values may be empty — the admin
		// login routes then 503 instead of booting hot.
		AdminSessions:           adminSessions,
		AdminGitHubClientID:     cfg.PlatformOAuthClientID,
		AdminGitHubClientSecret: cfg.PlatformOAuthClientSecret,
		AdminUIURL:              os.Getenv("BOOP_ADMIN_UI_URL"),
	}, logger)
	if err != nil {
		logger.Error("init auth handler", "err", err)
		os.Exit(1)
	}
	mux.HandleFunc("GET /auth/tenant/{slug}/login", authHandler.Login)
	// BOOP-86: one static callback for every tenant. The
	// slug rides the boop_oauth_tenant cookie Login seeded,
	// so a tenant onboarded later signs in with no new GitHub
	// App callback registration. The path is the auth package's
	// constant because redirectURI builds the redirect_uri from
	// it — same reason as the admin routes below.
	mux.HandleFunc("GET "+auth.TenantCallbackPath, authHandler.Callback)
	mux.HandleFunc("POST /auth/tenant/{slug}/cli-callback", authHandler.CLICallback)
	mux.HandleFunc("POST /auth/tenant/{slug}/refresh", authHandler.RequireSession(authHandler.Refresh))
	mux.HandleFunc("POST /auth/logout", authHandler.Logout)
	// BOOP-87: the admin sign-in flow. The login + callback
	// paths are the ones the admin UI's /login button and
	// GitHub both hit (through the web app's same-origin
	// proxy); the logout is the admin nav's POST target.
	//
	// The paths come from the auth package's exported constants
	// because adminRedirectURI builds the OAuth redirect_uri from
	// the same values. A literal here that drifted from that
	// constant would send GitHub to a path this mux does not
	// serve, and every admin sign-in would 400 — which is the
	// bug these constants exist to make impossible.
	mux.HandleFunc("GET "+auth.AdminLoginPath, authHandler.AdminLogin)
	mux.HandleFunc("GET "+auth.AdminCallbackPath, authHandler.AdminCallback)
	mux.HandleFunc("POST "+auth.AdminLogoutPath, authHandler.AdminLogout)
	mux.HandleFunc("GET /api/me", enforceJSONAccept(authHandler.RequireSession(authHandler.Me)))
	mux.HandleFunc("GET /api/me/tenants", enforceJSONAccept(authHandler.RequireSession(authHandler.MeTenants)))
	// Free-signup PoC: the unauthenticated post-install
	// resolution endpoint the /signup landing's setup poll
	// rides (GET /api/signup/status?installation_id=N).
	mux.HandleFunc("GET /api/signup/status", enforceJSONAccept(h.SignupStatus))
	// BOOP-25: the RBAC-gated tenant + admin API surface.
	// Composition order is load-bearing: RequireSession
	// outermost (verifies the cookie, attaches claims),
	// RequireTenantRole / RequirePlatformAdmin inside it
	// (reads the claims, gates on role). The three
	// endpoints are the BOOP-25 exit criterion's surface;
	// BOOP-30/BOOP-31/BOOP-32 hang the rest of the matrix's
	// endpoints off the same two middlewares.
	mux.HandleFunc("GET /api/tenants/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantSummary))))
	mux.HandleFunc("GET /api/tenants/{id}/config", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.GetTenantConfig))))
	mux.HandleFunc("PATCH /api/tenants/{id}/config/{field}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.PatchTenantConfigField))))
	mux.HandleFunc("GET /api/tenants/{id}/runs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRuns))))
	mux.HandleFunc("GET /api/tenants/{id}/prs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantPRs))))
	// BOOP-122: the one-fetch PR detail. Same member gate as the
	// feed it sits beside.
	mux.HandleFunc("GET /api/tenants/{id}/prs/{owner}/{repo}/{number}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantPRDetail))))
	mux.HandleFunc("GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantPRAcceptanceResults))))
	mux.HandleFunc("GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantPRMergeRecords))))
	mux.HandleFunc("POST /api/tenants/{id}/prs/{owner}/{repo}/{number}/review",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantOnDemandReview)))
	// Raw artifacts are platform-admin only. Deny the former list and every
	// descendant, including the kind/id download and presign aliases, without
	// consulting membership, the store, or object storage.
	mux.HandleFunc("/api/tenants/{id}/runs/{runID}/artifacts", h.TenantArtifacts)
	mux.HandleFunc("/api/tenants/{id}/runs/{runID}/artifacts/{rest...}", h.TenantArtifacts)
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/acceptance-results", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunAcceptanceResults))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/summary", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunSummary))))
	mux.HandleFunc("POST /api/tenants/{id}/runs/{runID}/feedback",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantFeedback)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/feedback", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantFeedbackList))))
	// BOOP-48: the persona picker's data (tier-filtered to
	// the tenant's plan).
	mux.HandleFunc("GET /api/tenants/{id}/personas", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantListPersonas))))
	// BOOP-548 (#1058): runner profiles this workspace may use (read-only).
	mux.HandleFunc("GET /api/tenants/{id}/profiles", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantListProfiles))))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-model", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantReportsByModel))))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-skill", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantReportsBySkill))))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-user", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantReportsByUser))))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-repo", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantReportsByRepo))))
	mux.HandleFunc("GET /api/tenants/{id}/audit", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantAudit))))
	mux.HandleFunc("GET /api/tenants/{id}/kpis", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantKPIs))))
	// BOOP-38: the run-detail reads. Member role; all three
	// scope the run to the tenant via assertRunInTenant
	// (cross-tenant run ids are 404, never 403).
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunGet))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/findings", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunFindings))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/telemetry", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunTelemetry))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/events", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunEvents))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/lifecycle", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunLifecycle))))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/events/{spanID}/detail", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunEventDetail))))
	// BOOP-481: the agent fix prompts. Member role; the run
	// scopes the run to the tenant via assertRunInTenant and the
	// PR scopes via GetPR's tenant-keyed lookup — cross-tenant
	// ids are 404, never 403, matching the reads above.
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/fix-prompt", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRunFixPrompt))))
	mux.HandleFunc("GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/fix-prompt", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantPRFixPrompt))))
	// BOOP-39: the settings-config reads. /api/skills is
	// session-gated (platform-wide catalog, no tenant
	// scope); models/test is tenant-admin (it spends the
	// platform key's goodwill on probes).
	mux.HandleFunc("GET /api/skills", enforceJSONAccept(
		authHandler.RequireSession(h.TenantSkills)))
	mux.HandleFunc("POST /api/tenants/{id}/models/test", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantModelTest))))
	// BOOP-40: the secrets surface. Tenant-admin only;
	// GET renders fingerprints + stamps, PUT encrypts via
	// KMS before the store sees bytes. Audited secret.update.
	mux.HandleFunc("GET /api/tenants/{id}/secrets", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantSecretsGet))))
	mux.HandleFunc("PUT /api/tenants/{id}/secrets/{kind}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantSecretPut)))
	// Tenant-owned model providers: review + optional classification.
	// Tenant-admin only; keys are sealed before the store sees them.
	mux.HandleFunc("GET /api/tenants/{id}/providers", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantProvidersGet))))
	mux.HandleFunc("PUT /api/tenants/{id}/providers/{slot}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantProviderPut)))
	mux.HandleFunc("DELETE /api/tenants/{id}/providers/{slot}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantProviderDelete)))
	// BOOP-553: the tenant's themes. Tenant-admin only: a theme
	// is the tenant's own taxonomy, and the taxonomy is the
	// tenant's to shape.
	mux.HandleFunc("GET /api/tenants/{id}/themes", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantThemesGet))))
	mux.HandleFunc("POST /api/tenants/{id}/themes", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantThemeCreate))))
	mux.HandleFunc("PATCH /api/tenants/{id}/themes/{themeId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantThemeRename))))
	mux.HandleFunc("POST /api/tenants/{id}/themes/{themeId}/confirm", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantThemeConfirm))))
	mux.HandleFunc("POST /api/tenants/{id}/themes/{themeId}/archive", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantThemeArchive))))
	// BOOP-575 (#1085): a theme's knowledge entries, tenant-readable
	// (member role, like tickets and goals).
	mux.HandleFunc("GET /api/tenants/{id}/themes/{themeId}/knowledge", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantThemeKnowledgeGet))))
	// BOOP-560 (#1070): first-class tenant tickets and adoption.
	mux.HandleFunc("GET /api/tenants/{id}/tickets", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantTicketsList))))
	mux.HandleFunc("POST /api/tenants/{id}/tickets", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantTicketCreate))))
	mux.HandleFunc("GET /api/tenants/{id}/tickets/{ticketId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantTicketGet))))
	mux.HandleFunc("POST /api/tenants/{id}/tickets/{ticketId}/adopt", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantTicketAdopt))))
	// BOOP-551 (#1061): tenant initiatives, goals, and acceptance criteria.
	mux.HandleFunc("GET /api/tenants/{id}/initiatives", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantInitiativesList))))
	mux.HandleFunc("POST /api/tenants/{id}/initiatives", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantInitiativeCreate))))
	mux.HandleFunc("GET /api/tenants/{id}/initiatives/{initiativeId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantInitiativeGet))))
	mux.HandleFunc("PATCH /api/tenants/{id}/initiatives/{initiativeId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantInitiativeUpdate))))
	mux.HandleFunc("GET /api/tenants/{id}/goals", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalsList))))
	mux.HandleFunc("POST /api/tenants/{id}/goals", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalCreate))))
	mux.HandleFunc("GET /api/tenants/{id}/goals/{goalId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalGet))))
	mux.HandleFunc("PATCH /api/tenants/{id}/goals/{goalId}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalUpdate))))
	// BOOP-572 (#1082): latest durable development plan for a goal.
	mux.HandleFunc("GET /api/tenants/{id}/goals/{goalId}/acceptance-results", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalAcceptanceResults))))
	mux.HandleFunc("GET /api/tenants/{id}/goals/{goalId}/plan", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantGoalPlanGet))))
	mux.HandleFunc("POST /api/tenants/{id}/goals/{goalId}/plan", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantGoalPlanKickoff))))
	// BOOP-574 (#1084): tenant approval of a grouped plan, the gate
	// before any coder dispatch (trust envelope decision 3).
	mux.HandleFunc("POST /api/tenants/{id}/plans/{planId}/approve", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantPlanApprove))))
	// Unified Knowledge Hub APIs (repo learnings, mined rules, risk areas).
	mux.HandleFunc("GET /api/tenants/{id}/review-context", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantReviewContext))))
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/learnings", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantLearningsList))))
	mux.HandleFunc("PUT /api/tenants/{id}/knowledge/learnings/{owner}/{repo}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantLearningPut))))
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/rules", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantMinedRulesList))))
	mux.HandleFunc("POST /api/tenants/{id}/knowledge/rules/{ruleId}/approve", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMinedRuleApprove))))
	mux.HandleFunc("DELETE /api/tenants/{id}/knowledge/rules/{ruleId}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMinedRuleDelete)))
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/risk-areas", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRiskAreasList))))
	// Effective event-to-profile routing rules with BOOP-563 tenant bounds.
	mux.HandleFunc("GET /api/tenants/{id}/routing", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantRoutingList))))
	mux.HandleFunc("PUT /api/tenants/{id}/routing/{eventType}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantRoutingPut))))
	// BOOP-41: repos + members management. Tenant-admin
	// only; repos reuse the onboarding core, members guard
	// the last admin in the store (409 on the block).
	mux.HandleFunc("GET /api/tenants/{id}/repos", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantReposGet))))
	mux.HandleFunc("POST /api/tenants/{id}/repos", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantRepoAdd))))
	mux.HandleFunc("POST /api/tenants/{id}/repos/{owner}/{name}/resync", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantRepoResync))))
	mux.HandleFunc("DELETE /api/tenants/{id}/repos/{owner}/{name}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantRepoRemove)))
	mux.HandleFunc("GET /api/tenants/{id}/members", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMembersGet))))
	mux.HandleFunc("POST /api/tenants/{id}/members", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMemberInvite))))
	mux.HandleFunc("PATCH /api/tenants/{id}/members/{userID}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMemberRole))))
	mux.HandleFunc("DELETE /api/tenants/{id}/members/{userID}",
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleAdmin, h.TenantMemberRemove)))
	// BOOP-25 / BOOP-32: the admin API surface.
	// BOOP-32 mounts the rest of the matrix off the same
	// two middlewares as the /api/admin/metrics seed:
	// RequireSession outermost, RequirePlatformAdmin
	// inside. /api/admin/metrics now returns the full
	// 275a KPI block (the BOOP-25 raw-count seed is
	// retired with it).
	mux.HandleFunc("GET /api/admin/metrics", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminMetricsKpi))))
	mux.HandleFunc("GET /api/admin/metrics/series", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminMetricsSeries))))
	mux.HandleFunc("GET /api/admin/metrics/by-tenant", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminMetricsByTenant))))
	mux.HandleFunc("GET /api/admin/audit", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminAudit))))
	mux.HandleFunc("GET /api/admin/billing", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminBilling))))
	mux.HandleFunc("GET /api/admin/tenants", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantList))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/config", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminGetTenantConfig))))
	mux.HandleFunc("PATCH /api/admin/tenants/{id}/config/{field}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPatchTenantConfigField))))
	mux.HandleFunc("POST /api/admin/tenants/{id}/pause", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantPause))))
	mux.HandleFunc("POST /api/admin/tenants/{id}/resume", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantResume))))
	// BOOP-43: the tenant-detail mirrors. The runs / PRs /
	// reports / audit / KPIs tabs reuse the tenant handlers
	// verbatim — the admin session has no tenant membership,
	// so the same handler code mounts behind
	// RequirePlatformAdmin instead of RequireTenantRole
	// (same handler, different gate; the thin-mirror rule).
	// The summary / repos / members / offboard routes carry
	// their own handlers (admin_tenant_detail.go +
	// tenant_api.go).
	mux.HandleFunc("GET /api/admin/tenants/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantSummary))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/repos", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantRepos))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/members", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantMembers))))
	mux.HandleFunc("DELETE /api/admin/tenants/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantOffboard))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/runs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantRuns))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/prs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantPRs))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/reports/by-model", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantReportsByModel))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/reports/by-skill", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantReportsBySkill))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/reports/by-user", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantReportsByUser))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/reports/by-repo", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantReportsByRepo))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/audit", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminTenantAudit))))
	mux.HandleFunc("GET /api/admin/tenants/{id}/kpis", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.TenantKPIs))))
	// BOOP-44: the platform-settings surface (feature
	// flags, admin management, secret-rotation status) and
	// the model-mix aggregation, all platform-admin gated
	// off the same two middlewares.
	// BOOP-103: the retrospective read surface. Read-only by
	// construction — the runner-path Job is the only producer, and
	// a high observation is an invitation someone must act on by
	// hand, not a conclusion the loop reaches.
	mux.HandleFunc("GET /api/admin/retrospectives", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetrospectivesList))))
	mux.HandleFunc("GET /api/admin/retrospectives/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetrospectiveGet))))
	mux.HandleFunc("GET /api/admin/retro-themes", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetroThemesList))))
	mux.HandleFunc("GET /api/admin/settings/flags", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminFlagsList))))
	mux.HandleFunc("PUT /api/admin/settings/flags/{tenantId}/{flagKey}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminFlagUpsert))))
	mux.HandleFunc("DELETE /api/admin/settings/flags/{tenantId}/{flagKey}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminFlagDelete))))
	mux.HandleFunc("GET /api/admin/settings/admins", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminAdminsList))))
	mux.HandleFunc("POST /api/admin/settings/admins", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminAdminGrant))))
	mux.HandleFunc("DELETE /api/admin/settings/admins/{sub}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminAdminRevoke))))
	mux.HandleFunc("GET /api/admin/settings/secret-rotation", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminSecretRotation))))
	mux.HandleFunc("GET /api/admin/metrics/models", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminModelMix))))
	// BOOP-48: the admin persona CRUD + preview. The
	// preview spends LLM budget; it is rate-limited
	// 10/hour/admin inside the handler.
	mux.HandleFunc("GET /api/admin/personas", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminListPersonas))))
	// BOOP-548 (#1058): platform runner profile registry (read-only).
	mux.HandleFunc("GET /api/admin/profiles", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminListProfiles))))
	mux.HandleFunc("GET /api/admin/personas/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminGetPersona))))
	mux.HandleFunc("PATCH /api/admin/personas/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPatchPersona))))
	mux.HandleFunc("POST /api/admin/personas/{id}/preview", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPersonaPreview))))
	// BOOP-49: admin skills CRUD + the tier ceiling PATCH.
	mux.HandleFunc("GET /api/admin/skills", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminListSkills))))
	mux.HandleFunc("GET /api/admin/skills/{name}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminGetSkill))))
	mux.HandleFunc("PATCH /api/admin/skills/{name}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPatchSkill))))
	mux.HandleFunc("PATCH /api/admin/tiers/{tier}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPatchTier))))
	// BOOP-49: the per-PR-type default skill pools (admin
	// override of the runner's static classifier fallback).
	mux.HandleFunc("GET /api/admin/pr_type_experts", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminListPRTypeExperts))))
	mux.HandleFunc("PATCH /api/admin/pr_type_experts/{pr_type}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminPatchPRTypeExpert))))
	// BOOP-324: admin mined rules CRUD (tenant-scoped)
	mux.HandleFunc("POST /api/admin/tenants/{tenantId}/mined-rules/{id}/approve", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.MinedRulesApprove))))
	mux.HandleFunc("DELETE /api/admin/tenants/{tenantId}/mined-rules/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.MinedRulesDelete))))
	// BOOP-325: admin relevance provenance (tenant-scoped)
	mux.HandleFunc("GET /api/admin/tenants/{tenantId}/relevance-provenance", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RelevanceProvenanceDashboardList))))
	mux.HandleFunc("GET /api/admin/tenants/{tenantId}/relevance-provenance/{findingKey}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RelevanceProvenanceDashboardGet))))
	// BOOP-326: admin risk areas (tenant-scoped)
	mux.HandleFunc("GET /api/admin/tenants/{tenantId}/risk-areas/repo", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RiskAreasDashboardListForRepo))))
	mux.HandleFunc("GET /api/admin/tenants/{tenantId}/risk-areas/tenant", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RiskAreasDashboardListForTenant))))
	mux.HandleFunc("GET /api/admin/tenants/{tenantId}/risk-areas/find", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RiskAreasDashboardFindTouching))))
	// BOOP-132: the cross-tenant runs read surface — the
	// session-gated replacement for the ungated legacy
	// /api/runs GETs (which BOOP-144 gates last, after the
	// callers have moved).
	mux.HandleFunc("GET /api/admin/runs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunsList))))
	mux.HandleFunc("GET /api/admin/runs/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunGet))))
	mux.HandleFunc("GET /api/admin/runs/{id}/events", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunEvents))))
	mux.HandleFunc("GET /api/admin/runs/{id}/lifecycle", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLifecycle))))
	mux.HandleFunc("GET /api/admin/runs/{id}/logs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLogs))))
	// The same-origin byte reads: the persisted log and one
	// artifact, streamed. Registered WITHOUT enforceJSONAccept —
	// the responses are the raw bodies, not JSON — so the admin
	// console's file viewer and terminal can read them in-browser
	// without the cross-origin presigned URL the browser cannot
	// fetch.
	mux.HandleFunc("GET /api/admin/runs/{id}/logs/raw",
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLogsRaw)))
	mux.HandleFunc("GET /api/admin/runs/{id}/artifacts/{artifactId}/raw",
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunArtifactRaw)))
	// BOOP-140: the system-health aggregation the /system page
	// reads.
	mux.HandleFunc("GET /api/admin/system/health", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminSystemHealth))))
	// BOOP-138: the SSE live stream is registered WITHOUT
	// enforceJSONAccept — its response is text/event-stream, so
	// the JSON Accept gate would 406 every EventSource request.
	mux.HandleFunc("GET /api/admin/runs/{id}/logs/stream",
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLogStream)))
	// BOOP-49 D8: the skills page's resolved list (member).
	mux.HandleFunc("GET /api/tenants/{id}/skills", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequireTenantRole(store.RoleMember, h.TenantListSkills))))
	// BOOP-144 (maintainer decision: gate them all): the five
	// legacy dashboard GETs lose the "open within the cluster"
	// auth model. web-admin's same-origin /api/* proxy forwards
	// them straight through, so they have been readable
	// unauthenticated from the admin origin — the data is
	// cross-tenant platform data, and RequirePlatformAdmin is
	// the honest gate. The BOOP-132 admin surface is the
	// callers' replacement.
	mux.HandleFunc("GET /api/reviews", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.ListReviews))))
	mux.HandleFunc("GET /api/installations", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.ListInstallations))))
	mux.HandleFunc("GET /api/runs", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.ListRuns))))
	mux.HandleFunc("GET /api/runs/{id}", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.GetRun))))
	mux.HandleFunc("GET /api/stats", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.Stats))))
	mux.HandleFunc("POST /api/runs/{id}/telemetry", h.RecordTelemetry)
	mux.HandleFunc("POST /api/runs/{id}/events", h.RecordRunEvents)
	mux.HandleFunc("POST /api/runs/{id}/status", h.RecordStatus)
	// BOOP-570 (#1080): runner-initiated durable workflow dispatch.
	// Per-Job token gated and profile dispatch-scope checked inside.
	mux.HandleFunc("POST /api/runs/{id}/dispatch", h.DispatchWorkflow)
	// BOOP-134: the end-of-run analysis-conditions POST
	// (repo size, diff shape, codegraph index shape) —
	// job-token gated like the other runner POSTs.
	mux.HandleFunc("POST /api/runs/{id}/stats", h.RecordRunStats)
	// QUB-109: runner instrumentation. Stage POSTs (the
	// waterfall) and 30s heartbeats (the stuck-runs panel)
	// are receiver-stamped; the runner's clock is never the
	// source of truth.
	mux.HandleFunc("POST /api/runs/{id}/stages", h.RecordStage)
	// BOOP-370: the durable workflow stage state. The runner
	// writes a row after every stage passes and reads the rows
	// back on start, so a pod death does not lose the state of
	// the stages that already passed. The GitHub status comment
	// keeps carrying the same state as a user-visible mirror.
	mux.HandleFunc("POST /api/runs/{id}/stage-state", h.RecordStageState)
	mux.HandleFunc("GET /api/runs/{id}/stage-state", h.GetStageState)
	// #1005: the immutable review attempt. The runner acquires the
	// newest attempt before its first stage and binds the input digest
	// at the freeze boundary; a changed digest is recorded and stops
	// the pod. A terminal run status finishes the running attempt.
	mux.HandleFunc("POST /api/runs/{id}/attempts", h.AcquireRunAttempt)
	mux.HandleFunc("POST /api/runs/{id}/attempts/{attempt}/status", h.UpdateRunAttemptStatus)
	// #1006: attempt lineage and comparison retrieval. The GET list and
	// attempt-findings snapshot are job-token gated because the runner
	// reads them; the comparison POST is the runner's report.
	mux.HandleFunc("GET /api/runs/{id}/attempts", enforceJSONAccept(h.ListRunAttempts))
	mux.HandleFunc("GET /api/runs/{id}/attempts/{attempt}/findings", enforceJSONAccept(h.AttemptFindings))
	mux.HandleFunc("POST /api/runs/{id}/attempts/{attempt}/comparison", h.RecordAttemptComparison)
	// BOOP-534 (#1044): two-dimension PR review verdict keyed by (run_id, attempt).
	mux.HandleFunc("POST /api/runs/{id}/verdict", h.RecordRunVerdict)
	mux.HandleFunc("GET /api/runs/{id}/verdict", enforceJSONAccept(h.GetRunVerdict))
	// BOOP-571 (#1081): machine-readable triage verdict keyed by run_id.
	mux.HandleFunc("POST /api/runs/{id}/triage-verdict", h.RecordTriageVerdict)
	mux.HandleFunc("GET /api/runs/{id}/triage-verdict", enforceJSONAccept(h.GetTriageVerdict))
	// BOOP-572 (#1082): durable development plan keyed by run_id.
	mux.HandleFunc("POST /api/runs/{id}/plan", h.RecordPlan)
	mux.HandleFunc("POST /api/runs/{id}/coding-result", h.RecordCodingResult)
	mux.HandleFunc("POST /api/runs/{id}/knowledge", h.RecordKnowledge)
	// BOOP-574 (#1084): foreman merge records (BOOP-556 receiver half)
	// and stage-slice results feeding the durable foreman workflow.
	mux.HandleFunc("POST /api/runs/{id}/merge-record", h.RecordMergeRecord)
	mux.HandleFunc("POST /api/runs/{id}/foreman-slice-result", h.RecordForemanSliceResult)
	mux.HandleFunc("GET /api/runs/{id}/plan", enforceJSONAccept(h.GetPlan))
	mux.HandleFunc("POST /api/runs/{id}/heartbeat", h.RecordHeartbeat)
	// Per-lens telemetry (Phase 4's "lens is the row grain"
	// rule). Batch replace — re-runs land on the same shape.
	mux.HandleFunc("POST /api/runs/{id}/lens_telemetry", h.RecordLensTelemetry)
	// Per-finding telemetry + reactions + bot-findings +
	// prior-findings + kill-filter ratio + cross-bot
	// reconcile. The schema landed in v7; the endpoints are
	// the load-bearing API surface for the pilot's
	// acceptance bar (precision@k per finding, missed-by-
	// boop rate, kill-filter ratio).
	mux.HandleFunc("POST /api/runs/{id}/findings", h.RecordFindings)
	// The runner's prior-findings read: job-token gated
	// (checkJobToken inside), NOT the admin gate — the
	// runner has no session (READ THE UNDERSCORE below).
	mux.HandleFunc("GET /api/runs/{id}/prior-findings", enforceJSONAccept(h.PriorFindings))
	// BOOP-318: the tenant's repeatedly-ignored finding types, read by
	// the runner once per review to deprioritize them. Same job-token
	// gate as every other runner read.
	mux.HandleFunc("GET /api/runs/{id}/addressed-signal", enforceJSONAccept(h.AddressedSignal))
	// BOOP-124: the PR's latest structured summary, as the narrate
	// stage's prior context — the production replacement for the
	// local prMetaDir narrative loop.
	mux.HandleFunc("GET /api/runs/{id}/prior_summary", enforceJSONAccept(h.PriorSummaryGet))
	mux.HandleFunc("GET /api/runs/{id}/learnings", enforceJSONAccept(h.RepoLearningsGet))
	mux.HandleFunc("POST /api/runs/{id}/learnings", h.RepoLearningsPost)
	// BOOP-324: mined rules — runner writes candidates, dashboard approves
	mux.HandleFunc("GET /api/runs/{id}/mined-rules", enforceJSONAccept(h.MinedRulesList))
	mux.HandleFunc("POST /api/runs/{id}/mined-rules", h.MinedRulesCreate)
	// BOOP-325: relevance provenance — runner posts team verdicts
	mux.HandleFunc("GET /api/runs/{id}/relevance-provenance", enforceJSONAccept(h.RelevanceProvenanceGet))
	mux.HandleFunc("GET /api/runs/{id}/relevance-provenance/list", enforceJSONAccept(h.RelevanceProvenanceList))
	mux.HandleFunc("POST /api/runs/{id}/relevance-provenance", h.RelevanceProvenancePost)
	// BOOP-326: risk areas — runner posts bug locations, dashboard queries
	mux.HandleFunc("GET /api/runs/{id}/risk-areas/repo", enforceJSONAccept(h.RiskAreasListForRepo))
	mux.HandleFunc("GET /api/runs/{id}/risk-areas/tenant", enforceJSONAccept(h.RiskAreasListForTenant))
	mux.HandleFunc("GET /api/runs/{id}/risk-areas/find", enforceJSONAccept(h.RiskAreasFindTouching))
	mux.HandleFunc("POST /api/runs/{id}/risk-areas", h.RiskAreasCreate)
	// BOOP-144 sweep: the per-run reads of the findings
	// family carry cross-tenant data with no caller outside
	// the admin surface (the runner's own read is the
	// job-token-gated prior-findings hyphen path above) — the
	// same "open within the cluster" model the five legacy
	// reads had, so they get the same gate.
	mux.HandleFunc("GET /api/runs/{id}/findings", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.ListFindings))))
	mux.HandleFunc("GET /api/runs/{id}/prior_findings", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.PriorFindingsGet))))
	mux.HandleFunc("GET /api/runs/{id}/retrospective", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RetroResultGet))))
	mux.HandleFunc("GET /api/runs/{id}/reactions", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.ReactionsForRun))))
	// BOOP-96: the CLASSIFICATION of that prior set (fixed /
	// still-open / not-verifiable), which the runner computes
	// mechanically and previously discarded.
	//
	// READ THE UNDERSCORE. The two paths are one character apart and
	// mean opposite halves of the feature:
	//
	//   /prior-findings   (hyphen)   READ  — the prior run's findings,
	//                                  for the runner to classify. The
	//                                  runner's prior_findings.ts fetches
	//                                  exactly this.
	//   /prior_findings   (underscore) WRITE — the classification the
	//                                  runner computed, plus the read side
	//                                  for retrospectives.
	//
	// Go's ServeMux treats them as distinct patterns, so this is a
	// readability trap rather than a routing bug: do not "normalise" one
	// to the other.
	// (BOOP-144: the underscore READ moved to the admin gate
	// in the sweep above; the POST stays job-token gated.)
	mux.HandleFunc("POST /api/runs/{id}/prior_findings", h.PriorFindingsPost)
	// BOOP-102: the retro Job's result. The Job is the ONLY writer of these
	// rows — it has no `runs` row and BOOP-100 excludes it from
	// reconciliation — so nothing else drives this lifecycle.
	// (The GET registrations moved to the admin gate in the
	// BOOP-144 sweep above.)
	mux.HandleFunc("POST /api/runs/{id}/retrospective", h.RetroResultPost)
	mux.HandleFunc("POST /api/runs/{id}/reactions", h.RecordReaction)
	mux.HandleFunc("POST /api/runs/{id}/bot_findings", h.RecordBotFinding)
	// BOOP-144 sweep: the findings-analytics reads carry
	// cross-tenant precision data with no caller outside the
	// (future) admin surface — same gate as the legacy reads.
	mux.HandleFunc("GET /api/cross-bot/reconcile", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.CrossBotReconcile))))
	mux.HandleFunc("GET /api/stats/kill-filter", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.KillFilterStats))))
	mux.HandleFunc("GET /api/stats/findings", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.FindingsRollup))))
	// QUB-110 / QUB-113: re-run lineage. The preview
	// endpoint is a GET (the operator-facing diff);
	// the rerun endpoint is a POST that mints a new
	// run + K8s Job. The old Go dashboard's form-based
	// requeue went away with BOOP-45; the API path
	// (CLI / curl / web UIs) is the one rerun entry
	// point now, so the audit row has one shape.
	// BOOP-144: the rerun cutover. The legacy URLs survive
	// only as aliases of the one session-gated write path,
	// with no RUNNER_TOKEN branch left anywhere. The 409
	// wire shape differs on purpose (boop review on the wave):
	// the admin pair speaks the JSON {reason, status} conflict
	// the sibling cancel/logs routes use and the spec enums,
	// while the legacy pair keeps the plain-text body callers
	// built against.
	mux.HandleFunc("GET /api/runs/{id}/rerun-preview", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.RerunPreview))))
	mux.HandleFunc("GET /api/admin/runs/{id}/rerun-preview", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRerunPreview))))
	mux.HandleFunc("POST /api/runs/{id}/rerun", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.LegacyRerun))))
	mux.HandleFunc("POST /api/admin/runs/{id}/rerun", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRerun))))
	// BOOP-143: the deliberate cancel — Job delete + a cancel
	// request the reconciler honors; the handler never writes
	// status.
	mux.HandleFunc("POST /api/admin/runs/{id}/cancel", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminCancelRun))))
	// BOOP-14: tenant-repo onboarding. The admin
	// route provisions the PVC + Lease + init Job for
	// a (tenant, owner, name) triple. The internal
	// "complete" route is the init Job's callback —
	// it flips onboarding_state from "provisioning"
	// to "ready" once the heavy clone finishes.
	// Both routes are per-Job token gated (BOOP-13).
	//
	// BOOP-75: the admin repos route moved under the
	// same session + platform-admin gate as the rest of
	// /api/admin/* — its callers are operator-driven
	// (web UIs / CLI / curl-with-session), so one auth
	// model covers the whole prefix now. The internal
	// completion callback keeps its per-Job token gate
	// (its caller is the init Job, not a browser) and
	// intentionally sits at /api/internal/, not
	// /api/admin/.
	mux.HandleFunc("POST /api/admin/tenants/{id}/repos", enforceJSONAccept(
		authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminOnboardTenantRepo))))
	mux.HandleFunc("POST /api/internal/onboarding/{tenant}/{owner}/{name}/complete", h.InternalOnboardingComplete)
	// BOOP-18: artifact upload + presign endpoints.
	// All three are per-Job token gated; the runner
	// calls them with the per-Job token it received
	// at submit time. The `presign`
	// endpoint mints a PUT URL with Object Lock
	// retention; `index` records the artifact once
	// the PUT finished; `presign-get` mints a GET
	// URL for the run-detail page in the web UIs.
	mux.HandleFunc("POST /api/runs/{id}/artifacts/presign", h.PresignUpload)
	mux.HandleFunc("POST /api/runs/{id}/artifacts/index", h.IndexArtifact)
	mux.HandleFunc("GET /api/runs/{id}/artifacts/presign-get", h.PresignGet)
	// #1003: the freeze manifest and the per-call ledgers. All three are
	// per-Job token gated like the artifact endpoints above; the runner
	// reports the canonical manifest digest after reading its blob back,
	// and one ledger row per model or tool call with explicit
	// missing-byte status.
	mux.HandleFunc("POST /api/runs/{id}/manifests", h.RecordRunManifest)
	mux.HandleFunc("POST /api/runs/{id}/model-calls", h.RecordModelCall)
	mux.HandleFunc("POST /api/runs/{id}/tool-calls", h.RecordToolCall)

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	stopPoller := h.StartInstallationsPoller(ctx, cfg.InstallPollInterval)
	defer stopPoller()

	stopRetention := h.StartRetentionLoop(ctx, cfg.Retention, cfg.CleanupEvery, cfg.VacuumInterval)
	defer stopRetention()

	stopBackup := h.StartBackupLoop(ctx, cfg.BackupDir, cfg.BackupEvery, cfg.BackupKeep)
	defer stopBackup()

	// QUB-108: K8s Job reconciler. Polls Jobs in the
	// receiver's namespace and backfills the failure_class
	// column on terminal Jobs from the pod's last container
	// state. The interval is env-driven so a cluster that
	// wants fresher OOMKilled visibility can opt into a
	// tighter poll without rebuilding the image.
	stopReconciler := h.StartJobReconciler(ctx, parseDurationEnv("RECONCILER_INTERVAL", 0))
	defer stopReconciler()

	// BOOP-99: the retrospective sampler. Ships DISABLED — an unset or
	// non-positive RETRO_SAMPLER_INTERVAL returns a no-op, so the tables
	// (BOOP-98) and the write path (BOOP-102) sit in production with no
	// producer until an operator opts in. BOOP-105 carries the rollout
	// order and the monthly spend ceiling.
	//
	// The repo allowlist is the gate, not feature_flags: flags affect runner
	// behavior only, never receiver routing.
	stopSampler := h.StartRetrospectiveSampler(
		ctx,
		parseDurationEnv("RETRO_SAMPLER_INTERVAL", 0),
		parseListEnv("RETRO_REPO_ALLOWLIST", webhook.DefaultRetroRepoAllowlist),
		parseIntEnv("RETRO_MAX_PER_WINDOW", webhook.DefaultRetroMaxPerWindow),
		parseFloatEnv("RETRO_MONTHLY_BUDGET_USD", webhook.DefaultRetroMonthlyBudgetUSD),
	)
	defer stopSampler()

	// BOOP-47: the Postgres smoke. BOOP_SMOKE=1 runs a
	// tenant + run + feedback round-trip against the live
	// database and exits 0 on success — the `make smoke`
	// gate that proves the data layer end to end without
	// an HTTP hop. Not part of normal boot.
	if os.Getenv("BOOP_SMOKE") == "1" {
		if err := smokeStore(ctx, h.Store(), logger); err != nil {
			logger.Error("smoke failed", "err", err)
			stop()
			os.Exit(1)
		}
		logger.Info("smoke ok")
		stop()
		os.Exit(0)
	}

	// BOOP-120: the pr_findings backfill. BOOP_BACKFILL_PR_FINDINGS=1
	// seeds pr_findings from the per-run findings table and
	// exits 0 on success. An operational subcommand rather than
	// a migration step: each migration block runs in its own
	// transaction under pg_advisory_xact_lock, and a bulk write
	// over a runs table of unknown size would hold row locks on
	// the hot table for the duration and block every other
	// migration. Same command shape as BOOP_SMOKE; idempotent
	// (a second run conflicts on every fingerprint and creates
	// nothing).
	if os.Getenv("BOOP_BACKFILL_PR_FINDINGS") == "1" {
		n, err := h.Store().BackfillPRFindings(ctx)
		if err != nil {
			logger.Error("pr_findings backfill failed", "err", err)
			stop()
			os.Exit(1)
		}
		logger.Info("pr_findings backfill ok", "findings", n)
		stop()
		os.Exit(0)
	}

	// BOOP-22: Traefik IngressRoute controller. Polls the
	// tenants table on a 30s cadence (default; tunable via
	// INGRESS_ROUTE_INTERVAL for tests and clusters that
	// want a tighter window) and reconciles one
	// boop-webhook-<slug> IngressRoute per tenant. The
	// receiver-side /webhook/{slug} handler is the
	// consumer; without the CR the Traefik Ingress does not
	// know to forward the prefix to the receiver Service.
	stopRouter := h.StartIngressRouteController(ctx, parseDurationEnv("INGRESS_ROUTE_INTERVAL", 0))
	defer stopRouter()

	// BOOP-523: the durable orchestrator's DBOS context.
	//
	// It is created here, after the receiver's store and immediately
	// before the HTTP server starts, and the order is the point: a
	// misconfigured orchestrator has to fail the boot, loudly and
	// with a named reason, rather than surface as a failed
	// delivery an hour later. The receiver reads its environment
	// once at boot, so this is the only place the wiring can be
	// checked.
	//
	// With the flag off there is no context, no drain and no change
	// to the boot sequence: the receiver behaves exactly as it does
	// today.
	var orchestrator *workflow.Orchestrator
	if cfg.OrchestratorDBOS {
		orchestrator, err = attachOrchestrator(ctx, h, repoMode, logger)
		if err != nil {
			logger.Error("the durable orchestrator could not start", "err", err)
			stop()
			os.Exit(1)
		}
		// The boot line an operator reads to confirm the wiring
		// from `kubectl logs`, without reading the Deployment.
		logger.Info("the durable orchestrator is wired",
			"application", orchestrator.ApplicationName(),
			"version", orchestrator.ApplicationVersion(),
			"schema", orchestrator.Schema())
	}

	go func() {
		logger.Info("receiver starting", "port", cfg.Port, "receiver_version", version, "receiver_commit", commit)
		// The boot line an operator reads to confirm how a review
		// obtains its working tree. See repo_mode.go for the two
		// modes.
		logger.Info("the review working tree mode is set", "mode", cfg.RepoMode)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	logger.Info("shutting down")
	// The two budgets fit inside the pod's grace period: the HTTP
	// server gets 15 seconds and the orchestrator's drain gets 10.
	// The webhook's own timeout is 8 seconds, so 15 covers an
	// in-flight request and its margin.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logger.Error("server shutdown", "err", err)
	}
	// BOOP-523: the orchestrator drains before the store closes. A
	// workflow that is mid-step writes to the store, and the store
	// has to still be open when it does. The drain leaves the
	// parked workflows resumable: DBOS cancels them on the way out
	// and leaves their rows PENDING, so the next boot under the
	// same application version recovers them.
	if orchestrator != nil {
		drainCtx, cancelDrain := context.WithTimeout(context.Background(), drainTimeout)
		if err := orchestrator.Shutdown(drainCtx, drainTimeout); err != nil {
			logger.Error("the durable orchestrator did not drain cleanly", "err", err)
		}
		cancelDrain()
	}
	// The store closes after the drain, never under it. DBOS's
	// shutdown takes no context, so a drain that overran its window
	// is still running: it is a goroutine that writes to the store,
	// and closing the store under it loses a run. The store is left
	// open for the process exit in that case.
	if h.Store() != nil {
		if orchestrator != nil && !orchestrator.DrainFinished() {
			logger.Warn("the DBOS drain is still running; the store is left open for the process exit")
		} else if err := h.Store().Close(); err != nil {
			logger.Error("close store", "err", err)
		}
	}
}

// attachOrchestrator wires the durable orchestrator into the
// receiver (BOOP-523).
//
// It creates the DBOS context, proves the system tables are in the
// receiver's own database, and attaches the probe to the handler.
// The order is the point: the receiver reads its environment once
// at boot, so a misconfigured orchestrator has to fail here, loudly
// and with a named reason, and the probe is attached only after the
// verification passed. A probe on an unverified database would
// report on a database the receiver never checked.
//
// It is a function so the enabled path is one call a test can make.
// The pieces are tested separately (the context, the verification,
// the health handler); the wiring between them is what this
// exercises.
func attachOrchestrator(ctx context.Context, h *webhook.Handler, repoMode string, logger *slog.Logger) (*workflow.Orchestrator, error) {
	// BOOP-574 (#1084): the handler is the dispatch executor (coder
	// Job env filling + foreman handoff) and the foreman workflow's
	// slice submitter, replacing the acceptance-only nil executor.
	opts := append(workflow.ReviewOptions(h, h.Store(), repoMode, h.OrchestratorDBOS()), workflow.DispatchOptions(h)...)
	opts = append(opts, workflow.ForemanOptions(h, h.Store())...)
	orchestrator, err := workflow.New(ctx, workflow.FromEnv(
		os.Getenv(workflow.EnvSystemDatabaseURL),
		os.Getenv(workflow.EnvApplicationName),
		os.Getenv(workflow.EnvApplicationVersion),
	), logger, opts...)
	if err != nil {
		return nil, fmt.Errorf("create the DBOS context: %w", err)
	}
	// The system tables have to be in the receiver's own database.
	// The receiver enqueues inside its own transaction, and a
	// transaction on one database cannot enqueue into another: a
	// second database would make the run row and the workflow two
	// different commits, which is the gap the reconcile sweep used
	// to close. The sweep is deleted, so the gap has to be
	// impossible.
	if h.Store() == nil {
		return nil, fmt.Errorf("the durable orchestrator needs the receiver's database, and the data layer is disabled (BOOP_DATABASE_URL is empty)")
	}
	if err := workflow.VerifySystemDatabase(ctx, h.Store().DB(), orchestrator.Schema()); err != nil {
		return nil, fmt.Errorf("the durable orchestrator's system database is not the receiver's database: %w", err)
	}
	h.SetSystemDatabaseProbe(orchestrator)
	h.SetReviewEnqueuer(orchestrator)
	h.SetWorkflowNotifier(orchestrator)
	h.SetWorkflowDispatcher(orchestrator)
	return orchestrator, nil
}

// seedHomelabTenant writes the homelab tenant row on a
// fresh database so the BOOP-10 → BOOP-12 migration
// window does not drop legitimate GitHub deliveries. The
// seed is a no-op once any tenant exists.
//
// Behaviour:
//   - Reads BOOP_HOMELAB_TENANT_ID; if unset, the seed is
//     skipped (single-tenant / dev clusters opt out by
//     leaving the env var unset).
//   - Reads BOOP_HOMELAB_INSTALLATION_ID; if unset, the
//     seed skips writing the github_app_id column (the
//     legacy webhook handler still works via
//     cfg.WebhookSecret).
//   - Encrypts WEBHOOK_SECRET via the KMS provider and
//     stores the ciphertext on webhook_secret_enc. The
//     plaintext never lands on disk.
//   - Idempotent on re-run: an existing tenant is updated
//     in place if the encrypted secret differs.
//
// seedGlobalFixtures seeds the fixtures that do not depend on a
// tenant: the platform personas, the skills catalog, and the
// per-PR-type expert pools. It runs unconditionally at boot —
// unlike seedHomelabTenant, whose tenant row is only wanted on a
// fresh database. Gating these on the homelab seed left every
// upgraded or homelab-less install with an empty pr_type_experts
// table: the admin GET returned no rows, every PATCH 404'd, and
// the Job shipped without the pools (review follow-up). Idempotent
// via ON CONFLICT DO NOTHING, so admin-edited rows survive.
func seedGlobalFixtures(ctx context.Context, st *store.Store, logger *slog.Logger) error {
	// BOOP-48: the platform personas.
	fixtures := map[string][]byte{}
	for _, slug := range []string{"direct", "lighthearted", "formal"} {
		raw, err := personas.FS.ReadFile(slug + ".json")
		if err != nil {
			return fmt.Errorf("persona fixture %s missing: %w", slug, err)
		}
		fixtures[slug] = raw
	}
	if err := st.SeedPersonas(ctx, fixtures); err != nil {
		return fmt.Errorf("seed personas: %w", err)
	}

	// BOOP-49 D3: the skills catalog from the generated index
	// (apps/receiver/skills/skill_seed.json, written by the
	// runner's gen-skill-index script — one source of truth).
	seedRaw, err := skills.FS.ReadFile("skill_seed.json")
	if err != nil {
		return fmt.Errorf("skill seed fixture missing: %w", err)
	}
	var seedDoc struct {
		Skills []store.SkillSeedEntry `json:"skills"`
	}
	if err := json.Unmarshal(seedRaw, &seedDoc); err != nil {
		return fmt.Errorf("parse skill seed: %w", err)
	}
	if err := st.SeedSkills(ctx, seedDoc.Skills); err != nil {
		return fmt.Errorf("seed skills: %w", err)
	}

	// BOOP-1369: the concern bundles, generated from the same
	// catalog as the skill index (apps/receiver/skills/
	// bundle_seed.json, written by the runner's gen-skill-index
	// script — one source of truth). A bundle is a named group of
	// skills that answer one question kind.
	//
	// This is the only place the seed is parsed: the store takes
	// the entries, it never reads the file, so a seed shape change
	// fails here at boot and not inside a request. The decode is
	// strict for the same reason — a key the receiver does not know
	// would seed a bundle with a missing field and leave the
	// resolved set filtering against a catalog the receiver never
	// read.
	bundleSeedRaw, err := skills.FS.ReadFile("bundle_seed.json")
	if err != nil {
		return fmt.Errorf("bundle seed fixture missing: %w", err)
	}
	var bundleSeedDoc struct {
		Bundles []store.ConcernBundleSeedEntry `json:"bundles"`
	}
	bundleSeedDecoder := json.NewDecoder(bytes.NewReader(bundleSeedRaw))
	bundleSeedDecoder.DisallowUnknownFields()
	if err := bundleSeedDecoder.Decode(&bundleSeedDoc); err != nil {
		return fmt.Errorf("parse bundle seed: %w", err)
	}
	if err := st.SeedConcernBundles(ctx, bundleSeedDoc.Bundles); err != nil {
		return fmt.Errorf("seed concern bundles: %w", err)
	}

	// BOOP-49: the per-PR-type expert pools, generated from the
	// runner's static PR_TYPE_DEFAULT_POOLS by gen-skill-index.ts.
	prSeedRaw, err := prtypeexperts.FS.ReadFile("pr_type_experts_seed.json")
	if err != nil {
		return fmt.Errorf("pr_type_experts seed fixture missing: %w", err)
	}
	var prSeedDoc struct {
		PRTypeExperts []store.PRTypeExpertSeedEntry `json:"pr_type_experts"`
	}
	if err := json.Unmarshal(prSeedRaw, &prSeedDoc); err != nil {
		return fmt.Errorf("parse pr_type_experts seed: %w", err)
	}
	if err := st.SeedPRTypeExperts(ctx, prSeedDoc.PRTypeExperts); err != nil {
		return fmt.Errorf("seed pr_type_experts: %w", err)
	}

	// BOOP-562 (#1072): seed default routing_rules derived from the
	// receiver's canonical event switch and fail boot closed if any
	// enabled routing row names a profile missing from profiles.
	if err := st.SeedRoutingRules(ctx, webhook.DefaultRoutingRules()); err != nil {
		return fmt.Errorf("seed routing rules: %w", err)
	}
	if err := st.ValidateRoutingTable(ctx); err != nil {
		return fmt.Errorf("validate routing table: %w", err)
	}
	return nil
}

func seedHomelabTenant(ctx context.Context, st *store.Store, provider kms.Provider, logger *slog.Logger) error {
	tenantID := os.Getenv("BOOP_HOMELAB_TENANT_ID")
	if tenantID == "" {
		logger.Info("homelab seed skipped: BOOP_HOMELAB_TENANT_ID unset")
		return nil
	}
	existing, err := st.ListTenants(ctx)
	if err != nil {
		return fmt.Errorf("list tenants: %w", err)
	}
	if len(existing) > 0 {
		logger.Info("homelab seed skipped: tenants table is non-empty", "count", len(existing))
		return nil
	}
	plaintext := os.Getenv("WEBHOOK_SECRET")
	if plaintext == "" {
		// A tenant without an encrypted secret is
		// worse than no tenant at all — the handler
		// would 401 every webhook. Fail loud.
		return fmt.Errorf("homelab seed: WEBHOOK_SECRET must be set to encrypt into tenants.webhook_secret_enc")
	}
	cipher, err := kms.Seal(ctx, provider, []byte(plaintext))
	if err != nil {
		return fmt.Errorf("encrypt webhook secret: %w", err)
	}
	displayName := getenv("BOOP_HOMELAB_DISPLAY_NAME", tenantID)
	// #461: the homelab tenant seeds on the Team rung of
	// the plan ladder (internal/store/pricing.go), the
	// ex-Power Solo $100 anchor: boop-medium priority and a
	// 30 GB quota.
	// BOOP_HOMELAB_PLAN and BOOP_HOMELAB_PRIORITY_CLASS
	// still override for dev clusters; the values ride on
	// the resolved spec so the row matches docs/pricing.md.
	plan := store.TenantPlan(getenv("BOOP_HOMELAB_PLAN", string(store.PlanTeam)))
	spec := store.PlanSpecFor(plan)
	tenant := store.Tenant{
		ID:                 tenantID,
		DisplayName:        displayName,
		Plan:               spec.Plan,
		WebhookSecretEnc:   cipher,
		PriorityClass:      getenv("BOOP_HOMELAB_PRIORITY_CLASS", spec.PriorityClass),
		StorageQuotaGB:     spec.StorageQuotaGB,
		MonthlyReviewLimit: spec.MonthlyReviewLimit,
		// BOOP-46: the seeded tenant allows the CLI's
		// well-known client id, matching the v20 backfill
		// so a re-seed never narrows the allow-list.
		AllowedCLIClientIDs: []string{store.WellKnownCLIClientID},
	}
	if appIDRaw := os.Getenv("BOOP_HOMELAB_INSTALLATION_ID"); appIDRaw != "" {
		appID, err := parseInt64(appIDRaw)
		if err != nil {
			return fmt.Errorf("parse BOOP_HOMELAB_INSTALLATION_ID: %w", err)
		}
		if appID > 0 {
			tenant.GitHubAppID = &appID
		}
	}
	if _, err := st.UpsertTenant(ctx, tenant); err != nil {
		return fmt.Errorf("upsert homelab tenant: %w", err)
	}
	// BOOP-27: seed the homelab tenant's review config
	// with the current persona (the Boop voice the runner
	// ships) and the no-op defaults — empty override
	// documents mean the runner's built-ins win until the
	// settings pages (BOOP-39/BOOP-40) change something. The
	// config row keeps the homelab tenant working through
	// the BOOP-47 migration window unchanged; a tenant
	// without a config row is legal (GetTenantConfig
	// returns the unknown sentinel), the seed just makes
	// the canonical one explicit.
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig(tenantID)); err != nil {
		return fmt.Errorf("seed homelab tenant config: %w", err)
	}
	// BOOP-44 D1: seed the demo `sample` feature flag
	// (enabled, 100% rollout) so the settings page's toggle
	// has a live row and the next Job's runner can read the
	// resolved set. Idempotent via the upsert.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{
		TenantID: tenantID, FlagKey: "sample", Enabled: true, RolloutPct: 100,
	}); err != nil {
		return fmt.Errorf("seed homelab feature flag: %w", err)
	}
	logger.Info("homelab tenant seeded", "id", tenantID, "plan", string(spec.Plan), "priority_class", tenant.PriorityClass, "storage_gb", tenant.StorageQuotaGB, "config_seeded", true, "installation_id_set", tenant.GitHubAppID != nil, "sample_flag_seeded", true)
	return nil
}

func getenv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// parseDurationEnv reads a Go duration string ("24h", "30m",
// "168h") from the named env var. Empty input or a parse error
// returns the supplied default; a default of 0 means "let the
// store package pick". Used for QUB-101 retention knobs.
func parseDurationEnv(name string, def time.Duration) time.Duration {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		slog.Warn("invalid duration env, using default", "name", name, "value", v, "default", def, "err", err)
		return def
	}
	return d
}

// parseIntEnv reads a base-10 integer from the named env var.
// Empty input or a parse error returns the supplied default; a
// default of 0 means "let the store package pick". Used for
// QUB-101 backup knobs (BACKUP_KEEP).
func parseIntEnv(name string, def int) int {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		slog.Warn("invalid int env, using default", "name", name, "value", v, "default", def, "err", err)
		return def
	}
	return n
}

// parseFloatEnv reads a float env var. A parse error falls back to the
// default rather than to 0: for a MONEY knob, "unset" and "zero" are very
// different, and silently disabling the ceiling on a typo is the one failure
// this feature cannot afford.
func parseFloatEnv(name string, def float64) float64 {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		slog.Warn("invalid float env, using default",
			"name", name, "value", v, "default", def, "err", err)
		return def
	}
	return f
}

// parseListEnv reads a comma-separated env var into a slice, trimming
// blanks. def is returned when the var is unset. Used for
// RETRO_REPO_ALLOWLIST, whose default is the dogfood repo only — widening
// the sampler's blast radius is a config change, never a code change.
func parseListEnv(name, def string) []string {
	v := os.Getenv(name)
	if v == "" {
		v = def
	}
	if v == "" {
		return nil
	}
	parts := strings.Split(v, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func parseInt64(s string) (int64, error) {
	if s == "" {
		return 0, fmt.Errorf("empty")
	}
	return strconv.ParseInt(s, 10, 64)
}

// parseInt64List parses a comma-separated list of base-10
// integers ("4242,9090") into a slice. Blank entries and
// non-numeric junk are skipped; an empty string returns
// nil. Used for BOOP_PLATFORM_ADMIN_IDS (BOOP-25) — the
// platform-admin GitHub user id allow list.
func parseInt64List(s string) []int64 {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]int64, 0, len(parts))
	for _, p := range parts {
		if n, err := strconv.ParseInt(strings.TrimSpace(p), 10, 64); err == nil && n > 0 {
			out = append(out, n)
		}
	}
	return out
}

func parseLevel(s string) slog.Level {
	switch s {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

func parseRSAPrivateKey(pem string) (*rsa.PrivateKey, error) {
	// GitHub App private keys are PEM-encoded PKCS#1 RSA keys.
	// (Rebuild 2026-08-29: trigger build-receiver after the
	// ghcr-pull PAT rotation; the prior pinned digest was GC'd
	// from the registry.)
	return jwt.ParseRSAPrivateKeyFromPEM([]byte(pem))
}

// smokeStore round-trips one tenant row, one run row, and
// one feedback row through the live store (BOOP-47's exit
// criterion). Everything is namespaced under a throwaway id
// so the smoke can run against a populated dev database
// without touching real rows; the rows persist (a repeated
// run upserts over them by id) and the store closes with the
// process.
func smokeStore(ctx context.Context, st *store.Store, logger *slog.Logger) error {
	if st == nil {
		return errors.New("data layer disabled (BOOP_DATABASE_URL unset?)")
	}
	tenantID := "smoke-tenant"
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:                  tenantID,
		DisplayName:         "smoke",
		Plan:                store.PlanFree,
		StorageQuotaGB:      1,
		AllowedCLIClientIDs: []string{store.WellKnownCLIClientID},
	}); err != nil {
		return fmt.Errorf("tenant upsert: %w", err)
	}
	got, err := st.GetTenant(ctx, tenantID)
	if err != nil {
		return fmt.Errorf("tenant read: %w", err)
	}
	if got.ID != tenantID {
		return fmt.Errorf("tenant read: id mismatch %q", got.ID)
	}

	// BOOP-522: the run id is the identity, so the smoke row
	// carries its shape.
	runID := "boop-review-smoke-boop-0000000ab"
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: runID, Owner: "smoke", Repo: "boop", PRNumber: 1,
		CommitSHA: "0000000", BaseRef: "main", ReviewNumber: 1,
		InstallationID: 1, Status: store.StatusSucceeded,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: tenantID,
	}); err != nil {
		return fmt.Errorf("run upsert: %w", err)
	}
	run, err := st.GetRun(ctx, runID)
	if err != nil {
		return fmt.Errorf("run read: %w", err)
	}
	if run.ID != runID {
		return fmt.Errorf("run read: id mismatch %q", run.ID)
	}

	fb, err := st.RecordFeedback(ctx, store.ReviewFeedback{
		RunID: runID, TenantID: tenantID,
		SubmittedByUserID: 1, Rating: 5, Category: store.FeedbackOther,
	})
	if err != nil {
		return fmt.Errorf("feedback write: %w", err)
	}
	if fb.ID == "" {
		return fmt.Errorf("feedback write: empty id")
	}
	logger.Info("smoke round-trip", "tenant", got.ID, "run", run.ID, "feedback", fb.ID)
	return nil
}
