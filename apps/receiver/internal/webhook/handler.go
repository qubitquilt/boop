// Package webhook implements the GitHub webhook receiver.
//
// Responsibilities:
//   - Verify the X-Hub-Signature-256 HMAC on every request.
//   - Filter to pull_request events that are first opened and
//     issue_comment events that ask for a review with `@BoopPr review`.
//   - Render the Job template and submit it via the in-cluster K8s API.
//   - Be idempotent: re-deliveries for the same head SHA are no-ops.
//   - Number every review so re-reviews get their own header instead
//     of rewriting the original.
package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/go-github/v68/github"
	"golang.org/x/time/rate"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const BotMention = "@BoopPr"

// reviewRequestRegex matches an explicit request to Boop to review
// the PR. We accept the literal phrase plus a small set of natural
// request modifiers so common phrasings work.
//
// Matches:
//
//	@BoopPr review
//	@BoopPr, review
//	@BoopPr review please
//	@BoopPr please review
//	@BoopPr to review
//	@BoopPr can review
//	@BoopPr can you review
//	@BoopPr could you review
//	@BoopPr re-review
//
// Does NOT match (a bare mention or a reference, not a request):
//
//	@BoopPr hi
//	@BoopPr look at this code review carefully
//	@BoopPr the prior review was great
//	@BoopPr-bot review
//	@BoopPr2 review
var reviewRequestRegex = regexp.MustCompile(
	`(?i)@BoopPr\b,?\s+(?:please\s+|to\s+|can\s+(?:you\s+)?|could\s+(?:you\s+)?|will\s+(?:you\s+)?|may\s+(?:you\s+)?)?(?:re-)?review\b`,
)

// requestsReview reports whether the comment body asks Boop to
// review the PR. Bare mentions like `@BoopPr hi` do not count.
func requestsReview(body string) bool {
	return reviewRequestRegex.MatchString(body)
}

type Config struct {
	Port            string
	WebhookSecret   string
	JobImage        string
	TargetNamespace string
	// TenantPVCStorageClass names the StorageClass every onboarding
	// PVC is created against (TENANT_PVC_STORAGE_CLASS). Empty means
	// the cluster's default. The claim requests ReadWriteMany, so the
	// class must be able to satisfy it — on a cluster whose default
	// provisioner is ReadWriteOnce-only the claim never binds and
	// onboarding hangs with no visible cause. See
	// createPVCForTenantRepo.
	TenantPVCStorageClass string
	BotLogin              string // GitHub login of the bot, used to ignore self-comments
	DBPath                string // sqlite path; empty disables the data layer (legacy mode)
	// JobTokenSecret is the BOOP-13 HMAC secret for
	// mintJobToken / validateJobToken. The receiver refuses
	// to start if this is unset; main.go maps
	// BOOP_JOB_TOKEN_SECRET into it. Rotated independently of
	// WebhookSecret. (BOOP-144 removed the legacy
	// RUNNER_TOKEN — the per-Job token is the only runner
	// auth.)
	JobTokenSecret string
	// PublicBaseURL is the operator-facing web origin (e.g.
	// "https://app.booppr.com"). The Job builder stamps
	// BOOP_RUN_URL = <PublicBaseURL>/t/<tenant>/runs/<job> and
	// BOOP_PR_URL = <PublicBaseURL>/t/<tenant>/prs/<owner>/<repo>/<n>
	// so the runner's summary footer can link the tenant-side run
	// and PR views instead of leaking the in-cluster dashboard
	// Service URL (BOOP_DASHBOARD_URL stays in-cluster only — the
	// token-scoped telemetry surface). Empty renders both labels
	// unlinked.
	PublicBaseURL string
	// BOOP-23 / BOOP-24: the HS256 session-JWT
	// signer shared with /auth/callback.
	// main.go builds one auth.SessionManager from
	// BOOP_SESSION_JWT_SECRET and injects it here and
	// into the auth routes; the receiver refuses to
	// start without it. Kept separate from
	// JobTokenSecret so a session rotation does not
	// invalidate runner auth and vice versa.
	Sessions            *auth.SessionManager
	InstallPollInterval time.Duration // how often to refresh installations from GitHub; 0 = 5m default
	// RunLogStreamMax bounds the SSE pod-log relay on
	// /api/admin/runs/{id}/logs/stream (BOOP-138). Zero falls
	// back to the run's Job deadline (the review-kind default —
	// 30 min for a first review, 45 min for a re-review — or the
	// tenant's active_deadline_seconds override; BOOP-455) — the
	// stream can never outlive the Job it watches.
	// Tests shorten it; production leaves it unset.
	RunLogStreamMax time.Duration
	// KMSProvider is the envelope-encryption provider used
	// to decrypt per-tenant webhook secrets stored in
	// tenants.webhook_secret_enc. Required: the webhook
	// handler refuses to start without one. main.go builds
	// the provider from the BOOP_KMS_PROVIDER env var; the
	// noop provider is the only supported value today (a
	// later commit adds openbao-transit). The store layer
	// never sees this — it only stores ciphertext.
	KMSProvider kms.Provider
	// KeepLegacyWebhookSecret, when true (BOOP_KEEP_LEGACY_
	// WEBHOOK_SECRET=1), retains the WEBHOOK_SECRET env-var
	// fallback for legacy-path deliveries whose installation
	// resolves to no tenant row. Unset — the default — closes
	// the fallback and those deliveries 412 (BOOP-112 wiring;
	// before it the flag was read by a log line and nothing
	// else, so the fallback was live while the boot log
	// reported it disabled).
	//
	// The escape hatch is load-bearing while the platform App
	// onboards new signups through /webhook/legacy: an
	// installation.created delivery is signed with the
	// platform App's secret (= WEBHOOK_SECRET) and its org has
	// no tenant row yet, so the fallback is the only thing
	// that can verify it. The pugquilt Deployment carries =1
	// for exactly that reason; an operator may flip it off
	// only once installs stop arriving through the legacy
	// path.
	KeepLegacyWebhookSecret bool
	// CIArtifactPath, when set (BOOP_CI_ARTIFACT_PATH), is a
	// repo-relative path stamped onto every review Job as
	// BOOP_CI_ARTIFACT_PATH. The runner reads that file from the
	// cloned tree and injects it as untrusted data (BOOP-307).
	// Empty is the normal case: no CI artifact, no prompt block.
	CIArtifactPath string
	// ModelRoutingJSON, when set (BOOP_MODEL_ROUTING_JSON), is
	// the diff-size routing table stamped onto every review Job
	// under the same name (BOOP-309). The runner picks the run's
	// model from the size of the diff when the
	// `diff_size_routing` flag is on. Empty is the normal case:
	// no table, no routing, the run keeps its configured model.
	ModelRoutingJSON string
	// Isolation is the runner's sandbox setting (BOOP-566,
	// BOOP-567). It is off by default: the runner Job runs under
	// the cluster's default container runtime, on any node, exactly
	// as it does today.
	//
	// The flag is its own and is not the orchestration flag: one
	// decides whether a review runs through the durable workflow,
	// the other decides whether the pod runs under a userspace
	// kernel.
	Isolation IsolationConfig
	// OrchestratorDBOS is the durable orchestrator's platform switch
	// (BOOP-523). It is off by default, so the receiver behaves
	// exactly as it does today until someone turns it on: no DBOS
	// context, no drain, no change to the boot sequence.
	//
	// It is an environment variable and not a row in the
	// feature_flags table. That table has no platform scope, and
	// the receiver reads its environment once at boot, which is
	// where a switch like this belongs: a value that is missing or
	// wrong fails the boot loudly rather than the first delivery.
	//
	// The plan calls the flag `orchestrator_dbos`; the environment
	// variable carries the receiver's `BOOP_` prefix like every
	// other setting here.
	OrchestratorDBOS bool
	// Free-signup PoC (BOOP-23 legacy onboarding): the
	// platform App's own OAuth surface, stamped onto every
	// legacy-onboarded tenant row. Stock GitHub never
	// delivers client_id / client_secret inside an
	// installation webhook — those arrive only via the
	// app-manifest conversion the per-tenant path is not
	// using yet — so the platform App's credentials act as
	// the shared OAuth surface for every tenant that signed
	// up through a platform App install, and that tenant's
	// sign-in leg works from day one. Sourced from the
	// boop-secrets keys PLATFORM_OAUTH_CLIENT_ID /
	// PLATFORM_OAUTH_CLIENT_SECRET (main.go maps
	// BOOP_PLATFORM_OAUTH_CLIENT_ID / _OAUTH_CLIENT_SECRET).
	// Empty values keep the pre-PoC behavior: the onboarding
	// branch acks installs 503 with a "platform OAuth not
	// configured" body so GitHub retries once the secret
	// lands.
	PlatformOAuthClientID     string
	PlatformOAuthClientSecret string
	// QUB-101: data-layer retention knobs. 0 means "use the
	// store package's default". The retention window deletes
	// runs whose started_at is older than now-Retention; the
	// cleanup loop ticks every CleanupEvery; the incremental
	// vacuum runs at most once per VacuumInterval.
	Retention      time.Duration
	CleanupEvery   time.Duration
	VacuumInterval time.Duration
	// QUB-101: backup knobs. Dir is the directory the daily
	// backup is written to (typically /backups, backed by the
	// boop-receiver-backups PVC). Every is the backup period
	// (0 = 24h). Keep is the number of daily snapshots to
	// retain (0 = 30). An empty Dir disables the loop.
	BackupDir   string
	BackupEvery time.Duration
	BackupKeep  int
	// LLMProvider selects the runner's model provider: "openrouter"
	// (the default) or "opencode". Forwarded to every runner Job as
	// BOOP_LLM_PROVIDER.
	LLMProvider string
	// QUB-106: model id forwarded to every runner Job as
	// OPENROUTER_MODEL. Sourced from the receiver's own
	// OPENROUTER_MODEL env var (typically pinned in the
	// receiver Deployment manifest). An empty value is
	// preserved so the runner's existing "unset or empty"
	// throw (openrouter.mjs) fires loudly on the first
	// review, instead of silently landing a Job that always
	// fails — the operator can see the missing wire-up in
	// the receiver's startup log without needing to diff
	// a Job spec.
	OpenRouterModel string
	// App identity forwarded to every runner Job as
	// OPENROUTER_HTTP_REFERER / OPENROUTER_APP_TITLE /
	// OPENROUTER_APP_CATEGORIES. The runner's sdk.ts reads
	// them via buildAppIdentity and passes the populated
	// subset to new OpenRouter({...}) so every outbound
	// call carries the BoopPr HTTP-Referer /
	// X-OpenRouter-Title / X-OpenRouter-Categories headers. Empty values are preserved
	// (no override) so a half-configured cluster does not
	// ship a blank header — the runner's buildAppIdentity
	// drops them.
	OpenRouterHTTPReferer   string
	OpenRouterAppTitle      string
	OpenRouterAppCategories string

	// BOOP-39: platform-level OpenRouter key the
	// models/test probe authenticates with. The browser
	// never holds the key; the receiver Deployment reads it
	// from the boop-secrets Secret (key OPENROUTER_API_KEY)
	// into the BOOP_OPENROUTER_API_KEY env var. Empty
	// disables the test-connection endpoint (503).
	OpenRouterAPIKey string

	// BOOP-17: RustFS endpoint + admin credentials + bucket
	// default retention. Endpoint is the in-cluster ClusterIP of
	// the rustfs Service (apps/k8s/base/rustfs/statefulset.yaml);
	// AccessKey/SecretKey are the bootstrap Job's admin credentials
	// (BOOP-17); Bucket is the artifact bucket (default
	// `boop-artifacts`); BucketRetentionDays is the per-bucket
	// default retention (BOOP-17 reads it from the same ConfigMap).
	// BOOP-18 wraps these into presigned PUT/GET URLs; today the
	// receiver surfaces the values via the receive-time logger so
	// a misconfiguration is visible at the first webhook arrival.
	RustFSEndpoint        string
	RustFSPublicEndpoint  string
	RustFSAccessKey       string
	RustFSSecretKey       string
	RustFSBucket          string
	RustFSBucketRetention int

	// BOOP-18: per-bucket default retention for the
	// `<artifactKind>/<filename>` PUTs. The
	// presign handlers surface this as the per-call
	// default; a request can override the value with
	// a per-artifact `retention_days` integer.
	RustFSPutTTLSeconds int
	RustFSGetTTLSeconds int
}

// ghClientAPI captures the GitHub client surface the webhook
// handler uses. Defined as an interface (rather than the concrete
// *boopgithub.Manager) so the integration tests in
// crash_safety_test.go can swap a recording fake in without
// standing up a full GitHub mock server. The production *Manager
// satisfies it for free.
type ghClientAPI interface {
	AppBotLogin(ctx context.Context, installationID int64) (string, error)
	ClientFor(installationID int64) *boopgithub.Client
	ListInstallations(ctx context.Context) ([]boopgithub.Installation, error)
}

// ghIssueClientAPI captures the per-installation client surface
// the webhook handler uses. The production *boopgithub.Client
// satisfies it; tests can supply a recording fake to assert call
// ordering and the "no orphan status comment" invariant.
type ghIssueClientAPI interface {
	FetchPullRequest(ctx context.Context, owner, repo string, number int) (*boopgithub.PullRequest, error)
	CountPriorReviews(ctx context.Context, owner, repo string, issueNumber int) (int, string, error)
	AddCommentReaction(ctx context.Context, owner, repo string, commentID int64, content string) error
	PostIssueComment(ctx context.Context, owner, repo string, issueNumber int, body string) (int64, error)
}

// pendingReviewReader is the read half of the pending-review store
// the coalesce path consumes. A seam in the ghClientAPI shape, not an
// abstraction — *store.Store satisfies it directly, production leaves
// the Handler field nil and reads through store, and only the tests
// that pin the failed-presence-read guards substitute anything.
type pendingReviewReader interface {
	GetPendingReview(ctx context.Context, owner, repo string, prNumber int) (store.PendingReview, error)
}

// tenantRepoReader is the read half of the tenant_repo store the
// onboarding branch fallback consumes (BOOP-394). Same shape as
// pendingReviewReader: *store.Store satisfies it directly,
// production leaves the Handler field nil and reads through
// store, and the onboarding tests inject a faulting reader to
// reach the failed-row-read arm — a transient store failure the
// concrete type cannot produce on demand.
type tenantRepoReader interface {
	GetTenantRepo(ctx context.Context, tenantID, owner, name string) (store.TenantRepo, error)
}

// runReader is the read half of the runs store the same-SHA dedupe
// consults (BOOP-510/511). Same shape as pendingReviewReader: a seam in
// the store shape, not an abstraction — *store.Store satisfies it
// directly, production leaves the Handler field nil and reads through
// store, and only the tests that pin the fail-closed arms substitute
// anything. The write half of the dedupe path (UpsertRun, the
// coordinate count) stays on the concrete store: a failed write is
// already fatal to the submission.
type runReader interface {
	GetRun(ctx context.Context, id string) (store.Run, error)
}

// SystemDatabaseProbe reports whether the durable orchestrator's
// system database answers (BOOP-523).
//
// The interface lives here so the dependency points one way: the
// orchestrator package implements it, and this package never imports
// that one. The health check calls it, and the receiver's main
// attaches the orchestrator to the handler once it has started.
type SystemDatabaseProbe interface {
	// SystemDatabaseReachable returns nil when the system database
	// answered a query, and an error describing what went wrong
	// when it did not.
	SystemDatabaseReachable(ctx context.Context) error
}

type Handler struct {
	cfg      Config
	logger   *slog.Logger
	kube     kubernetes.Interface
	ghClient ghClientAPI
	// dyn is the dynamic client the BOOP-43 offboard
	// endpoint uses for the IngressRoute delete. nil is
	// legal (production builds it per call via
	// newDynamicClient; tests inject a fake here).
	dyn   dynamic.Interface
	store *store.Store // may be nil; nil disables the data layer (legacy mode)
	// runStatusStoreOverride is the write seam over the two store calls
	// the reconciler's run-status concern owns (the run-row terminal
	// write and the tracked-PR mark). nil falls back to store, so
	// hand-built test Handlers keep working; the BOOP-438 retry test
	// injects a faulting writer to pin what a failed store write does to
	// the settle gate.
	runStatusStoreOverride runStatusStore
	// pendingReads is the read seam over pr_pending_reviews. nil
	// falls back to store, so hand-built test Handlers keep working;
	// the coalesce tests inject a faulting reader to pin the
	// refuse-to-write-through guards that keep a read outage from
	// overwriting or erasing a pending head.
	pendingReads pendingReviewReader
	// tenantRepoReads is the read seam over tenant_repos for the
	// onboarding default-branch fallback (BOOP-394). nil falls
	// back to store, same contract as pendingReads; the onboarding
	// tests inject a faulting reader to pin what a failed row read
	// does to the branch the init Job clones and the row keeps.
	// Writes never route through the seam — the store's
	// empty-means-no-change guard, not the seam, decides what a
	// conflicting row keeps.
	tenantRepoReads tenantRepoReader
	// runReads is the read seam over runs for the same-SHA dedupe
	// (BOOP-510/511). nil falls back to store, same contract as
	// pendingReads; a faulting reader pins the fail-closed arms
	// without closing the database the handler's other reads share.
	runReads runReader
	// systemDatabaseProbe is the durable orchestrator's system
	// database probe (BOOP-523). It is nil when the orchestrator is
	// off, which is the default, and the deep health check then
	// reports the system database as disabled rather than as
	// reachable. Set through SetSystemDatabaseProbe, once, after the
	// orchestrator starts and before the HTTP server does.
	systemDatabaseProbe SystemDatabaseProbe
	// sessions mints the BOOP-23 / BOOP-24 session
	// JWTs. Must be the same instance the auth package's
	// handlers + middleware hold: the logout revocation
	// list lives in the manager, so a logout only bites
	// tokens minted and verified through this pointer.
	// main.go injects one shared manager; nil disables
	// the session-mint path (reachable only in tests that
	// build a Handler by hand).
	sessions *auth.SessionManager
	// kmsProvider decrypts the per-tenant webhook secret
	// for every incoming webhook that resolves to a known
	// tenant. nil disables the tenant-aware path (the
	// receiver then verifies against cfg.WebhookSecret only,
	// preserving the pre-BOOP-12 behavior). The startup
	// wiring in main.go rejects a nil provider so this
	// field is non-nil in production; nil is only reachable
	// in tests that build a Handler by hand.
	kmsProvider kms.Provider

	// consecutiveConfigMapFallbacks tracks how many submitJob calls
	// in a row fell back to h.cfg.JobImage because currentJobImage
	// failed. Reset to 0 on each successful ConfigMap read. When
	// the count crosses consecutiveFallbackAlertAt, the receiver
	// logs at Error level instead of Warn so a sustained
	// staleness surfaces on log-based alerting instead of only on
	// grep. The original bug shape (receiver submits Jobs with
	// the env-var snapshot while the ConfigMap carries a newer
	// digest) returns under any persistent K8s API failure —
	// RBAC misconfiguration, deleted ConfigMap, wrong namespace.
	// Without an escalation, a sustained staleness is invisible.
	consecutiveConfigMapFallbacks     int
	consecutiveConfigMapFallbacksLock sync.Mutex

	// dedup is an in-memory FIFO ring keyed by X-GitHub-Delivery
	// header. GitHub's webhook deliveries are idempotent (the
	// same delivery ID represents the same physical event), so
	// a re-delivery should be a no-op. Without dedup, a transient
	// K8s API error (network blip, RBAC hiccup) could trigger a
	// second Create that lands while the first one is still
	// settling, leading to two reviews on the same head SHA.
	dedup *deliveryDedup

	// settledJobs is the BOOP-438 skip set: terminal Jobs whose
	// reconciler concerns are all closed (failure class classified
	// with nothing left to write, run status terminal and its tracked
	// PR completed, Lease released or definitively unreleasable)
	// leave reconcileJobsOnce's walk. The settled Job's one remaining
	// per-tick concern is the BOOP-303 pending-head dispatch, which
	// keeps firing. Entries are keyed by Job identity, not name (see
	// settledJobKey in k8s_reconcile.go): a failed Job's replacement
	// reclaims the deterministic name. In-memory by design: after a
	// receiver restart each still-listed terminal Job is
	// re-reconciled once, which is bounded, and entries are pruned
	// when the identity leaves the namespace List (K8s TTL).
	//
	// settledJobsMu guards every read and write. The poller is the
	// only production writer today, but the sibling maps on this
	// struct carry a lock because request goroutines share the
	// handler; the lock keeps that invariant structural instead of a
	// comment the next caller has to honor.
	settledJobs   map[string]struct{}
	settledJobsMu sync.Mutex

	// limiter caps the inbound webhook rate at the process
	// level. The exact limit (M4) is intentionally generous —
	// the receiver is one replica, so the only traffic it sees
	// is webhooks from GitHub, which are bounded by GitHub's
	// own delivery rate. The cap exists to stop a misconfigured
	// proxy (or a future test harness) from queueing tens of
	// thousands of webhooks against a single receiver.
	limiter *rate.Limiter

	// metrics is the Prometheus exposition backing store.
	// Lazily initialised on first /metrics scrape; the
	// receiver POSTs (findings, reactions, costs) populate
	// the counters as they land. Backfill from SQLite runs
	// once at startup so a restart doesn't reset the time
	// series to zero.
	metrics *metricsCounters

	// artifactsClient mints presigned URLs against
	// RustFS. Built lazily by the receiver startup;
	// nil-safe so older deployments that have not yet
	// wired BOOP-17/BOOP-18 still boot.
	artifactsClient *artifacts.Client

	// BOOP-31: per-user feedback rate limiter + per-
	// tenant on-demand review rate limiter. Both
	// run as keyed maps of *rate.Limiter so a flood
	// from one user / one tenant cannot starve the
	// others. The feedback key is the GitHub user
	// id from the session JWT; the on-demand review
	// key is the tenant id. Limiters are stored by
	// pointer so the Allow() call costs one mutex
	// acquisition per request — the alternative
	// (rate.Reserve) is heavier and we don't need it.
	feedbackLimiters   map[int64]*rate.Limiter
	feedbackLimitersMu sync.Mutex
	// previewLimiters is the BOOP-48 per-admin persona
	// preview limiter (10/hour; the call spends LLM budget).
	previewLimiters        map[string]*rate.Limiter
	previewLimitersMu      sync.Mutex
	onDemandReviewLimiters map[string]*rate.Limiter
	onDemandReviewMu       sync.Mutex
}

// consecutiveFallbackAlertAt is the threshold at which the
// receiver escalates the K8s ConfigMap fallback log line from
// Warn to Error. The number is small enough that a real outage
// (RBAC broken, ConfigMap deleted) trips it within a handful of
// webhooks, and large enough that a transient API blip stays at
// Warn. The threshold is a constant rather than a field because
// no operator has asked for it to be tunable and a misconfiguration
// here would be hard to detect.
const consecutiveFallbackAlertAt = 3

// deliveryDedup is a fixed-size FIFO ring keyed by the GitHub
// delivery ID. Sized for 4096 entries (well above the practical
// webhook rate for a single repo) so the dedup window covers a
// couple of hours of re-deliveries at p99 burst. The on-access
// order is not updated, so a hot entry can be evicted by newer
// deliveries once the ring fills — acceptable here because
// re-deliveries from GitHub are time-bounded and bursty.
type deliveryDedup struct {
	mu      sync.Mutex
	max     int
	entries map[string]time.Time
	order   []string // ring of insertion order; oldest first
}

func newDeliveryDedup(max int) *deliveryDedup {
	if max <= 0 {
		max = 4096
	}
	return &deliveryDedup{
		max:     max,
		entries: make(map[string]time.Time, max),
		order:   make([]string, 0, max),
	}
}

// seen reports whether this delivery ID was previously observed
// within the TTL. Records it on the first call. TTL is large
// enough (1 hour) to cover GitHub's re-delivery behaviour: GitHub
// retries on 5xx for up to ~3 days, but with a 30-min backoff
// after the first hour, so 1 hour catches the burst without
// holding entries forever.
func (d *deliveryDedup) seen(id string) bool {
	if d == nil || id == "" {
		return false
	}
	now := time.Now()
	cutoff := now.Add(-time.Hour)
	d.mu.Lock()
	defer d.mu.Unlock()
	if at, ok := d.entries[id]; ok && at.After(cutoff) {
		return true
	}
	// Evict the oldest entry if at capacity, then insert.
	if _, exists := d.entries[id]; !exists {
		if len(d.order) >= d.max {
			old := d.order[0]
			d.order = d.order[1:]
			delete(d.entries, old)
		}
		d.order = append(d.order, id)
	}
	d.entries[id] = now
	return false
}

func NewHandler(cfg Config, ghClient ghClientAPI, logger *slog.Logger) (*Handler, error) {
	kube, err := newInClusterClient()
	if err != nil {
		return nil, fmt.Errorf("kube client: %w", err)
	}
	if cfg.KMSProvider == nil {
		return nil, fmt.Errorf("KMSProvider is required (set BOOP_KMS_PROVIDER=noop or wire a real provider)")
	}
	// BOOP-23 / BOOP-24: the shared session manager is
	// required — the install flow mints a session JWT on
	// every `installation.created`, and it must be the
	// same manager the auth middleware verifies against.
	if cfg.Sessions == nil {
		return nil, fmt.Errorf("Sessions is required (build auth.NewSessionManager from BOOP_SESSION_JWT_SECRET)")
	}
	// 20 req/s sustained, 40 burst. The receiver is one
	// replica, so a single rate limiter covers the whole
	// process. The values are sized for a healthy steady state
	// (one webhook per minute per repo) plus headroom for
	// bursty re-deliveries.
	limiter := rate.NewLimiter(rate.Limit(20), 40)
	h := &Handler{
		cfg:         cfg,
		logger:      logger,
		kube:        kube,
		ghClient:    ghClient,
		kmsProvider: cfg.KMSProvider,
		sessions:    cfg.Sessions,
		dedup:       newDeliveryDedup(4096),
		limiter:     limiter,
		// BOOP-18: build the RustFS client from the
		// receiver config. Lazily initialised; the
		// first Presign* call dials. Empty endpoint /
		// creds keep Configured() false so a fresh
		// deployment without the Secret returns 503
		// instead of a panic at handler time.
		artifactsClient: artifacts.NewFromConfig(artifacts.Config{
			Endpoint:       cfg.RustFSEndpoint,
			PublicEndpoint: cfg.RustFSPublicEndpoint,
			AccessKey:      cfg.RustFSAccessKey,
			SecretKey:      cfg.RustFSSecretKey,
			Bucket:         cfg.RustFSBucket,
			Region:         "us-east-1",
			Logger:         logger,
		}),
		// BOOP-31/c: per-user feedback rate limiter +
		// per-tenant on-demand review rate limiter.
		// Both maps must be non-nil before the first
		// POST lands; the handlers lazy-create entries
		// on a miss but write into the map directly,
		// so a nil map panics with "assignment to entry
		// in nil map". Initialised here so production
		// never hits that path.
		feedbackLimiters:       make(map[int64]*rate.Limiter),
		onDemandReviewLimiters: make(map[string]*rate.Limiter),
		previewLimiters:        make(map[string]*rate.Limiter),
	}
	if cfg.DBPath != "" {
		// BOOP-47: DBPath now carries the Postgres DSN
		// (BOOP_DATABASE_URL); the Open signature gained
		// the context the migration runner needs.
		s, err := store.Open(context.Background(), cfg.DBPath)
		if err != nil {
			return nil, fmt.Errorf("open store: %w", err)
		}
		h.store = s
	}
	return h, nil
}

// SetSystemDatabaseProbe attaches the durable orchestrator's
// system-database probe to the deep health check.
//
// It is called once, after the orchestrator's context is created and
// before the HTTP server starts. The order is not arbitrary: the
// orchestrator's context is created after the receiver's store
// (BOOP-523), so the probe exists only once the handler does, and
// the health check has to be able to answer before the first request
// arrives.
func (h *Handler) SetSystemDatabaseProbe(probe SystemDatabaseProbe) {
	h.systemDatabaseProbe = probe
}

func (h *Handler) Health(w http.ResponseWriter, r *http.Request) {
	// /health?deep=1 runs the store's deep check (Postgres
	// table-count probe) and
	// returns 503 if the result is anything other than "ok".
	// Used by the readiness probe in front of the receiver and
	// by operators debugging a suspect DB; the default /health
	// stays a cheap always-200 so a broken DB does not cause
	// the receiver to be killed by the kubelet.
	if r.URL.Query().Get("deep") == "1" {
		h.deepHealth(w, r)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "ok")
}

// deepHealth runs the store's deep check and reports
// the result. 200 with a JSON body on success; 503 with the
// check result on failure. The data layer must be enabled
// (DB_PATH set) for this endpoint to do anything useful; a
// disabled data layer still returns 200 because the dashboard
// is not the receiver's critical-path surface.
func (h *Handler) deepHealth(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"status":"ok","data_layer":"disabled"}`)
		return
	}
	ok, result, err := h.store.DeepCheck()
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		// Log the raw error server-side so an operator can
		// correlate the 503 with the actual SQLite failure, but
		// do not echo it to the client. The /health?deep=1
		// endpoint is unauthenticated and any error string
		// could leak file paths, table names, or driver-level
		// internals to a probe client.
		h.logger.Warn("deepHealth: store check failed", "err", err)
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"status":"error"}`)
		return
	}
	stats, _ := h.store.Stats(r.Context())
	status := "ok"
	httpStatus := http.StatusOK
	if !ok {
		status = "fail"
		httpStatus = http.StatusServiceUnavailable
	}
	// BOOP-523: the orchestrator's system database. The receiver
	// cannot orchestrate a review without it, so an unreachable
	// system database is a failed deep check rather than a note.
	// With the orchestrator off there is no system database to
	// reach, and the field says so instead of claiming a success
	// that was never measured.
	systemDatabase := "disabled"
	if h.systemDatabaseProbe != nil {
		if err := h.systemDatabaseProbe.SystemDatabaseReachable(r.Context()); err != nil {
			h.logger.Warn("deepHealth: the orchestrator's system database did not answer", "err", err)
			systemDatabase = "unreachable"
			status = "fail"
			httpStatus = http.StatusServiceUnavailable
		} else {
			systemDatabase = "reachable"
		}
	}
	body := map[string]any{
		"status":          status,
		"quick_check":     result,
		"runs":            stats.Runs,
		"telemetry":       stats.Telemetry,
		"file_bytes":      stats.FileBytes,
		"freelist_pages":  stats.FreelistCount,
		"system_database": systemDatabase,
	}
	buf, _ := json.Marshal(body)
	w.WriteHeader(httpStatus)
	_, _ = w.Write(buf)
}

const (
	webhookTimeout = 8 * time.Second
)

func (h *Handler) HandleWebhook(w http.ResponseWriter, r *http.Request) {
	h.handleWebhookWithSlug(w, r, "")
}

// HandleTenantWebhook is the BOOP-22 per-tenant webhook
// entry point. The Traefik IngressRoute routes every
// /webhook/<slug> prefix here; the slug in the path is the
// canonical tenant id the controller provisioned for the
// tenant row. Resolving the tenant by slug before HMAC
// verify means the receiver can decrypt the per-tenant
// webhook secret without first trusting the X-GitHub-
// Installation-ID header (a hostile proxy could forge
// that). A missing or unknown slug is a 404 — we do not
// fall through to the legacy single-App path; that lives
// under /webhook/legacy for the duration of the migration
// (BOOP-22, BOOP-23).
func (h *Handler) HandleTenantWebhook(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	if slug == "" {
		// Path pattern requires {slug}, so an empty
		// value is a routing bug, not a hostile
		// request. 404 keeps the surface honest.
		http.Error(w, "tenant slug required", http.StatusNotFound)
		return
	}
	h.handleWebhookWithSlug(w, r, slug)
}

// handleWebhookWithSlug is the shared webhook pipeline
// (BOOP-22 + BOOP-12 + QUB-113 + M3 + M4). The slug
// argument selects the resolution path:
//
//   - slug == "": legacy /webhook/legacy path. The tenant
//     is resolved from the body's installation.id after
//     HMAC; no tenant match falls through to
//     cfg.WebhookSecret when BOOP_KEEP_LEGACY_WEBHOOK_SECRET
//     is on. This is the pre-BOOP-22 behavior.
//   - slug != "": BOOP-22 per-tenant path. The tenant is
//     resolved from the slug first; if no tenant matches
//     the slug, the request is rejected with 404 before
//     any cryptographic work happens. The HMAC secret
//     comes from the slug's tenant row, never from the
//     env-var fallback — a per-tenant App can never
//     accidentally verify against the homelab secret.
//
// The split is the load-bearing change: the per-tenant
// path trusts the URL prefix, not the body envelope, so
// the verify secret is correctly scoped before the
// HMAC check. A failure to find a slug → 404; a failure
// to find a tenant in the legacy path → legacy fallback.
func (h *Handler) handleWebhookWithSlug(w http.ResponseWriter, r *http.Request, slug string) {
	ctx, cancel := context.WithTimeout(r.Context(), webhookTimeout)
	defer cancel()
	deliveryID := r.Header.Get("X-GitHub-Delivery")
	event := r.Header.Get("X-GitHub-Event")
	sig := r.Header.Get("X-Hub-Signature-256")

	// M4: process-level rate limit. Cheap to check, runs before
	// any expensive work (HMAC verify, K8s API call). The
	// limit is per-process; a single replica Deployment makes
	// that the cluster-wide limit. Returns 429 with
	// Retry-After so a backoff-aware client (or a future
	// Traefik middleware) backs off cleanly.
	if h.limiter != nil && !h.limiter.Allow() {
		h.logger.Warn("rate limited", "delivery", deliveryID)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		h.logger.Warn("read body", "delivery", deliveryID, "err", err)
		http.Error(w, "read body", http.StatusBadRequest)
		return
	}
	defer r.Body.Close()

	// resolveInstallationID is body-bound: it pulls
	// installation.id from the GitHub payload (or the
	// X-GitHub-Installation-ID header a proxy may inject).
	// We need it for the legacy path and for the audit
	// log on the per-tenant path. A parse failure is
	// 411 on the legacy path (we need it to look up the
	// tenant) and 411 on the per-tenant path (a hostile
	// body shouldn't get a free ack).
	installationID, err := resolveInstallationID(r.Header.Get("X-GitHub-Installation-ID"), body)
	if err != nil {
		h.logger.Warn("invalid installation id", "delivery", deliveryID, "slug", slug, "err", err)
		http.Error(w, "invalid installation id", http.StatusBadRequest)
		return
	}

	// BOOP-22: slug-first resolve. When the slug is
	// set (the /webhook/<slug> path), we resolve the
	// tenant by id before HMAC. A missing tenant is a
	// 404 — the receiver does not silently fall through
	// to a different secret, because that would let a
	// unknown slug verify against whatever the legacy
	// path holds, which is exactly the cross-tenant
	// confusion the routing is here to prevent.
	var (
		verifySecret string
		tenantID     string
		lookupOK     bool
	)
	if slug != "" {
		secret, id, status := h.resolveVerifySecretBySlug(ctx, slug)
		switch status {
		case verifyUnknownTenant:
			h.logger.Warn("unknown tenant slug", "delivery", deliveryID, "slug", slug)
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		case verifySecretUnavailable:
			// 2026-09-17 review: the tenant exists but its
			// secret is unreadable (KMS outage, missing
			// blob). 503 keeps the delivery retryable — a
			// 404 here would permanently drop every
			// delivery for the tenant for the length of the
			// outage. GitHub treats a 5xx as retryable.
			h.logger.Warn("tenant secret unavailable", "delivery", deliveryID, "slug", slug)
			w.Header().Set("Retry-After", "5")
			http.Error(w, "tenant secret unavailable", http.StatusServiceUnavailable)
			return
		}
		verifySecret, tenantID, lookupOK = secret, id, true
	} else {
		var status verifySecretStatus
		verifySecret, tenantID, status = h.resolveVerifySecret(ctx, installationID)
		switch status {
		case verifySecretUnavailable:
			// Same retryability contract as the slug path:
			// the delivery is signed with the resolved
			// tenant's secret, so the legacy-secret
			// fallback could only 412 it (non-retryable).
			h.logger.Warn("tenant secret unavailable", "delivery", deliveryID, "installation", installationID)
			w.Header().Set("Retry-After", "5")
			http.Error(w, "tenant secret unavailable", http.StatusServiceUnavailable)
			return
		case verifyUnknownTenant:
			// No tenant match. The legacy
			// cfg.WebhookSecret fallback is
			// opt-in (BOOP-112): it verifies
			// only when
			// BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1
			// — the posture a deployment sets
			// while the platform App still
			// onboards new signups through
			// this path. Unset, or an empty
			// legacy secret, fails closed
			// with a 412.
			if !h.cfg.KeepLegacyWebhookSecret || h.cfg.WebhookSecret == "" {
				h.logger.Warn("no verify secret", "delivery", deliveryID, "installation", installationID)
				http.Error(w, "no verify secret", http.StatusUnauthorized)
				return
			}
			verifySecret = h.cfg.WebhookSecret
			tenantID = ""
		}
	}

	if !verifySignature(sig, body, verifySecret) {
		h.logger.Warn("invalid signature", "delivery", deliveryID, "installation", installationID, "tenant", tenantID, "slug", slug)
		// QUB-113: HMAC verification ledger. Every
		// verification attempt — pass or fail — lands
		// in audit_events so a future compliance audit
		// can answer "who sent us a webhook between
		// X and Y?" without grepping receiver logs.
		// The peer is the only stable identity for a
		// failure (the secret is unknown), so the
		// actor is "unauthenticated:<peer>" rather
		// than the dashboard-token-derived actor.
		// For passes the actor is "github-webhook"
		// because GitHub is the only legitimate
		// signer of the secret.
		if h.store != nil {
			if _, err := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
				Action:   "webhook.hmac.fail",
				Actor:    hmacFailActor(r),
				TargetID: deliveryID,
				Details: store.MarshalDetails(map[string]any{
					"event":           event,
					"has_sig":         sig != "",
					"tenant":          tenantID,
					"slug":            slug,
					"installation":    installationID,
					"legacy_fallback": slug == "" && !lookupOK,
				}),
			}); err != nil {
				// Non-fatal: a failed audit row does
				// not delay the 412 response.
				h.logger.Warn("hmac fail audit", "err", err)
			}
		}
		http.Error(w, "invalid signature", http.StatusUnauthorized)
		return
	}
	// QUB-113: pass-side audit. Lower volume than
	// fail (legitimate traffic is bounded by GitHub's
	// delivery rate), so the audit table stays small
	// and the row is cheap. Stored with the actor as
	// "github-webhook" — the BOOP-22 / BOOP-12
	// tenant lookup runs in resolveVerifySecret
	// above and the result is captured in the
	// details column for an operator's audit-trail
	// walk.
	if h.store != nil {
		if _, err := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
			Action:   "webhook.hmac.pass",
			Actor:    "github-webhook",
			TargetID: deliveryID,
			Details: store.MarshalDetails(map[string]any{
				"event":           event,
				"tenant":          tenantID,
				"slug":            slug,
				"installation":    installationID,
				"legacy_fallback": slug == "" && !lookupOK,
			}),
		}); err != nil {
			h.logger.Warn("hmac pass audit", "err", err)
		}
	}

	// M3: dedup on X-GitHub-Delivery. GitHub's webhook
	// deliveries are idempotent: a re-delivery of the same
	// physical event uses the same delivery ID. Without
	// dedup, a transient K8s error (network blip, RBAC hiccup)
	// could trigger a second review on the same head SHA.
	// We dedup AFTER the HMAC check so an unauthenticated
	// attacker cannot poison the dedup table.
	if h.dedup != nil && deliveryID != "" && h.dedup.seen(deliveryID) {
		h.logger.Info("duplicate delivery", "delivery", deliveryID, "event", event)
		writeAck(w, "duplicate", "delivery id already processed", deliveryID)
		return
	}

	// BOOP-43: an offboarded tenant's deliveries ack as
	// ignored (202) so GitHub stops retrying, but nothing
	// runs. The check sits after the HMAC verify so only the
	// legitimate sender learns the tenant is gone.
	if tenantID != "" && h.store != nil {
		if t, terr := h.store.GetTenant(ctx, tenantID); terr == nil && t.OffboardedAt != nil {
			h.logger.Info("offboarded tenant, dropping webhook", "delivery", deliveryID, "tenant", tenantID)
			writeAck(w, "ignored", "tenant offboarded", deliveryID)
			return
		}
	}

	switch event {
	case "pull_request":
		// BOOP-29: tenantID flows in so the prs
		// upsert can attribute the PR even on actions the
		// review pipeline ignores.
		h.handlePullRequest(ctx, w, deliveryID, installationID, tenantID, body)
	case "issue_comment":
		// tenantID flows in so the comment-triggered review
		// attributes to the verified tenant (2026-09-17 review
		// F2) — the only switch case that previously dropped it.
		h.handleIssueComment(ctx, w, deliveryID, installationID, tenantID, body)
	case "installation", "installation_repositories":
		// BOOP-23: per-tenant GitHub App onboarding.
		// The slug-first resolve above already matched
		// this delivery to a tenant row; the HMAC
		// verify ran against the tenant's decrypted
		// webhook secret. The handler creates the
		// tenant row if it does not yet exist (a fresh
		// install), upserts the admin membership,
		// runs OnboardTenantRepo for each repo, and
		// replies with X-Boop-Session-Setup on
		// `installation.created` so the installer's
		// browser can land on /t/<slug>/home
		// authenticated.
		//
		// The legacy path (slug == "", /webhook/legacy)
		// rides the free-signup PoC branch instead: the
		// PLATFORM App's installation.created provisions
		// a new tenant row keyed by the account login,
		// with the platform App's OAuth credentials
		// stamped in (stock GitHub delivers neither
		// client_id nor client_secret in the webhook).
		// handleLegacyInstallation keeps the same
		// 503-retry contract for a deployment whose
		// boop-secrets PLATFORM_OAUTH_* keys have not
		// landed yet.
		if slug == "" {
			if event == "installation" {
				h.handleLegacyInstallation(ctx, w, deliveryID, body)
			} else {
				// installation_repositories on the
				// legacy path: the resolved tenantID
				// (installation-id lookup in
				// resolveVerifySecret) is the only
				// identity we have. An unknown tenant
				// (the first delivery raced the
				// created event) acks ignored so
				// GitHub retries after the row lands;
				// a known one syncs through the same
				// helper the per-tenant path rides
				// (F5), with the parse done here once.
				if tenantID == "" {
					h.logger.Warn("legacy repo event before onboarding", "delivery", deliveryID, "installation", installationID)
					writeAck(w, "ignored", "installation not onboarded yet", deliveryID)
					return
				}
				meta, handled, err := parseInstallation(body)
				if err != nil {
					h.logger.Warn("parse installation", "delivery", deliveryID, "err", err)
					http.Error(w, "parse installation", http.StatusBadRequest)
					return
				}
				if !handled {
					h.logger.Debug("ignored installation action", "delivery", deliveryID, "action", meta.Action)
					writeAck(w, "ignored", "installation action not handled", deliveryID)
					return
				}
				h.syncRepositoriesEvent(ctx, w, deliveryID, tenantID, meta)
			}
			return
		}
		h.handleInstallation(ctx, w, deliveryID, slug, tenantID, body)
	default:
		h.logger.Debug("ignored event", "delivery", deliveryID, "event", event)
		writeAck(w, "ignored", "event not handled", deliveryID)
	}
}

// prStateFromPayload maps the pull_request payload's
// (action, state, merged) triple to the prs state
// enum. GitHub fires `closed` for both a plain close and a
// merge; `merged` is the discriminator. Anything else
// (opened, synchronize, reopened, edited…) is `open`.
func prStateFromPayload(action, state string, merged bool) store.PRState {
	switch {
	case action == "closed" && merged:
		return store.PRStateMerged
	case action == "closed":
		return store.PRStateClosed
	case state == "merged":
		return store.PRStateMerged
	case state == "closed":
		return store.PRStateClosed
	default:
		return store.PRStateOpen
	}
}

// verifySecretStatus is the tri-state outcome of the two
// resolveVerifySecret helpers. The distinction matters for the
// HTTP contract (2026-09-17 review): a missing tenant is a
// routing miss (404, GitHub will not retry), but a tenant that
// RESOLVED while its secret is unreadable is a receiver-side
// outage (503, retryable) — answering 4xx there permanently
// drops the tenant's deliveries for the length of the KMS
// blip.
type verifySecretStatus int

const (
	verifyOK                verifySecretStatus = iota
	verifyUnknownTenant                        // no tenant row matched the slug/installation
	verifySecretUnavailable                    // tenant row matched but the secret is missing or undecryptable
)

// prStateFromFetched maps a PR fetched via the GitHub
// API (the issue_comment and on-demand fill-in paths) to the
// prs state enum. The REST payload's state is
// open/closed with merged as a separate boolean, so there is no
// action string to discriminate — merged wins, then closed
// (2026-09-17 review: both fill-ins hardcoded open, which
// landed a stale "open" row for a `@BoopPr review` on a merged
// PR until the next pull_request event corrected it).
func prStateFromFetched(state string, merged bool) store.PRState {
	switch {
	case merged:
		return store.PRStateMerged
	case state == "closed":
		return store.PRStateClosed
	default:
		return store.PRStateOpen
	}
}

// resolveVerifySecretBySlug is the BOOP-22 slug-first
// variant of resolveVerifySecret. The lookup hits the
// tenants.id primary key (an O(1) read) so the per-webhook
// overhead is negligible. A missing tenant is treated as a
// routing miss (verifyUnknownTenant), not as "fall through to
// the env-var secret" — the per-tenant path never falls
// through, by design. A tenant whose secret blob is missing or
// undecryptable is verifySecretUnavailable so the caller can
// answer 503 and let GitHub ride the outage out.
//
// The returned tuple matches resolveVerifySecret's
// shape so callers can use either helper without
// reshaping.
func (h *Handler) resolveVerifySecretBySlug(ctx context.Context, slug string) (secret, tenantID string, status verifySecretStatus) {
	if h.store == nil || h.kmsProvider == nil {
		return "", "", verifyUnknownTenant
	}
	tenant, err := h.store.LookupTenantBySlug(ctx, slug)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Warn("tenant lookup by slug failed", "slug", slug, "err", err)
		}
		return "", "", verifyUnknownTenant
	}
	if len(tenant.WebhookSecretEnc) == 0 {
		// Same shape as resolveVerifySecret: a
		// tenant row exists but the encrypted
		// secret is missing. Logged at Warn so an
		// operator notices (the seed path is the
		// only writer and writes both atomically;
		// a missing blob is operator error).
		h.logger.Warn("tenant has no webhook secret", "tenant", tenant.ID, "slug", slug)
		return "", tenant.ID, verifySecretUnavailable
	}
	plaintext, err := kms.Open(ctx, h.kmsProvider, tenant.WebhookSecretEnc)
	if err != nil {
		h.logger.Warn("tenant secret decrypt failed", "tenant", tenant.ID, "err", err)
		return "", tenant.ID, verifySecretUnavailable
	}
	return string(plaintext), tenant.ID, verifyOK
}

// resolveVerifySecret returns the plaintext secret to use
// for HMAC verify, the matching tenant id (empty when no
// tenant matched), and the lookup status. The returned
// tuple is the BOOP-12 glue between the store layer
// (which sees only ciphertext) and the handler's verify
// path.
//
// The lookup is best-effort. A store failure on the
// installation lookup is logged and treated as "no tenant
// match" (verifyUnknownTenant) — the handler then falls
// back to cfg.WebhookSecret so a transient backend hiccup
// does not drop legitimate GitHub deliveries. But a
// tenant that RESOLVED whose secret is missing or
// undecryptable is verifySecretUnavailable, not a
// fallback: the delivery is signed with that tenant's
// secret, so the legacy secret cannot verify it and the
// fallback would only turn a retryable outage into a
// non-retryable 412 (2026-09-17 review). The caller
// answers 503 and the operator's log line is the
// breadcrumb to fix the cluster side.
func (h *Handler) resolveVerifySecret(ctx context.Context, installationID int64) (secret, tenantID string, status verifySecretStatus) {
	if h.store == nil || h.kmsProvider == nil {
		// Data layer disabled or KMS provider not
		// configured — the handler falls through to the
		// legacy env-var path in HandleWebhook. We do
		// not return cfg.WebhookSecret here because the
		// fallback decision is the caller's; we just
		// signal "no tenant lookup happened".
		return "", "", verifyUnknownTenant
	}
	tenant, err := h.store.LookupTenantByInstallation(ctx, installationID)
	if err != nil {
		// ErrUnknownTenant is the common case (legacy
		// installs during the migration window). Any
		// other error is logged at Warn so a stuck
		// store surfaces in the receiver's log feed.
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Warn("tenant lookup failed", "installation", installationID, "err", err)
		}
		return "", "", verifyUnknownTenant
	}
	if len(tenant.WebhookSecretEnc) == 0 {
		// Tenant row exists but has no encrypted secret.
		// The seed path (212e) writes both atomically, so
		// a missing blob is operator error — 503, not a
		// legacy-secret fallback that would 412 a
		// legitimately-signed delivery (2026-09-17 review).
		h.logger.Warn("tenant has no webhook secret", "tenant", tenant.ID, "installation", installationID)
		return "", tenant.ID, verifySecretUnavailable
	}
	plaintext, err := kms.Open(ctx, h.kmsProvider, tenant.WebhookSecretEnc)
	if err != nil {
		// KMS failure is fatal for this tenant: a key
		// rotation in progress, OpenBao unreachable, or
		// a malformed blob. verifySecretUnavailable makes
		// the caller answer 503 — GitHub treats a 5xx as
		// retryable, which is the whole point: the
		// delivery must ride the outage out, not die with
		// a 412 that nothing will re-drive.
		h.logger.Warn("tenant secret decrypt failed", "tenant", tenant.ID, "err", err)
		return "", tenant.ID, verifySecretUnavailable
	}
	return string(plaintext), tenant.ID, verifyOK
}

func (h *Handler) handlePullRequest(ctx context.Context, w http.ResponseWriter, delivery string, installationID int64, tenantID string, body []byte) {
	pr, err := parsePullRequest(body)
	if err != nil {
		h.logger.Warn("parse pull_request", "delivery", delivery, "err", err)
		http.Error(w, "parse pull_request", http.StatusBadRequest)
		return
	}
	// BOOP-29: track the PR before any gate. Every
	// pull_request event lands here regardless of action,
	// label, or tenant pause — the PRs feed (BOOP-42)
	// wants the row whether or not a review was triggered.
	// A reviewable action then flows on to the review
	// pipeline below; the upsert never touches
	// review_status (that is MarkPRReviewStatus's column).
	// Unknown-tenant deliveries (legacy path, no slug
	// match) have no tenant to attribute and stay
	// untracked.
	if tenantID != "" && h.store != nil {
		if _, err := h.store.UpsertPR(ctx, store.PR{
			TenantID:     tenantID,
			Owner:        pr.Owner,
			Repo:         pr.Repo,
			PRNumber:     pr.Number,
			HeadSHA:      pr.HeadSHA,
			BaseSHA:      pr.BaseSHA,
			AuthorLogin:  pr.AuthorLogin,
			AuthorUserID: pr.AuthorUserID,
			Title:        pr.Title,
			State:        prStateFromPayload(pr.Action, pr.PRState, pr.Merged),
		}); err != nil {
			// Non-fatal: the PR feed lags, the review
			// pipeline must not. Log and continue.
			h.logger.Warn("track pr", "delivery", delivery, "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number), "err", err)
		}
	}
	// BOOP-162: the auto-fix carve-out. Every non-opened action
	// stays acked-ignored except a synchronize that is BOTH
	// bot-authored AND carrying the `Auto-fix: boop` trailer — the
	// fix stage's own push, which is the automatic re-review's
	// trigger. Two independent checks gate it (isAutoFixPush); the
	// runner's depth-of-one check (BOOP-160: a fix commit's head
	// never fixes again) — not this handler — is what stops
	// review → fix → re-review from spinning. A human push resets
	// the chain the same way: it fails check 1 here.
	autoFixPush := false
	// plainPush is a human push that should be reviewed. It is
	// deferred until after the shared skip-label and pause gates.
	plainPush := false
	if pr.Action == "synchronize" {
		autoFixPush = h.isAutoFixPush(ctx, delivery, installationID, pr)
		if !autoFixPush {
			// BOOP-303: a human push is a review trigger. The gate
			// order still matters: it must run AFTER the skip-label and
			// pause checks below, or a paused tenant or skip-labeled PR
			// would start a Job through this path.
			plainPush = true
		} else {
			h.logger.Info("auto-fix re-review", "delivery", delivery,
				"pr", fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number), "sha", pr.HeadSHA)
		}
	} else if !isReviewableAction(pr.Action) {
		h.logger.Debug("ignored action", "delivery", delivery, "action", pr.Action)
		writeAck(w, "ignored", "action not reviewable", delivery)
		return
	}
	if hasLabel(pr.Labels, skipReviewLabel) {
		h.logger.Debug("ignored label", "delivery", delivery, "label", skipReviewLabel)
		writeAck(w, "ignored", "skip-review label present", delivery)
		return
	}
	// QUB-108: operator-controlled pause short-circuits the
	// webhook before any K8s / GitHub work. The ack still
	// goes out so GitHub doesn't retry. BOOP-43: a tenant
	// pause (admin surface) acks with the rate_limited class;
	// an installation mute keeps the "ignored" shape.
	if reason, paused := h.pausedReason(ctx, delivery, installationID, tenantID); paused {
		h.writePausedAck(w, delivery, reason)
		return
	}
	if plainPush {
		// BOOP-303: coalesce or submit the push now that the shared
		// gates (skip-label, pause) have passed.
		h.handleSynchronize(ctx, w, delivery, installationID, tenantID, pr)
		return
	}
	client := h.ghClient.ClientFor(installationID)
	// Check for duplicate before submitting a Job — otherwise a
	// re-delivery of the same head SHA can schedule a second K8s Job.
	if !h.claimWebhookJobSlot(ctx, delivery, tenantID, pr.Owner, pr.Repo, pr.Number, pr.HeadSHA, w) {
		return
	}
	reviewNumber, previousHeadSHA, err := h.computeReviewNumber(ctx, client, pr.Owner, pr.Repo, pr.Number)
	if err != nil {
		h.logger.Warn("count prior reviews", "delivery", delivery, "err", err)
		// Non-fatal — fall back to 1; the runner still runs.
		reviewNumber = 1
		previousHeadSHA = ""
	}
	// QUB-99: createJob is the only durable side effect for this
	// path. There is no status comment to react to for plain PR
	// events, so the call returns without further side effects.
	// The runner creates the initial status comment on its first
	// PATCH (BOOP_STATUS_COMMENT_ID is passed as 0).
	// tenantID doubles as verifiedTenantID: it is the tenant
	// whose secret HMAC-verified this delivery (slug-resolved on
	// the per-tenant path, installation-resolved on the legacy
	// path, "" on the legacy fallback).
	// BOOP-162: on the auto-fix carve-out the trigger is the bot's
	// own push — no user triggered it, so the prs row's triggered_by
	// carries the bot copy (userID 0 → NULL id) and the status thread
	// renders the same string. The feature-flag rollout bucket hashes
	// 0 here: deterministic, and the re-review's own fix stage is
	// depth-blocked anyway.
	triggeredBy := ""
	triggeredByUserID := pr.AuthorUserID
	if autoFixPush {
		triggeredBy = autoFixTriggerCopy
		triggeredByUserID = 0
	}
	h.submitJob(ctx, w, submitJobArgs{
		delivery:          delivery,
		owner:             pr.Owner,
		repo:              pr.Repo,
		number:            pr.Number,
		headSHA:           pr.HeadSHA,
		baseRef:           pr.BaseRef,
		previousHeadSHA:   previousHeadSHA,
		reason:            fmt.Sprintf("pull_request.%s", pr.Action),
		triggeredBy:       triggeredBy,
		triggeredByUserID: triggeredByUserID,
		installationID:    installationID,
		reviewNumber:      reviewNumber,
		labels:            pr.Labels,
		verifiedTenantID:  tenantID,
	})
}

// autoFixTriggerCopy is the "Triggered by" attribution the status
// thread renders on an auto-fix re-review (BOOP-162). The push is
// the bot's own; there is no @user to attribute, so the mechanism
// is the attribution.
const autoFixTriggerCopy = "BoopPr[bot] (auto-fix)"

// autoFixTrailerRe matches the trailer the runner writes on a fix
// commit (BOOP-161): a whole line reading `Auto-fix: boop`,
// case-insensitive, outer space/tab tolerant, nothing else on the
// line. The vocabulary is EXACTLY the runner matcher's
// (hasAutoFixTrailer, apps/runner/src/lib/autofix.ts): inner
// whitespace must not differ between the two, or a tolerated variant
// re-reviews without the depth skip and burns a fix pass (review F1
// on the wave PR). The mirrored variant tests —
// TestBOOP413_TrailerRegexIsLineExact here, the hasAutoFixTrailer
// mirror in autofix.test.ts — pin the same accept/reject decisions
// on both sides.
var autoFixTrailerRe = regexp.MustCompile(`(?mi)^[ \t]*auto-fix: boop[ \t]*$`)

// isAutoFixPush reports whether this synchronize delivery is the
// auto-fix stage's own push (BOOP-162). Two independent checks gate
// it, in order:
//
//  1. Bot-authored: the payload's sender.login equals the App's bot
//     login (cfg.BotLogin, refreshed from the API the same way the
//     self-comment filter does), with the head commit's committer
//     account as the fallback — sender attribution for App-driven
//     pushes must still be verified against a real event.
//  2. The trailer: the head commit's message carries `Auto-fix:
//     boop`, fetched with the installation token. One API call,
//     made on every carve-out candidate (the committer fallback
//     needs the same fetch).
//
// Either check fails → false, and the caller acks ignored exactly
// as before. A commit-fetch error is treated as not-matching: an
// unknown push never triggers (fail closed).
func (h *Handler) isAutoFixPush(ctx context.Context, delivery string, installationID int64, pr prMeta) bool {
	if pr.Action != "synchronize" {
		return false
	}
	if h.ghClient == nil {
		return false
	}
	botLogin := h.cfg.BotLogin
	if apiLogin, err := h.ghClient.AppBotLogin(ctx, installationID); err == nil && apiLogin != "" {
		botLogin = apiLogin
	} else if err != nil {
		h.logger.Warn("fetch app bot login, falling back to env", "delivery", delivery, "installation", installationID, "err", err)
	}
	if botLogin == "" {
		return false
	}
	client := h.ghClient.ClientFor(installationID)
	meta, err := client.FetchCommitMeta(ctx, pr.Owner, pr.Repo, pr.HeadSHA)
	if err != nil {
		// Fail closed: an unknown push never triggers a review.
		h.logger.Warn("auto-fix carve-out commit fetch failed", "delivery", delivery, "err", err)
		return false
	}
	botAuthored := (pr.SenderLogin != "" && strings.EqualFold(pr.SenderLogin, botLogin)) ||
		(meta.CommitterLogin != "" && strings.EqualFold(meta.CommitterLogin, botLogin))
	if !botAuthored {
		return false
	}
	return autoFixTrailerRe.MatchString(meta.Message)
}

func (h *Handler) handleIssueComment(ctx context.Context, w http.ResponseWriter, delivery string, installationID int64, tenantID string, body []byte) {
	ic, err := parseIssueComment(body)
	if err != nil {
		h.logger.Warn("parse issue_comment", "delivery", delivery, "err", err)
		http.Error(w, "parse issue_comment", http.StatusBadRequest)
		return
	}
	// QUB-108: operator-controlled pause short-circuits the
	// webhook before any K8s / GitHub work. The ack still
	// goes out so GitHub doesn't retry. BOOP-43: same
	// tenant-vs-install split as the pull_request path.
	if reason, paused := h.pausedReason(ctx, delivery, installationID, tenantID); paused {
		h.writePausedAck(w, delivery, reason)
		return
	}
	if ic.Action != "created" {
		h.logger.Debug("ignored comment action", "delivery", delivery, "action", ic.Action)
		writeAck(w, "ignored", "comment action not created", delivery)
		return
	}
	if ic.IssuePullRequestURL == "" {
		h.logger.Debug("comment on a plain issue, not a PR", "delivery", delivery, "issue", ic.IssueNumber)
		writeAck(w, "ignored", "comment is on an issue, not a PR", delivery)
		return
	}
	// M5: ask the GitHub API for the App's own login so the
	// self-mention check uses the canonical answer instead of a
	// hard-coded BOT_LOGIN env var. The env var is the fallback
	// when the API call fails (e.g. a network blip at startup, or
	// an air-gapped install) — the receiver still ships, it just
	// may mis-attribute one webhook. Failures are logged so a
	// persistent outage surfaces in the receiver's metrics.
	botLogin := h.cfg.BotLogin
	// AppBotLogin is intentionally bounded only by the outer 8s
	// webhookTimeout. It is non-fatal (logs Warn and falls back
	// to the env var on error) so it shares the budget with the
	// downstream GitHub calls rather than carving out its own
	// 5s. Per-call wrapping lives in client.go for the calls
	// that are on the critical path.
	if h.ghClient != nil {
		if apiLogin, err := h.ghClient.AppBotLogin(ctx, installationID); err == nil {
			botLogin = apiLogin
		} else {
			h.logger.Warn("fetch app bot login, falling back to env", "delivery", delivery, "installation", installationID, "err", err)
		}
	}
	if botLogin != "" && strings.EqualFold(ic.SenderLogin, botLogin) {
		h.logger.Debug("ignored self-mention", "delivery", delivery, "sender", ic.SenderLogin)
		writeAck(w, "ignored", "self-mention", delivery)
		return
	}
	if !requestsReview(ic.CommentBody) {
		h.logger.Debug("comment does not request review", "delivery", delivery)
		writeAck(w, "ignored", "no `@BoopPr review` request", delivery)
		return
	}

	client := h.ghClient.ClientFor(installationID)
	pr, err := client.FetchPullRequest(ctx, ic.Owner, ic.Repo, ic.IssueNumber)
	if err != nil {
		h.logger.Error("fetch pull request", "delivery", delivery, "pr", fmt.Sprintf("%s/%s#%d", ic.Owner, ic.Repo, ic.IssueNumber), "err", err)
		http.Error(w, "fetch pr", http.StatusBadGateway)
		return
	}

	// 2026-09-17 review F2: track the PR for the verified tenant
	// before the duplicate claim, mirroring handlePullRequest's
	// upsert. Placement note (2026-09-17 review): this sits AFTER
	// the pause gate — unlike handlePullRequest, whose upsert
	// runs before its gates — because the PR details come from
	// the GitHub fetch, which itself sits behind the comment
	// gates. The drift is benign: a paused tenant creates no Job,
	// so MarkPRReviewStatus never needs the row; the next
	// pull_request event on the slug path tracks it instead. The
	// fill-in only fires when the row is missing (the PR webhook
	// routed to a different/no tenant while the comment arrived
	// on this one) — without it, MarkPRReviewStatus below finds
	// no row and the PR never appears in the tenant's PR feed
	// even though a review Job ran on it. A pre-existing row is
	// left intact (same contract as the BOOP-31 on-demand
	// fill-in in prs.go); the state maps from the fetch, not the
	// hardcoded open (2026-09-17 review).
	if tenantID != "" && h.store != nil {
		if _, gerr := h.store.GetPR(ctx, tenantID, ic.Owner, ic.Repo, pr.Number); gerr != nil {
			if !errors.Is(gerr, store.ErrUnknownPR) {
				h.logger.Warn("issue_comment pr lookup", "delivery", delivery, "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", ic.Owner, ic.Repo, pr.Number), "err", gerr)
			}
			if _, uerr := h.store.UpsertPR(ctx, store.PR{
				TenantID: tenantID,
				Owner:    ic.Owner,
				Repo:     ic.Repo,
				PRNumber: pr.Number,
				HeadSHA:  pr.HeadSHA,
				Title:    pr.Title,
				State:    prStateFromFetched(pr.State, pr.Merged),
			}); uerr != nil {
				h.logger.Warn("issue_comment track pr", "delivery", delivery, "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", ic.Owner, ic.Repo, pr.Number), "err", uerr)
			}
		}
	}

	// Check for duplicate (active or succeeded) before submitting
	// the Job — otherwise a same-SHA `@BoopPr review` schedules a
	// second K8s Job that races with the first.
	claimed, dupeStatus := h.claimJobSlot(ctx, delivery, tenantID, ic.Owner, ic.Repo, pr.Number, pr.HeadSHA, w)
	if !claimed {
		if dupeStatus == "active" || dupeStatus == "succeeded" {
			h.replyDuplicateReview(ctx, client, delivery, ic.Owner, ic.Repo, pr.Number, pr.HeadSHA, dupeStatus)
		}
		return
	}

	reviewNumber, previousHeadSHA, err := h.computeReviewNumber(ctx, client, ic.Owner, ic.Repo, pr.Number)
	if err != nil {
		h.logger.Warn("count prior reviews", "delivery", delivery, "err", err)
		reviewNumber = 1
		previousHeadSHA = ""
	}

	// QUB-99: createJob first (the durable side effect). The
	// 👀 reaction happens AFTER createJob returns successfully —
	// otherwise a process death between AddCommentReaction and
	// createJob would leave an orphan reaction with no runner
	// to follow up. The initial status comment is not posted
	// here; the runner creates it on its first postStatus call
	// (it receives an empty BOOP_STATUS_COMMENT_ID). The sender
	// login is forwarded via BOOP_SENDER_LOGIN so the runner can
	// render the "Triggered by @user" line.
	// tenantID doubles as verifiedTenantID — same contract as
	// the pull_request branch above (2026-09-17 review F2: the
	// comment branch previously dropped it, so comment-triggered
	// reviews on a foreign/legacy installation left the PR
	// untracked for the slug tenant).
	jobCreated, submitErr := h.submitJob(ctx, w, submitJobArgs{
		delivery:          delivery,
		owner:             ic.Owner,
		repo:              ic.Repo,
		number:            pr.Number,
		headSHA:           pr.HeadSHA,
		baseRef:           pr.BaseRef,
		previousHeadSHA:   previousHeadSHA,
		reason:            fmt.Sprintf("issue_comment.by=%s", ic.SenderLogin),
		reactionCommentID: ic.CommentID,
		triggeredBy:       ic.SenderLogin,
		triggeredByUserID: ic.SenderID,
		installationID:    installationID,
		reviewNumber:      reviewNumber,
		// BOOP-510: a human asked for this review on an
		// already-reviewed SHA; it is a deliberate re-review.
		explicitRerun:    true,
		verifiedTenantID: tenantID,
	})
	if submitErr != nil || !jobCreated {
		return
	}
	// Best-effort. GitHub's reaction API rejects a duplicate add
	// on the same (user, comment, content) triple with a 422, but
	// the ID-error on the 422 (already reacted) is the same surface
	// we already get on a redelivery — so the orderly path doesn't
	// need extra handling. A failure here doesn't block the run
	// (the runner is already in flight).
	if err := client.AddCommentReaction(ctx, ic.Owner, ic.Repo, ic.CommentID, "eyes"); err != nil {
		h.logger.Warn("add reaction", "delivery", delivery, "err", err)
	}
}

// computeReviewNumber returns the 1-based index of the review this
// run will produce, plus the head SHA of the most recent prior Boop
// summary (empty if no marker was found). The next run labels
// itself #N and — when previousHeadSHA is set — diffs only the delta
// from that commit instead of the full main..head range. Falls
// back to (1, "", nil) on error so a transient GitHub hiccup never
// blocks a review.
func (h *Handler) computeReviewNumber(ctx context.Context, client ghIssueClientAPI, owner, repo string, number int) (int, string, error) {
	n, lastSHA, err := client.CountPriorReviews(ctx, owner, repo, number)
	if err != nil {
		return 0, "", err
	}
	return n + 1, lastSHA, nil
}

// jobSlotStatus is the result of checkJobSlot — a
// non-writing job-existence probe. The webhook path
// and the on-demand POST both call it; only the
// webhook path then writes a duplicate ack on top.
type jobSlotStatus int

const (
	jobSlotClaimable jobSlotStatus = iota
	jobSlotActive                  // a Job exists and is still running
	jobSlotSucceeded               // a Job exists and finished successfully
	jobSlotFailed                  // a Job exists in failed state (deletes + claims)
	jobSlotError                   // a kube read error — caller renders 500
)

// checkJobSlot probes the K8s namespace for an
// existing Job with this head SHA's name. It never
// writes to ResponseWriter; both the webhook path
// (which renders the `{"status":"duplicate",...}`
// ack) and the on-demand POST (which renders a JSON
// 409) call this first and decide their own
// response.
func (h *Handler) checkJobSlot(ctx context.Context, jobName string) jobSlotStatus {
	jobStatus, err := h.jobStatus(ctx, jobName)
	if err != nil {
		return jobSlotError
	}
	switch jobStatus {
	case "active":
		return jobSlotActive
	case "succeeded":
		return jobSlotSucceeded
	case "failed":
		// A failed Job is replaced by a fresh one;
		// delete the dead row so the new Job can
		// claim the name. Best-effort; if the delete
		// fails the createJob call below will surface
		// an AlreadyExists duplicate which the
		// caller maps to its own wire shape.
		_ = h.deleteJob(ctx, jobName)
		return jobSlotClaimable
	}
	return jobSlotClaimable
}

// claimJobSlot checks whether a Job already exists
// for this head SHA. Returns (true, "") when the
// caller may create a job; (false, status) when the
// caller must skip. Status is "active", "succeeded",
// or "error". On "active"/"succeeded" it writes a
// duplicate ack. On kube errors it writes a 500 and
// status "error". A failed job is deleted so a fresh
// one can be created.
//
// Used by issue_comment triggers (@BoopPr review), where a missing
// K8s Job (TTL-reaped) with a terminal runs row must still reach
// submitJobCore so BOOP-510 can assign the -r{N} rerun name.
//
// New callers (the BOOP-31 on-demand POST) prefer
// checkJobSlot + their own response shape.
func (h *Handler) claimJobSlot(ctx context.Context, delivery, tenantID, owner, repo string, number int, headSHA string, w http.ResponseWriter) (bool, string) {
	return h.claimJobSlotMode(ctx, delivery, tenantID, owner, repo, number, headSHA, false, w)
}

// claimWebhookJobSlot is the pull_request webhook sibling of
// claimJobSlot (BOOP-511). When the K8s Job is missing (or failed),
// it also consults the durable runs table under the canonical name:
// a terminal canonical run row acks duplicate without creating a
// Job, while a running or pending row keeps the crash-resume path
// and a store error fails closed with 500.
func (h *Handler) claimWebhookJobSlot(ctx context.Context, delivery, tenantID, owner, repo string, number int, headSHA string, w http.ResponseWriter) bool {
	claimed, _ := h.claimJobSlotMode(ctx, delivery, tenantID, owner, repo, number, headSHA, true, w)
	return claimed
}

func (h *Handler) claimJobSlotMode(ctx context.Context, delivery, tenantID, owner, repo string, number int, headSHA string, checkRunRow bool, w http.ResponseWriter) (bool, string) {
	// BOOP-522: the canonical name of the run. Attempt 0: this is
	// the first run of this head SHA, and the canonical name has to
	// stay computable, because it is how a redelivery finds the run
	// it would otherwise duplicate.
	jobName := store.BuildJobName(reviewIdentity(tenantID, owner, repo, number, headSHA, 0))
	jobStatus, err := h.jobStatus(ctx, jobName)
	if err != nil {
		h.logger.Error("check job", "delivery", delivery, "job", jobName, "err", err)
		http.Error(w, "kube error", http.StatusInternalServerError)
		return false, "error"
	}
	switch jobStatus {
	case "active":
		h.logger.Info("duplicate delivery, job still active", "delivery", delivery, "job", jobName)
		writeAck(w, "duplicate", jobName, delivery)
		return false, "active"
	case "succeeded":
		h.logger.Info("duplicate delivery, job already succeeded", "delivery", delivery, "job", jobName)
		writeAck(w, "duplicate", jobName, delivery)
		return false, "succeeded"
	}
	// The durable row check runs before the failed-Job delete on
	// purpose: a terminal canonical row means the delivery is a
	// duplicate, and deleting the failed Job would discard the only
	// pod-side evidence for a run whose row is already finished.
	if checkRunRow && h.store != nil {
		read, _ := h.runRead()
		prior, err := read.GetRun(ctx, jobName)
		if err != nil && !errors.Is(err, store.ErrUnknownRun) {
			// Fail closed: a store hiccup must not read as "no
			// prior run" and let a late redelivery submit over
			// a terminal canonical run.
			h.logger.Error("check prior run", "delivery", delivery, "job", jobName, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return false, "error"
		}
		if err == nil && runAllowsRerun(prior.Status) {
			h.logger.Info("duplicate delivery, canonical run already terminal",
				"delivery", delivery, "job", jobName, "status", prior.Status)
			writeAck(w, "duplicate", jobName, delivery)
			return false, string(prior.Status)
		}
	}
	if jobStatus == "failed" {
		// A failed Job is replaced by a fresh one;
		// delete the dead row so the new Job can
		// claim the name. Best-effort (the pre-existing
		// contract): a delete failure surfaces as the
		// createJob AlreadyExists race below, which the
		// caller maps to its own wire shape. Logged so a
		// sustained RBAC or API failure is visible
		// instead of only inferable from that race line.
		if err := h.deleteJob(ctx, jobName); err != nil {
			h.logger.Warn("delete failed job before replacement",
				"delivery", delivery, "job", jobName, "err", err)
		}
	}
	// BOOP-522: the pre-upgrade id. A delivery that arrives after
	// the upgrade has to find the Job and the run row a pre-upgrade
	// receiver created, or the same pull request is reviewed twice.
	// The legacy id is only ever looked up: it never names a new
	// run.
	if legacy := store.LegacyJobName(owner, repo, number, headSHA); legacy != jobName {
		claimed, status := h.claimLegacySlot(ctx, delivery, legacy, checkRunRow, w)
		if !claimed {
			return false, status
		}
	}
	return true, ""
}

// claimLegacySlot applies the duplicate rules to the pre-upgrade id.
//
// The rules are the canonical ones and the answer is the same: a
// delivery that finds a run of this head SHA under the old id is a
// duplicate. The difference is in the running case. A running
// canonical row is resumed by a Job under the same id, so the
// delivery is allowed to submit; a running legacy row is a different
// id, so a new Job under the canonical id would be a second review
// of the same pull request. It is refused.
func (h *Handler) claimLegacySlot(ctx context.Context, delivery, legacyName string, checkRunRow bool, w http.ResponseWriter) (bool, string) {
	jobStatus, err := h.jobStatus(ctx, legacyName)
	if err != nil {
		h.logger.Error("check legacy job", "delivery", delivery, "job", legacyName, "err", err)
		http.Error(w, "kube error", http.StatusInternalServerError)
		return false, "error"
	}
	switch jobStatus {
	case "active":
		h.logger.Info("duplicate delivery, the pre-upgrade job is still active",
			"delivery", delivery, "job", legacyName)
		writeAck(w, "duplicate", legacyName, delivery)
		return false, "active"
	case "succeeded":
		h.logger.Info("duplicate delivery, the pre-upgrade job already succeeded",
			"delivery", delivery, "job", legacyName)
		writeAck(w, "duplicate", legacyName, delivery)
		return false, "succeeded"
	}
	if !checkRunRow || h.store == nil {
		return true, ""
	}
	read, _ := h.runRead()
	prior, err := read.GetRun(ctx, legacyName)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			return true, ""
		}
		// Fail closed: a store hiccup must not read as "no prior
		// run" and let a late redelivery submit over a run the
		// pre-upgrade receiver already recorded.
		h.logger.Error("check prior legacy run", "delivery", delivery, "job", legacyName, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return false, "error"
	}
	h.logger.Info("duplicate delivery, the pre-upgrade run already exists",
		"delivery", delivery, "job", legacyName, "status", prior.Status)
	writeAck(w, "duplicate", legacyName, delivery)
	return false, string(prior.Status)
}

// runRead resolves the same-SHA dedupe's run read: the injected reader
// when one is wired, otherwise the concrete store. The bool reports
// whether a reader is WIRED, not whether a read succeeded.
func (h *Handler) runRead() (runReader, bool) {
	if h.runReads != nil {
		return h.runReads, true
	}
	if h.store == nil {
		return nil, false
	}
	return h.store, true
}

// replyDuplicateReview posts a short PR comment explaining why a same-SHA
// `@BoopPr review` request was a no-op. Non-fatal on API errors.
func (h *Handler) replyDuplicateReview(ctx context.Context, client ghIssueClientAPI, delivery, owner, repo string, number int, headSHA, status string) {
	body := duplicateReviewReply(status, headSHA)
	if body == "" {
		return
	}
	if _, err := client.PostIssueComment(ctx, owner, repo, number, body); err != nil {
		h.logger.Warn("post duplicate-review reply", "delivery", delivery, "err", err)
	}
}

// duplicateReviewReply explains a same-SHA no-op in Boop's chrome
// voice (friendly pug, mascot OK). Findings stay plain; this is status.
func duplicateReviewReply(status, headSHA string) string {
	short := store.ShortSHA(headSHA)
	switch status {
	case "active":
		return fmt.Sprintf(
			"🐾 **Already on it.** I'm still sniffing through `%s`. Hang tight — I'll post when that run finishes.",
			short,
		)
	case "succeeded":
		return fmt.Sprintf(
			"🐾 **Already sniffed `%s`.** Push a new commit and I'll take another pass. Want the same SHA again? Delete the Job for this head and ask me to review.",
			short,
		)
	default:
		return ""
	}
}

// submitJob renders and creates the K8s review Job, persists the
// dashboard row, and writes the webhook ack. The return value tells
// the caller whether the Job is durable:
//
//   - (true, nil) — Job created. The caller may now run user-visible
//     side effects (the 👀 reaction on issue_comment triggers). A
//     pod kill between this return and the caller-side side effect
//     leaves a partial surface (no Job created, so GitHub's
//     5xx-driven redelivery starts fresh on a new pod; the reaction
//     would be the only orphan). GitHub's reaction API is idempotent
//     on the same content, so a redelivery would just no-op.
//   - (false, nil) — duplicate Job (race with another delivery) or
//     upstream validation failure. The HTTP response is already
//     written. The caller must NOT post additional side effects.
//   - (false, err) — recover-from-Here server error. The HTTP
//     response is already written (500). The caller must NOT post
//     additional side effects.
//
// triggeredBy is the issue_comment sender login (forwarded via
// BOOP_SENDER_LOGIN so the runner can render its "Triggered by @user"
// attribution on the initial status comment). Empty for
// pull_request triggers.
// submitJobOutcome is the structured outcome of one
// submitJobCore call. The webhook path and the
// BOOP-31 on-demand POST each render their own HTTP
// response from the same payload; the core never
// writes to ResponseWriter so two callers cannot
// double-respond.
type submitJobOutcome int

// errBuildJobSpec is the sentinel submitJobCore
// returns when buildJob rejects the inputs (bad
// base ref, malformed installation id). The webhook
// wrapper maps this to 411; everything else maps to
// 500. The two cases are different surfaces:
// validation errors are caller-fault (the GitHub
// webhook is malformed in some weird way), while
// server errors are operator-fault (the K8s API is
// down, etc.).
var errBuildJobSpec = errors.New("submitJobCore: build job spec")

// errEmptySkillSet is the BOOP-49 D7 sentinel: the resolved
// dispatch menu is empty (every eligible skill disabled or
// excluded). The wrappers map it to 422 with the reason —
// caller-fault shaped (the tenant/admin configuration makes
// the review unrunnable), not a server fault.
var errEmptySkillSet = errors.New("submitJobCore: empty skill set")

const (
	outcomeAccepted    submitJobOutcome = iota
	outcomeDuplicate                    // a Job already exists for this head SHA, or a terminal canonical run row does (BOOP-511)
	outcomeRateLimited                  // tenant_paused, pause_unverified, or monthly_budget
	outcomeRefused                      // repo_not_allowed / tenant_mismatch / no_tenant — policy refusals, never a retry
	// BOOP-QUEUE: the per-repo Lease is held by another review. The
	// submission is persisted in pr_pending_reviews and dispatched on
	// release instead of returning 500 and relying on GitHub's retry.
	outcomeQueued
)

// submitJobResult is the structured result of
// submitJobCore. Webhook callers map it onto
// writeAck; the on-demand POST maps it onto a
// JSON 202 (or 429/409 depending on outcome).
type submitJobResult struct {
	Outcome submitJobOutcome
	JobName string
	// ParentRunID is the prior run this submit chains from: the
	// -r{N} re-review's parent (BOOP-126, BOOP-510). Empty for a
	// first review. Echoed here so the on-demand audit row and
	// response read the name submitJobCore settled on, not the
	// caller's guess at it.
	ParentRunID string
	ResetAt     time.Time // populated for outcome == outcomeRateLimited; zero for tenant_paused (an operator resumes the tenant, so no reset is promised)
	ResetReason string    // populated for outcome == outcomeRateLimited
	Detail      string    // populated for outcome == outcomeDuplicate
}

// submitJob is the webhook path's wrapper around
// submitJobCore. It renders the BOOP-29 webhook
// ack (`{"status":"accepted",...}` etc.) so
// GitHub's delivery pipeline gets the answer it
// expects. The on-demand POST (BOOP-31) calls
// submitJobCore directly so it can render a
// different wire shape.
func (h *Handler) submitJob(ctx context.Context, w http.ResponseWriter, args submitJobArgs) (bool, error) {
	res, err := h.submitJobCore(ctx, args)
	if err != nil {
		// buildJob validation failure is a 411
		// (caller-fault — GitHub sent us something
		// weird). Any other error is a 500
		// (operator-fault — K8s / store / etc.).
		if errors.Is(err, errBuildJobSpec) {
			h.logger.Warn("submit job build failed", "delivery", args.delivery, "err", err)
			http.Error(w, "invalid job spec", http.StatusBadRequest)
			return false, nil
		}
		if errors.Is(err, errEmptySkillSet) {
			// BOOP-49 D7: caller-fault (tenant/admin config
			// makes the review unrunnable) → 422 with the
			// reason.
			h.logger.Warn("submit job empty skill set", "delivery", args.delivery, "err", err)
			http.Error(w, err.Error(), http.StatusUnprocessableEntity)
			return false, nil
		}
		h.logger.Error("submit job server error", "delivery", args.delivery, "err", err)
		http.Error(w, "submit job failed", http.StatusInternalServerError)
		return false, err
	}
	switch res.Outcome {
	case outcomeAccepted:
		writeAck(w, "accepted", res.JobName, args.delivery)
		return true, nil
	case outcomeDuplicate:
		writeAck(w, "duplicate", res.JobName, args.delivery)
		return false, nil
	case outcomeRateLimited:
		// A zero ResetAt promises no reset time: time does not
		// fix the cause. The detail is keyed on the reason, not
		// on the reset time (re-review #8, F2) — a zero-reset
		// reason must name itself, never inherit another gate's
		// wording.
		detail := rateLimitedDetail(res.ResetReason, res.ResetAt)
		if res.ResetAt.IsZero() {
			h.logger.Info("submit rate limited", "delivery", args.delivery, "reason", res.ResetReason)
		} else {
			h.logger.Info("submit rate limited", "delivery", args.delivery, "reason", res.ResetReason, "reset_at", res.ResetAt.Format(time.RFC3339))
		}
		writeAck(w, res.ResetReason, detail, args.delivery)
		return false, nil
	case outcomeRefused:
		h.logger.Info("submit refused", "delivery", args.delivery, "reason", res.ResetReason)
		writeAck(w, res.ResetReason, "refused: "+res.Detail, args.delivery)
		return false, nil
	case outcomeQueued:
		// 202 with an explicit status: GitHub stops redelivering and
		// the reconciler owns the next attempt. The review has not
		// started, so no user-visible side effects run yet.
		h.logger.Info("submit queued", "delivery", args.delivery, "detail", res.Detail)
		writeAck(w, "queued", res.Detail, args.delivery)
		return false, nil
	}
	http.Error(w, "unknown submit outcome", http.StatusInternalServerError)
	return false, fmt.Errorf("submitJobCore returned unknown outcome %d", res.Outcome)
}

// submitJobArgs is the parameter bag for
// submitJobCore. The struct lets the webhook path
// and the on-demand POST pass the same arguments
// without a 17-line signature at every call site.
type submitJobArgs struct {
	delivery          string
	owner             string
	repo              string
	number            int
	headSHA           string
	baseRef           string
	previousHeadSHA   string
	reason            string
	reactionCommentID int64
	statusCommentID   int64
	triggeredBy       string
	triggeredByUserID int64
	installationID    int64
	reviewNumber      int
	labels            []string
	// BOOP-126: the Job name to submit. Empty builds the
	// canonical name from (owner, repo, number, headSHA); set,
	// it is the re-review's -r{N} name so a completed SHA can be
	// deliberately re-reviewed without colliding with the
	// original Job.
	jobName string
	// BOOP-126: the prior run's id when this submit is a
	// re-review, stamped onto the run row's parent_run_id so the
	// lineage chain stays readable. Empty on a first review.
	parentRunID string
	// BOOP-510: whether this submit is a deliberate same-SHA
	// re-review — the on-demand POST and the @BoopPr review
	// comment. Only a deliberate re-review takes the -r{N} name
	// when the prior Job TTL-reaped and the prior run is terminal.
	// An event-driven pull-request delivery is not a re-review
	// request, and renaming it would turn a redelivery into a paid
	// second review (PR #979 B1). The webhook and coalesce callers
	// leave this false.
	explicitRerun bool
	// verifiedTenantID is the tenant whose webhook secret
	// HMAC-verified this delivery: the slug-resolved tenant on
	// the per-tenant /webhook/<slug> path, the
	// installation-resolved tenant on the legacy path, and ""
	// on the legacy-fallback path (cfg.WebhookSecret). It is
	// the authoritative attribution identity — the installation
	// id parsed from the body/header is attacker-influenced
	// input and must never override it (2026-09-17 review F1/F2).
	verifiedTenantID string
}

// runAllowsRerun reports whether a prior run row is terminal
// (succeeded, failed, or canceled). Explicit re-review triggers rename
// a terminal canonical run to -r{N} (BOOP-510); non-explicit webhook
// submits ack duplicate against it (BOOP-511). A running or pending
// row is the crash-recovery path (BOOP-370 resumes the same run id by
// design): neither path renames it nor acks it as a duplicate.
func runAllowsRerun(status store.RunStatus) bool {
	return status == store.StatusSucceeded || status == store.StatusFailed || status == store.StatusCanceled
}

// submitJobCore does the work both the webhook path
// and the on-demand POST need: tenant resolution,
// pause gate, run-row upsert, lease acquire,
// K8s Job create, MarkPRReviewStatus, MarkPRTriggeredBy,
// audit. It NEVER writes to ResponseWriter so two
// callers cannot double-respond.
func (h *Handler) submitJobCore(ctx context.Context, args submitJobArgs) (submitJobResult, error) {
	res := submitJobResult{}

	// Resolve JOB_IMAGE fresh from the boop-config ConfigMap instead
	// of using the env-var snapshot captured at startup. ArgoCD
	// updates the ConfigMap digest without redeploying the receiver
	// Deployment, so the env-var value goes stale until the next
	// receiver restart. Reading on each submit (one extra K8s API
	// call per webhook, webhook rate is bounded) keeps the Job in
	// sync with whatever digest sync-image-digests just landed.
	// Falls back to the env-var snapshot if the API read fails so
	// a transient API hiccup doesn't block a review; the fallback
	// counter escalates to Error-level logging after
	// consecutiveFallbackAlertAt uses in a row.
	image, _ := h.resolveJobImageForSubmit(ctx)

	// BOOP-20 + BOOP-21: tenant resolution happens once
	// at the top of submitJob so the priority class,
	// the run row's tenant_id, and the pause gate see
	// the same data. Empty (legacy single-tenant path)
	// keeps the pre-tenant behaviour intact: no per-tenant
	// PriorityClass, no tenant_id on the run row, and no
	// tenant gate to enforce.
	tenantID, priorityClass, reviewMaxDepth, resolveErr := h.resolveTenantForJob(ctx, args.installationID)

	// BOOP-112: a delivery whose installation.id resolves to no
	// tenant row is refused, not run unattributed. The old ("",
	// "") fall-through compounded three problems — tenant policy
	// never engaged, the Job ran on the platform OpenRouter key,
	// and UpsertRun wrote tenant_id = "" — all
	// one root cause: the receiver cannot attribute the work,
	// so it must not do the work. Same class as the
	// tenant_mismatch refusal below.
	//
	// The refusal only fires when the delivery itself carries
	// no verified tenant (the legacy path). On the per-tenant
	// slug path the delivery verified for a real tenant and the
	// reconciliation below attributes it there — a verified
	// delivery is never dropped.
	if errors.Is(resolveErr, store.ErrUnknownTenant) && args.verifiedTenantID == "" {
		res.Outcome = outcomeRefused
		res.ResetReason = "no_tenant"
		res.Detail = fmt.Sprintf("installation %d resolves to no tenant row; refusing unattributed review", args.installationID)
		h.logger.Warn("no tenant for installation",
			"delivery", args.delivery,
			"installation", args.installationID)
		return res, nil
	}

	// 2026-09-17 review F1/F2: the HMAC-verified tenant is the
	// authoritative attribution identity. The installation id
	// was parsed from the body (or the proxy-injectable
	// X-GitHub-Installation-ID header) before any crypto, so
	// the per-tenant path must never let it override the slug
	// tenant the signature actually bound to. Two reconciliations:
	//
	//   - mismatch: the installation resolves to a DIFFERENT
	//     tenant row. A delivery signed with tenant A's secret
	//     but carrying tenant B's installation.id would
	//     otherwise land the run row, PriorityClass, and
	//     usage counters on B. Refuse (outcomeRefused →
	//     acked / 414) and attribute nothing.
	//   - unresolved: the installation resolves to no tenant
	//     row (legacy install, or a transient store error
	//     logged inside resolveTenantForJob) while the HMAC
	//     verified against a real tenant. Attribute to the
	//     verified tenant so the run row, the prs
	//     stamps, and the usage counters all follow the
	//     slug the delivery arrived on.
	//
	// The legacy path passes verifiedTenantID="" (or the
	// installation-resolved tenant itself), so both branches
	// are no-ops there and the pre-tenant behaviour holds.
	if args.verifiedTenantID != "" && tenantID != args.verifiedTenantID {
		if tenantID != "" {
			res.Outcome = outcomeRefused
			res.ResetReason = "tenant_mismatch"
			res.Detail = fmt.Sprintf("installation %d resolves to tenant %q but the delivery verified for tenant %q", args.installationID, tenantID, args.verifiedTenantID)
			h.logger.Warn("tenant mismatch",
				"delivery", args.delivery,
				"installation", args.installationID,
				"verified_tenant", args.verifiedTenantID,
				"resolved_tenant", tenantID)
			return res, nil
		}
		if t, err := h.store.GetTenant(ctx, args.verifiedTenantID); err != nil {
			// Best-effort, matching resolveTenantForJob's
			// contract: log and proceed unattributed rather
			// than drop a verified delivery.
			h.logger.Warn("verified tenant lookup", "delivery", args.delivery, "tenant", args.verifiedTenantID, "err", err)
		} else {
			tenantID, priorityClass = t.ID, t.PriorityClass
			reviewMaxDepth = reviewMaxDepthForPlan(t.Plan)
		}
	}

	// BOOP-522: the canonical name of the run.
	//
	// It is built here, after the tenant is settled, because the
	// run identity hashes the tenant: two tenants on one GitHub org
	// reviewing the same pull request are two runs, and the tenant
	// is what tells them apart.
	//
	// Attempt 0 is the canonical attempt: this is the first run of
	// this head SHA. The canonical name has to stay computable
	// without asking the store anything, because it is how a
	// redelivery finds the run it would otherwise duplicate.
	//
	// A re-run supplies its own name (the attempt it takes), so
	// everything else builds the canonical one.
	canonicalName := store.BuildJobName(reviewIdentity(tenantID, args.owner, args.repo, args.number, args.headSHA, 0))
	jobName := args.jobName
	if jobName == "" {
		jobName = canonicalName
	}
	res.JobName = jobName

	// BOOP-21: the operator pause gate runs after tenant
	// resolution and before any Job work. Pausing is an
	// independent operator control. No ResetAt: time does not
	// fix a paused tenant — an operator resumes it — so the ack
	// promises no reset (2026-10-23 review, O2).
	//
	// Re-review #3 (B1, F1): the gate also refuses when it
	// cannot verify the state (a store outage, or the empty
	// tenant id that outage leaves after resolution and the
	// reconciliation lookup both fail) — but it does not call
	// that a pause. pauseUnknown carries its own reset reason
	// and the ack detail names the outage, so an operator
	// reading the ack is never told a pause nobody set.
	pause := h.tenantPauseState(ctx, tenantID)
	if pause != pauseClear {
		res.Outcome = outcomeRateLimited
		if pause == pauseSet {
			res.ResetReason = "tenant_paused"
			h.logger.Info("tenant paused", "delivery", args.delivery, "installation", args.installationID, "tenant", tenantID)
		} else {
			res.ResetReason = "pause_unverified"
			h.logger.Warn("tenant pause unverified; failing closed",
				"delivery", args.delivery, "installation", args.installationID, "tenant", tenantID)
		}
		return res, nil
	}

	// BOOP-30: the tenant_config policy gates. Both read the
	// same row the settings UI PATCHes, so a config change takes
	// effect on the next webhook delivery — this is what makes
	// the allowed_repos and budget fields real instead of
	// stored-only (2026-09-16 review, B1).
	//
	//   - allowed_repos: a policy refusal (outcomeRefused) — the
	//     delivery is acked, the review is not scheduled, and no
	//     Retry-After is offered because time does not fix an
	//     out-of-allowlist repo.
	//   - budget: a monthly spend cap. pause → the review is
	//     rate-limited until the period rolls over;
	//     continue / continue_bill_overage → a warning log and
	//     the review proceeds (the spend is the tenant's choice
	//     to make).
	// Legacy path (tenantID == "") keeps the pre-tenant
	// behaviour: no gates.
	if tenantID != "" {
		if reason, detail := h.checkAllowedRepos(ctx, tenantID, args.owner, args.repo); reason != "" {
			res.Outcome = outcomeRefused
			res.ResetReason = reason
			res.Detail = detail
			h.logger.Info("repo not in tenant allowlist", "delivery", args.delivery, "tenant", tenantID, "repo", fmt.Sprintf("%s/%s", args.owner, args.repo))
			return res, nil
		}
		if reason, resetAt := h.checkMonthlyBudget(ctx, tenantID); reason != "" {
			res.Outcome = outcomeRateLimited
			res.ResetReason = reason
			res.ResetAt = resetAt
			h.logger.Info("monthly budget cap hit", "delivery", args.delivery, "tenant", tenantID, "reason", reason, "reset_at", resetAt.Format(time.RFC3339))
			return res, nil
		}
	}
	// BOOP-30: per-tenant config inline. The ticket's
	// "last thing the handler does before submitJob" —
	// after the policy gates so a refused review never
	// reads the row. Empty inline fields when
	// the row is missing or the column is the table
	// default; the Job builder omits the env var and
	// the runner uses its built-in defaults.
	inline := h.resolveTenantConfigInline(ctx, tenantID)

	// BOOP-49 D7: submit-time enforcement. A resolved set
	// that is empty (every eligible skill disabled, or the
	// allow-list excludes everything) is a 422 with the
	// reason — the review cannot run without a dispatch
	// menu, and the operator needs the reason surfaced, not
	// a runner-side mystery.
	if inline != nil && inline.SkillsJSON != "" {
		var resolved struct {
			Skills []json.RawMessage `json:"skills"`
			Quota  int               `json:"quota"`
		}
		if err := json.Unmarshal([]byte(inline.SkillsJSON), &resolved); err == nil && len(resolved.Skills) == 0 {
			return submitJobResult{}, errEmptySkillSet
		}
	}

	// BOOP-44 D1: feature-flag resolution. Ordered after
	// the policy gates and before the spec build (the plan's
	// contract: flags can influence the Job spec via the
	// runner's accessor, but never receiver routing). The
	// bucketed user hash is the trigger's GitHub user id
	// (0 when absent — a legacy-path run is bucket 0, so
	// rollout_pct=100 still reaches it).
	featureFlagsJSON := h.resolveFeatureFlagsForSubmit(ctx, tenantID, args.owner, args.repo, args.triggeredByUserID)

	// BOOP-49: the pr_type_experts default pools. Global (not
	// per-tenant); resolved at submit time so an admin edit takes
	// effect on the next Job. Empty when the store is disabled or
	// the table has no rows — the runner's static map applies.
	prTypeExpertsJSON := h.resolvePRTypeExpertsJSON(ctx)

	// BOOP-15: tenant PVC lookup. The receiver resolves
	// the per-tenant-repo PVC name from the tenant_repo
	// row at submit time. A missing or non-ready row
	// returns empty strings; the Job template then
	// keeps the legacy EmptyDir work volume and the
	// runner's cloneRepo falls through to the legacy
	// clone path.
	//
	// BOOP-16: the same lookup also returns the Lease
	// name (boop-<tenant>-<owner>-<name>-lock) for the
	// per-repo serialisation guard. The helper returns
	// all three values; the PVC is consumed by buildJob
	// and the Lease name by the acquire call below.
	pvcName, pvcSubPath, leaseName := h.resolveTenantPVCLease(ctx, args.installationID, args.owner, args.repo)

	// BOOP-40 (review B1): the tenant's BYOK OpenRouter
	// key resolves BEFORE buildJob and the run-row write —
	// a stored key the KMS cannot decrypt fails the
	// submission (5xx; GitHub redelivers, the on-demand POST
	// surfaces the error) rather than silently downgrading
	// the Job to the platform key while the tenant believes
	// BYOK is active.
	// A saved review provider wins over the legacy platform/BYOK path.
	// Its key is decrypted here; a failure fails the submission, never
	// silently falling back.
	providerBundle, byokKey, providerErr := h.resolveReviewCredentials(ctx, tenantID)
	if providerErr != nil {
		h.logger.Error("tenant provider credentials failed; refusing submit", "tenant", tenantID, "delivery", args.delivery, "err", providerErr)
		// The run row is not yet written and no Job exists — the
		// vectors are clean. GitHub's 5xx retry policy replays the
		// delivery once the KMS issue clears; the on-demand POST
		// answers 500 the same way.
		return res, providerErr
	}

	// BOOP-510 + BOOP-511: a same-SHA submit whose prior Job TTL-reaped.
	// claimJobSlot and checkJobSlot probe the K8s namespace, where a
	// Job lives exactly TTLSecondsAfterFinished (1h); the runs table
	// does not. When a canonical run row already exists in a terminal
	// state:
	//   - explicit re-review triggers (the on-demand POST, the @BoopPr
	//     review comment) take the -r{N} name with parent_run_id
	//     anchored on the prior run (BOOP-510), so the runner's
	//     resume-on-start reads an empty stage state instead of the
	//     prior run's passed list (the 2026-11-12 PR #973 no-op).
	//   - non-explicit webhook submits (pull_request redeliveries,
	//     reopened PRs with an unchanged head, or coalesced dispatches)
	//     ack duplicate and create no Job (BOOP-511), instead of
	//     re-submitting under the prior run's id and overwriting it.
	// Only a terminal prior row qualifies: a running or pending row is
	// the crash-recovery path (BOOP-370 resumes the same run id by
	// design) and keeps the canonical name with no duplicate ack
	// (PR #979 F2).
	//
	// The placement is after the tenant, pause, and budget gates on
	// purpose: a store outage must keep the gate's pause_unverified
	// classification instead of surfacing first as a naming lookup
	// failure (TestSubmitJobCore_StoreOutageFailsClosedAtPauseGate
	// pins that). A first review (no row), a caller that already
	// named and parented the run (the dashboard re-run, a retrigger),
	// and a data-layer-disabled submit are untouched.
	if h.store != nil && args.parentRunID == "" && jobName == canonicalName {
		read, _ := h.runRead()
		prior, err := read.GetRun(ctx, canonicalName)
		if err != nil && !errors.Is(err, store.ErrUnknownRun) {
			// Fail closed: a store hiccup must not read as "no
			// prior run" and hand the colliding canonical name
			// to a submit that would then inherit the prior
			// run's state.
			return res, fmt.Errorf("prior run lookup: %w", err)
		}
		if err == nil && runAllowsRerun(prior.Status) {
			if !args.explicitRerun {
				h.logger.Info("duplicate submit, canonical run already terminal",
					"delivery", args.delivery, "prior", prior.ID, "status", prior.Status)
				res.Outcome = outcomeDuplicate
				// Name the run explicitly: submitJob renders the
				// duplicate ack from JobName, not Detail, and this
				// branch must not depend on the constructor line
				// above staying put.
				res.JobName = canonicalName
				res.Detail = canonicalName
				return res, nil
			}
			// BOOP-522: the attempt number is the count of the runs
			// already recorded for this coordinate, so the re-run's
			// identity differs from the canonical one and its Job
			// name does too.
			count, cerr := h.store.CountRunsForCoordinate(ctx, tenantID, args.owner, args.repo, args.number, reviewFacet)
			if cerr != nil {
				return res, fmt.Errorf("count reruns: %w", cerr)
			}
			args.parentRunID = canonicalName
			jobName = store.BuildJobName(reviewIdentity(tenantID, args.owner, args.repo, args.number, args.headSHA, count))
			h.logger.Info("same-SHA submit takes the rerun name",
				"delivery", args.delivery, "prior", prior.ID, "job", jobName)
		}
	}
	res.JobName = jobName
	res.ParentRunID = args.parentRunID

	// BOOP-538: the runner profile. An unknown profile is refused
	// here, before a Job is built: the receiver does not build a Job
	// it cannot describe.
	profile, perr := h.resolveProfile(ctx, store.ProfileReview)
	if perr != nil {
		return res, perr
	}

	job, err := buildJob(templateVars{
		Owner:             args.owner,
		Repo:              args.repo,
		Number:            fmt.Sprintf("%d", args.number),
		SHA:               args.headSHA,
		SHA7:              store.ShortSHA(args.headSHA),
		BaseRef:           args.baseRef,
		PreviousHeadSHA:   args.previousHeadSHA,
		Image:             image,
		StatusCommentID:   fmt.Sprintf("%d", args.statusCommentID),
		ReactionCommentID: fmt.Sprintf("%d", args.reactionCommentID),
		ReviewNumber:      fmt.Sprintf("%d", args.reviewNumber),
		InstallationID:    fmt.Sprintf("%d", args.installationID),
		// QUB-99: BOOP_SENDER_LOGIN so the runner can render
		// the "Triggered by @user" attribution on its
		// runner-created initial status comment. Empty for the
		// pull_request path.
		TriggeredBy: args.triggeredBy,
		BotLogin:    h.cfg.BotLogin,
		JobName:     jobName,
		// BOOP-522: the identity's tenant and facet ride the Job.
		TenantID: tenantID,
		Facet:    profile.Name,
		// Public tenant run-view link (BOOP_RUN_URL) the runner
		// renders in the summary footer. Empty when PUBLIC_API_URL
		// is unset — the runner then renders the label unlinked;
		// it never prints the in-cluster DashboardURL.
		RunURL: h.publicRunURL(tenantID, jobName),
		// Public tenant PR-view link (BOOP_PR_URL) the runner
		// renders as the summary footer's PR link. Same empty
		// semantics as RunURL.
		PRURL:          h.publicPRURL(tenantID, args.owner, args.repo, args.number),
		DashboardURL:   h.receiverServiceURL(),
		JobTokenSecret: h.cfg.JobTokenSecret,
		// BOOP-307: forwarded into the Job env as
		// BOOP_CI_ARTIFACT_PATH. Empty = no CI artifact.
		CIArtifactPath: h.cfg.CIArtifactPath,
		// BOOP-309: the diff-size routing table. Without it on
		// the Job, turning the flag on would route nothing — the
		// runner has no table to match the diff against.
		ModelRoutingJSON: h.cfg.ModelRoutingJSON,
		// BOOP-538: the resolved profile.
		Profile: profile,
		// BOOP-566 / BOOP-567: the isolation. Both fields stay empty
		// unless the flag is on, so a default install keeps today's
		// behaviour: the pod runs under the cluster's default runtime,
		// on any node.
		RuntimeClass: h.cfg.Isolation.RuntimeClass,
		NodeSelector: h.cfg.Isolation.NodeSelector,
		// BOOP-15: tenant PVC. Empty when the
		// tenant_repo row is missing or not ready;
		// the buildJob helper swaps in the legacy
		// EmptyDir work volume automatically.
		PVCName:    pvcName,
		PVCSubPath: pvcSubPath,
		// BOOP-329: the plan's deepest review depth. Empty
		// when the tenant could not be resolved, and then the
		// runner applies the base tier — the tight end.
		ReviewMaxDepth: reviewMaxDepth,
		// BOOP-20: per-tenant PriorityClass. Empty
		// when the tenant lookup fails (legacy single-
		// tenant path) or the value is one we don't yet
		// recognise. buildJob treats an empty value as
		// "use the cluster default" — omitting the
		// `priorityClassName` field rather than
		// referencing one the API server may not
		// recognise at startup time.
		PriorityClass: priorityClass,
		// Forwarded into BOOP_LLM_PROVIDER. The runner selects its
		// provider from this value; empty means openrouter.
		LLMProvider: h.cfg.LLMProvider,
		// QUB-106: forwarded into OPENROUTER_MODEL. The
		// receiver's Config.OpenRouterModel is sourced from
		// the OPENROUTER_MODEL env var on the receiver
		// Deployment; the runner reads it as
		// ctx.openrouterModel and calls the OpenRouter SDK
		// with it; an empty value here is preserved so the
		// runner's existing "unset or empty" throw surfaces
		// the misconfiguration instead of silently
		// succeeding.
		OpenRouterModel: h.cfg.OpenRouterModel,
		// App identity forwarded verbatim. See Config for
		// the rationale; the runner's buildAppIdentity
		// drops empty values before constructing the SDK
		// client, so a missing config field is a no-op
		// (no blank HTTP-Referer header).
		OpenRouterHTTPReferer:   h.cfg.OpenRouterHTTPReferer,
		OpenRouterAppTitle:      h.cfg.OpenRouterAppTitle,
		OpenRouterAppCategories: h.cfg.OpenRouterAppCategories,
		// BOOP-30: per-tenant config inline. The
		// resolver returns nil for a missing row and
		// empty strings for table-default documents;
		// jobbuilder skips the env vars on empty so the
		// runner's built-in defaults apply when the
		// operator has not tuned anything.
		// resolver returns nil for a missing row and
		// empty strings for table-default documents;
		// jobbuilder skips the env vars on empty so the
		// runner's built-in defaults apply when the
		// operator has not tuned anything. Budget is
		// enforced by the BOOP-30 gate above; the
		// image + resources docs override the pod spec.
		PersonaConfig:   inlinePersona(inline),
		PersonaAddendum: inlinePersonaAddendum(inline),
		PersonaSlug:     inlinePersonaSlug(inline),
		SkillsJSON:      inlineSkillsJSON(inline),
		SkillQuota:      inlineSkillQuota(inline),
		SkillsTier:      inlineSkillsTier(inline),
		ModelsConfig:    inlineModels(inline),
		DefaultSkillSet: inlineDefaultSkillSet(inline),
		CustomSkills:    inlineCustomSkills(inline),
		FeatureFlags:    featureFlagsJSON,
		PRTypeExperts:   prTypeExpertsJSON,
		RunnerImage:     inlineRunnerImage(inline),
		RunnerResources: inlineRunnerResources(inline),
		// BOOP-40 (review B1): decrypted above, after the
		// gates. A decrypt failure already returned — the
		// value is either "" (no stored key; the platform
		// key applies) or the tenant's real key.
		TenantOpenRouterKey: byokKey,
		ProviderConfigJSON:  providerBundle.ConfigJSON,
		ProviderKey:         providerBundle.Key,
	}, h.cfg.TargetNamespace)
	if err != nil {
		// Base-ref or installation-id validation
		// failure: caller renders 411 (the sentinel
		// submitJobCore returns here so the webhook
		// wrapper can distinguish 411 from 500).
		return res, fmt.Errorf("%w: %v", errBuildJobSpec, err)
	}

	// QUB-101: persist the run row BEFORE creating the K8s Job.
	// The previous order (createJob then UpsertRun) was the
	// root cause of silently lost telemetry: the runner could
	// start, post its cost data, and exit before the
	// receiver's UpsertRun had landed. With the new order, by
	// the time the Job exists the parent run row is already
	// committed and the runner's first POST can find it.
	//
	// If UpsertRun fails, we abort (caller renders 500). The
	// reasoning is the same as for a failed createJob: the
	// durable side effect is broken, the caller should retry,
	// and creating a Job without a parent row would push the
	// race onto the runner's first telemetry POST. The old
	// "best-effort" path made sense when the runner could
	// itself create the row on its first status POST; with
	// that contract gone (UpdateRunStatus still uses
	// sql.ErrNoRows on a missing row), the receiver has to
	// be the one that ensures the row exists.
	//
	// BOOP-21: tenant_id on the run row. The same lookup
	// that drives the priority-class + pause checks feeds the
	// `tenant_id` column on UpsertRun; the usage counters
	// join on it (the v10 idx_runs_tenant_created index).
	// Empty when the tenant cannot be resolved (legacy single-
	// tenant installs), preserving the pre-BOOP-21 row shape.
	if h.store != nil {
		_, err := h.store.UpsertRun(ctx, store.Run{
			ID:             jobName,
			Owner:          args.owner,
			Repo:           args.repo,
			PRNumber:       args.number,
			CommitSHA:      args.headSHA,
			BaseRef:        args.baseRef,
			ReviewNumber:   args.reviewNumber,
			Reason:         args.reason,
			InstallationID: args.installationID,
			TenantID:       tenantID,
			// BOOP-QUEUE: the row exists before the Job so the
			// runner's first telemetry POST can find it. It stays
			// pending while the Lease is contended and flips to
			// running only after admission, so a blocked delivery
			// no longer leaves a phantom "running" row.
			Status:      store.StatusPending,
			StartedAt:   time.Now().UTC(),
			ParentRunID: args.parentRunID,
		})
		if err != nil {
			h.logger.Error("upsert run", "delivery", args.delivery, "job", jobName, "err", err)
			return res, fmt.Errorf("upsert run: %w", err)
		}
	}

	// BOOP-16: serialise per-repo reviews via the BOOP-14
	// Lease. Two concurrent reviews on the same tenant-repo
	// block here; the first one wins, the rest wait for the
	// holder to release. The Lease acquire is the receiver's
	// serialisation guard — it sits between UpsertRun (which
	// establishes the parent run row) and createJob (which
	// schedules the runner pod). The holder identity is
	// jobName so the reconciler's release can compare-and-set
	// on it.
	//
	// A missing Lease (errLeaseNotProvisioned) means the repo
	// was onboarded before BOOP-14 landed, or BOOP-14's
	// onboarding Job failed before creating the Lease. In
	// both cases the receiver falls through to createJob
	// with the legacy EmptyDir work volume — the Job runs
	// via the pre-BOOP-14 path until the operator
	// re-onboards. This is a deliberate graceful-degrade;
	// the failure surface (no serialisation) is the
	// pre-BOOP-16 behaviour, so a misconfiguration cannot
	// regress a tenant that was working yesterday.
	//
	// The acquire can block for up to the webhook context's
	// 8s budget (webhookTimeout, handler.go). A held Lease
	// causes a 500 + structured "waiting on lease" log line
	// so GitHub's retry cadence drives the next attempt.
	//
	// BOOP-16 B-1 fix: when the acquire succeeds but
	// createJob fails (or hits the AlreadyExists duplicate
	// race), release the Lease before returning. The
	// reconciler's release path only fires for Jobs that
	// landed in the namespace — a Job that never existed
	// has no terminal state to observe, so without the
	// explicit release the Lease stays held forever and
	// every subsequent review of the repo 500s until an
	// operator runs the manual `kubectl patch lease`
	// recovery from docs/operations.md.
	leaseAcquired := false
	if leaseName != "" {
		held, err := AcquireLease(ctx, h.kube, h.cfg.TargetNamespace, leaseName, jobName)
		if err != nil {
			if errors.Is(err, errLeaseNotProvisioned) {
				h.logger.Info("lease not provisioned; falling back to legacy work volume", "delivery", args.delivery, "lease", leaseName, "job", jobName)
			} else if errors.Is(err, errLeaseHeld) {
				// Real contention: another holder has the repo's
				// Lease. The delivery is durably parked in
				// pr_pending_reviews and acknowledged with 202 so
				// GitHub stops retrying; the reconciler dispatches
				// one queued PR when the Lease frees.
				//
				// Only a held Lease reaches this branch. A Lease
				// API failure is not contention: nothing holds the
				// Lease, so no terminal Job will ever release it
				// and the parked row would never drain. That
				// failure has to stay a 500 so GitHub retries.
				queued, qerr := h.queueContendedSubmission(ctx, args, tenantID, leaseName)
				if qerr == nil && queued {
					return submitJobResult{Outcome: outcomeQueued, JobName: jobName, Detail: leaseName}, nil
				}
				h.logger.Warn("waiting on lease failed", "delivery", args.delivery, "lease", leaseName, "job", jobName, "err", err)
				return res, fmt.Errorf("acquire lease: %w", err)
			} else {
				// The Lease API failed, not the Lease being busy.
				// Nothing is holding the repo, so the queue cannot
				// drain this delivery: the reconciler only starts a
				// queued PR after a terminal Job releases the
				// Lease, and no Job exists. Fail loudly and let
				// GitHub retry instead of losing the review.
				h.logger.Error("lease api error; not queueing", "delivery", args.delivery, "lease", leaseName, "job", jobName, "err", err)
				return res, fmt.Errorf("acquire lease: %w", err)
			}
		} else {
			leaseAcquired = true
			h.logger.Info("waiting on lease", "delivery", args.delivery, "lease", leaseName, "job", jobName, "holder", jobName, "acquired", held != nil && held.Spec.HolderIdentity != nil && *held.Spec.HolderIdentity == jobName)
		}
	}

	// B-1: deferred release runs on every return path from
	// here down, including the createJob error and the
	// duplicate-race return. The success path explicitly
	// clears leaseAcquired before its return so the defer
	// no-ops and the reconciler's terminal-Job pass owns
	// the release (the load-bearing contract: the holder
	// identity = jobName, and the Lease is released exactly
	// once when the Job lands in a terminal state).
	defer func() {
		if !leaseAcquired {
			return
		}
		// A new ctx is intentional: the webhook's 8s
		// budget has likely elapsed by the time we reach
		// the defer, and the release is best-effort.
		releaseCtx, releaseCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer releaseCancel()
		if _, err := ReleaseLease(releaseCtx, h.kube, h.cfg.TargetNamespace, leaseName, jobName); err != nil && !errors.Is(err, errLeaseNotProvisioned) {
			h.logger.Warn("submit-job lease release", "delivery", args.delivery, "lease", leaseName, "job", jobName, "err", err)
		}
	}()

	created, err := h.createJob(ctx, job)
	if err != nil {
		if isAlreadyExists(err) {
			// Lost a race with another delivery for the same
			// head SHA (between claimJobSlot and createJob).
			// The defer above releases the Lease so the
			// other delivery's runner pod is not held up.
			h.logger.Info("duplicate job race", "delivery", args.delivery, "job", jobName, "err", err)
			res.Outcome = outcomeDuplicate
			res.Detail = jobName
			return res, nil
		}
		h.logger.Error("create job", "delivery", args.delivery, "job", jobName, "err", err)
		return res, fmt.Errorf("create job: %w", err)
	}
	// BOOP-QUEUE: admission succeeded. The run was written as pending
	// before the Lease check; flip it to running now that the Job
	// exists. A failed flip is logged, not fatal: the K8s Job is the
	// durable side effect, and retrying the webhook would only hit
	// the duplicate guard.
	if h.store != nil {
		if _, err := h.store.UpdateRunStatus(ctx, jobName, store.StatusRunning, nil, nil, ""); err != nil {
			h.logger.Error("mark queued run running", "delivery", args.delivery, "job", jobName, "err", err)
		}
	}

	// BOOP-293: the tenant's BYOK key rides a per-Job Secret the Job
	// mounts, not a plaintext env Value in the spec. Only when the
	// tenant stored a key; the platform-key mount stays the fallback
	// otherwise, and BOOP_OPENROUTER_API_KEY_PATH in the spec already
	// points at whichever file applies. The write-and-rollback contract
	// is shared with the rerun path (BOOP-294) — writeTenantKeySecretOrRollback.
	if providerBundle.ConfigJSON != "" {
		if err := h.writeTenantProviderSecretOrRollback(ctx, created, providerBundle.ConfigJSON, providerBundle.Key); err != nil {
			h.logger.Error("create tenant provider secret", "delivery", args.delivery, "job", jobName, "err", err)
			return res, err
		}
	}
	if byokKey != "" {
		if err := h.writeTenantKeySecretOrRollback(ctx, created, byokKey); err != nil {
			h.logger.Error("create tenant key secret", "delivery", args.delivery, "job", jobName, "err", err)
			return res, err
		}
	}

	h.logger.Info("job created",
		"delivery", args.delivery,
		"job", jobName,
		"pr", fmt.Sprintf("%s/%s#%d", args.owner, args.repo, args.number),
		"sha", args.headSHA,
		"previous_head_sha", args.previousHeadSHA,
		"reason", args.reason,
		"installation_id", args.installationID,
		"status_comment_id", args.statusCommentID,
		"reaction_comment_id", args.reactionCommentID,
		"review_number", args.reviewNumber,
		"triggered_by", args.triggeredBy,
	)
	// BOOP-29: the review is now in flight on the tracked
	// PR. The row exists if the PR webhook ever landed for
	// this tenant (the upsert runs before the review gates
	// in handlePullRequest); a PR reviewed via issue_comment
	// whose webhook predates the table is the missing-row
	// case — logged at Debug, never fatal: the review is
	// already running and the feed catches up on the next
	// PR event.
	if tenantID != "" && h.store != nil {
		if err := h.store.MarkPRReviewStatus(ctx, tenantID, args.owner, args.repo, args.number, store.PRReviewInFlight, jobName); err != nil {
			h.logger.Debug("mark pr in_flight", "delivery", args.delivery, "job", jobName, "tenant", tenantID, "err", err)
		}
		// BOOP-31: stamp the triggered_by_user_id so the
		// tenant UI's "triggered_by" filter joins against
		// a stable identity. ErrUnknownPR is the
		// missing-row case (a PR reviewed via issue_comment
		// whose webhook predates the prs table); the
		// BOOP-31 on-demand review POST is the recovery
		// path that fills it in. Logged at Debug, never
		// fatal: the review is already running.
		if args.triggeredByUserID != 0 {
			if err := h.store.MarkPRTriggeredBy(ctx, tenantID, args.owner, args.repo, args.number, args.triggeredByUserID, args.triggeredBy); err != nil {
				h.logger.Debug("mark pr triggered_by", "delivery", args.delivery, "job", jobName, "tenant", tenantID, "user", args.triggeredByUserID, "err", err)
			}
		}
	}
	// B-1: success path owns the release via the reconciler's
	// terminal-Job pass. Clear leaseAcquired so the defer
	// no-ops; the Lease stays held until the runner pod
	// finishes (or the receiver crashes — see the runbook
	// recovery in docs/operations.md).
	leaseAcquired = false
	res.Outcome = outcomeAccepted
	// QUB-99: success means the durable side effect (K8s Job)
	// is in flight. The caller may now run user-visible side
	// effects (👀 reaction on issue_comment).
	return res, nil
}

type templateVars struct {
	Owner             string
	Repo              string
	Number            string
	SHA               string
	SHA7              string
	BaseRef           string
	PreviousHeadSHA   string // head SHA of the most recent prior Boop summary; empty on first review
	Image             string
	StatusCommentID   string // GitHub comment id for live status updates (empty if none)
	ReactionCommentID string // GitHub comment id that received the trigger reaction (empty if none)
	ReviewNumber      string // 1-based review number for this run; runner uses it for headers
	InstallationID    string // GitHub App installation ID, sourced from the webhook header
	// QUB-99: GitHub login of the user who triggered an
	// issue_comment-based review (empty for pull_request-driven
	// runs). Forwarded as BOOP_SENDER_LOGIN so the runner can
	// render the "Triggered by @user" line on the initial
	// status comment it creates on its first postStatus call.
	TriggeredBy  string
	BotLogin     string // GitHub login of the bot App (e.g. "booppr[bot]"); used to identify prior review artifacts for cleanup
	DashboardURL string // receiver Service URL the runner POSTs telemetry to; empty disables telemetry capture
	// RunURL is the public tenant run-view link
	// (<PublicBaseURL>/t/<tenant>/runs/<job>) the runner renders
	// in the summary footer; empty = no link (never render the
	// in-cluster DashboardURL in comments).
	RunURL string
	// PRURL is the public tenant PR-view link
	// (<PublicBaseURL>/t/<tenant>/prs/<owner>/<repo>/<number>) the
	// runner renders as the summary footer's PR link; empty = no
	// link (the footer then shows the bare short SHA).
	PRURL          string
	JobTokenSecret string // BOOP-13: HMAC secret used by mintJobToken; the receiver mints a per-Job token and stamps BOOP_DASHBOARD_TOKEN on the Job env. Empty disables telemetry capture.
	JobName        string // the K8s Job name, which the runner reports back as the run id
	// BOOP-368 / BOOP-369: the retrigger. RetriggerScope is empty
	// for a macro stage and names the macro stage for a sub-stage;
	// RetriggerStage is the stage to run again. Both empty means
	// "resume": the runner continues from where the prior run
	// stopped.
	RetriggerScope string
	RetriggerStage string
	// BOOP-15: tenant PVC. PVCName is the K8s PVC name
	// minted by BOOP-14's OnboardTenantRepo (e.g.
	// "boop-acme-alpha-boop"). SubPath is the
	// on-PVC subpath the runner uses as its
	// repoMountPath (e.g. "acme/alpha/boop"). When
	// PVCName is empty, the legacy EmptyDir work
	// volume applies.
	PVCName     string
	PVCSubPath  string
	LLMProvider string // BOOP_LLM_PROVIDER: openrouter | opencode
	// BOOP-329: the deepest review depth the tenant's plan buys,
	// forwarded as BOOP_REVIEW_MAX_DEPTH. The runner caps its
	// auto-selected depth with it. Empty = base, the tight end:
	// a cap that could not be read must tighten the review, not
	// lift it.
	ReviewMaxDepth string
	// QUB-106: model id forwarded as OPENROUTER_MODEL. Sourced
	// from the receiver's OPENROUTER_MODEL env var. The runner
	// reads it via ctx.openrouterModel and calls the OpenRouter
	// SDK with it; an empty value triggers the "OPENROUTER_MODEL
	// is unset or empty" throw in openrouter.mjs, which is the
	// desired loud-failure behaviour when the operator has not
	// yet wired the receiver Deployment.
	OpenRouterModel string
	// App identity forwarded as OPENROUTER_HTTP_REFERER /
	// OPENROUTER_APP_TITLE / OPENROUTER_APP_CATEGORIES.
	// Sourced from the receiver's own env (set in the
	// Deployment manifest; the runner's sdk.ts reads the
	// same env keys via buildAppIdentity and drops empty
	// strings before forwarding to the SDK).
	OpenRouterHTTPReferer   string
	OpenRouterAppTitle      string
	OpenRouterAppCategories string
	// BOOP-20: per-tenant PriorityClass name. The receiver
	// resolves the tenant's tier (BOOP-10: tenant.PriorityClass)
	// and stamps the Job's `spec.priorityClassName`. Empty +
	// legacy single-tenant falls back to the cluster default
	// PriorityClass (no `priorityClassName` field on the Job
	// at all). On a newly-seeded tenant the column defaults to
	// `boop-low` so a freshly-seeded row never lands an
	// unrecognised class.
	PriorityClass string
	// BOOP-30: per-tenant config inline. The receiver
	// reads the live tenant_config row at submit time
	// (after the BOOP-21 + BOOP-30 gates) and inlines
	// the runner-consumed documents as Job env vars.
	// Empty when the row is missing or the column is the
	// table default — the runner then uses its own
	// built-in defaults. The strings are the JSON
	// documents verbatim (the runner parses them with
	// JSON.parse).
	PersonaConfig   string // BOOP_PERSONA_JSON — the assembled persona (BOOP-48)
	PersonaAddendum string // BOOP_PERSONA_ADDENDUM_JSON — the raw tenant addendum
	PersonaSlug     string // BOOP_PERSONA_SLUG — the resolved persona id
	SkillsJSON      string // BOOP_SKILLS_JSON — the resolved skill set (BOOP-49)
	SkillQuota      string // BOOP_SKILL_QUOTA — the tier ceiling
	SkillsTier      string // BOOP_SKILLS_TIER_MIN — the tenant's tier
	ModelsConfig    string // BOOP_MODELS_JSON — agents-config merge
	DefaultSkillSet string // BOOP_DEFAULT_SKILL_SET_JSON — dispatch panel
	CustomSkills    string // BOOP_CUSTOM_SKILLS_JSON — dispatch pool
	// BOOP-49: the pr_type_experts table, marshalled as
	// {"<pr-type>": ["skill", ...]} — BOOP_PR_TYPE_EXPERTS_JSON.
	// The classifier's per-type fallback pools become DB-driven
	// (admin editable). Empty = no table rows (the runner's static
	// map applies).
	PRTypeExperts string
	// BOOP-44 D1: the RESOLVED feature-flag set for this
	// run — BOOP_FEATURE_FLAGS_JSON. The receiver resolves
	// the tenant's enabled feature_flags rows against the
	// run's bucketed user hash at submit time (after the
	// policy gates, before the spec build), so the runner reads one
	// JSON map and never talks to the store. Empty = no
	// flags apply (the runner's accessor defaults to empty).
	FeatureFlags string
	// BOOP-307: repo-relative CI artifact path forwarded to the
	// runner as BOOP_CI_ARTIFACT_PATH. Empty = no artifact.
	CIArtifactPath string
	// BOOP-309: the diff-size routing table forwarded to the
	// runner as BOOP_MODEL_ROUTING_JSON. Empty = no table, no
	// routing.
	ModelRoutingJSON string
	// BOOP-30 (pod spec, never env): the runner image and
	// resource envelope the tenant tuned. buildJob parses the
	// documents and overrides the Job's container image /
	// resources / activeDeadlineSeconds; empty strings keep
	// the receiver's defaults.
	RunnerImage     string
	RunnerResources string
	// Profile is the resolved runner profile (BOOP-538). Its
	// deadline overrides the resolved deadline (the tenant's own
	// deadline override included), and its resource class is the
	// platform's envelope, which the tenant's own resource values
	// are applied over per field. The zero value means "no
	// profile", which keeps the receiver's defaults.
	Profile store.Profile
	// TenantID is the tenant that owns the run (BOOP-522). It is
	// part of the run identity, and it rides the Job's labels and
	// annotations so an operator reading a Job can tell whose run
	// it is.
	TenantID string
	// Facet is the runner profile's name (BOOP-522). It is the
	// facet the run identity hashes, and it rides the Job's labels
	// and annotations, so a Job of another runner type is never
	// mistaken for a review.
	Facet string
	// BOOP-40: the tenant's decrypted OpenRouter key
	// (KMS envelope in tenant_secrets). Empty = no BYOK
	// key stored; the platform key (the mounted Secret
	// file) stays the fallback.
	//
	// BOOP-293: the value no longer reaches the Job spec.
	// buildJob reads only whether it is empty — to decide
	// the mount and which file BOOP_OPENROUTER_API_KEY_PATH
	// names — while submitJobCore hands the plaintext to
	// createTenantKeySecret. Keeping the value in templateVars
	// but out of every rendered field is what makes that
	// separation hold.
	TenantOpenRouterKey string
	// ProviderConfigJSON is the tenant's review provider profile
	// ({provider, model, base_url, protocol}) and ProviderKey is its
	// decrypted secret. Both ride a per-Job Secret; neither is rendered
	// into the Job spec. Empty config keeps the legacy platform/BYOK
	// path until the cutover.
	ProviderConfigJSON string
	ProviderKey        string
	// BOOP-566 / BOOP-567: the runner's isolation. RuntimeClass is the
	// RuntimeClass the pod runs under (empty = the cluster default) and
	// NodeSelector lands the pod on a node that accepts the shim.
	//
	// Both are set together, and only when the isolation flag is on. A
	// runtime class with no node behind it leaves the review pending
	// forever, which reads as a product failure rather than as a
	// missing prerequisite.
	RuntimeClass string
	NodeSelector map[string]string
}

// resolveFeatureFlagsForSubmit resolves the tenant's
// feature_flags rows for one run (BOOP-44 D1; repo scope
// BOOP-354). Fail-open and silent: a store error or an empty
// resolution returns "" (no env var — the runner's accessor
// defaults to no flags), the same contract the config inline
// uses for a missing row. A repo override for owner/repo
// replaces the tenant-wide decision for that repo. A flagged
// run's spec carries BOOP_FEATURE_FLAGS_JSON; `kubectl
// describe job` shows the resolved set.
func (h *Handler) resolveFeatureFlagsForSubmit(ctx context.Context, tenantID, owner, repo string, userID int64) string {
	if h.store == nil || tenantID == "" {
		return ""
	}
	bucket := int(userID % 100)
	repoFullName := ""
	if owner != "" && repo != "" {
		repoFullName = owner + "/" + repo
	}
	flags, err := h.store.ResolveFeatureFlags(ctx, tenantID, repoFullName, bucket)
	if err != nil {
		h.logger.Warn("resolve feature flags", "tenant", tenantID, "repo", repoFullName, "bucket", bucket, "err", err)
		return ""
	}
	if len(flags) == 0 {
		return ""
	}
	b, err := json.Marshal(flags)
	if err != nil {
		h.logger.Warn("marshal feature flags", "tenant", tenantID, "err", err)
		return ""
	}
	return string(b)
}

type prMeta struct {
	Action  string
	Owner   string
	Repo    string
	Number  int
	HeadSHA string
	BaseRef string
	// BOOP-29: the fields the prs upsert needs.
	// BaseSHA is the base branch's SHA (distinct from
	// BaseRef, the branch name). AuthorLogin / AuthorUserID
	// are the PR author (nullable on GitHub for ghost
	// accounts). PRState is the payload's open/closed;
	// Merged flips a closed PR to the merged state.
	BaseSHA      string
	AuthorLogin  string
	AuthorUserID int64
	Title        string
	PRState      string
	Merged       bool
	Labels       []string
	// BOOP-162: the payload's sender login. The auto-fix carve-out
	// reads it to recognize the fix stage's own push.
	SenderLogin string
}

// skipReviewLabel is the GitHub label that opts a PR out of Boop
// review. Auto-generated PRs (image-digest syncs, dep bumps, etc.)
// carry it so the receiver acks the webhook as ignored and never
// schedules a review Job.
const skipReviewLabel = "skip-review"

// parseInstallationID reads the X-GitHub-Installation-ID header and
// returns the installation ID. Returns an error if the header is
// missing or unparseable.
func parseInstallationID(s string) (int64, error) {
	if s == "" {
		return 0, errors.New("X-GitHub-Installation-ID header missing")
	}
	id, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid X-GitHub-Installation-ID %q: %w", s, err)
	}
	if id <= 0 {
		return 0, fmt.Errorf("invalid X-GitHub-Installation-ID %q: must be positive", s)
	}
	return id, nil
}

// resolveInstallationID returns the installation ID for a webhook delivery.
// Tries the X-GitHub-Installation-ID header first (a proxy may inject it
// for routing), then falls back to installation.id in the JSON payload,
// which is the canonical location for GitHub App webhooks. Returns an
// error only if neither source is present — the receiver must not act
// on a webhook without knowing which installation fired it.
func resolveInstallationID(headerVal string, body []byte) (int64, error) {
	if id, err := parseInstallationID(headerVal); err == nil {
		return id, nil
	}
	var probe struct {
		Installation *struct {
			ID int64 `json:"id"`
		} `json:"installation"`
	}
	if err := json.Unmarshal(body, &probe); err == nil && probe.Installation != nil && probe.Installation.ID > 0 {
		return probe.Installation.ID, nil
	}
	return 0, errors.New("installation id not present in header or payload")
}

func parsePullRequest(body []byte) (prMeta, error) {
	var out prMeta
	event, err := github.ParseWebHook("pull_request", body)
	if err != nil {
		return out, fmt.Errorf("parse webhook: %w", err)
	}
	pr, ok := event.(*github.PullRequestEvent)
	if !ok || pr.PullRequest == nil || pr.Repo == nil || pr.Repo.Owner == nil {
		return out, errors.New("malformed pull_request event")
	}
	if pr.Action == nil || pr.PullRequest.Head == nil || pr.PullRequest.Head.SHA == nil ||
		pr.PullRequest.Base == nil || pr.PullRequest.Base.Ref == nil {
		return out, errors.New("missing required pull_request fields")
	}
	out.Action = *pr.Action
	out.Owner = *pr.Repo.Owner.Login
	out.Repo = *pr.Repo.Name
	out.Number = pr.GetNumber()
	out.HeadSHA = *pr.PullRequest.Head.SHA
	out.BaseRef = *pr.PullRequest.Base.Ref
	// BOOP-29: the prs projection. All optional —
	// a payload missing them still tracks, with the column
	// blank until the next event supplies it.
	if pr.PullRequest.Base.SHA != nil {
		out.BaseSHA = *pr.PullRequest.Base.SHA
	}
	if pr.PullRequest.Title != nil {
		out.Title = *pr.PullRequest.Title
	}
	if pr.PullRequest.State != nil {
		out.PRState = *pr.PullRequest.State
	}
	out.Merged = pr.PullRequest.GetMerged()
	if u := pr.PullRequest.User; u != nil {
		if u.Login != nil {
			out.AuthorLogin = *u.Login
		}
		out.AuthorUserID = u.GetID()
	}
	for _, l := range pr.PullRequest.Labels {
		if l != nil && l.Name != nil {
			out.Labels = append(out.Labels, *l.Name)
		}
	}
	if pr.Sender != nil && pr.Sender.Login != nil {
		out.SenderLogin = *pr.Sender.Login
	}
	return out, nil
}

// issueCommentMeta is the slice of the issue_comment payload the
// receiver needs. The webhook only fires for PR comments when the
// user mentions the bot.
//
// SenderID (BOOP-31) is the GitHub user id of the comment
// author; it stamps the prs.triggered_by_user_id
// column so the tenant UI's "triggered_by" filter joins on
// a stable identity, not the (renameable) login.
type issueCommentMeta struct {
	Action              string
	Owner               string
	Repo                string
	IssueNumber         int
	IssuePullRequestURL string // non-empty => this is a PR comment, not a plain issue
	CommentID           int64
	CommentBody         string
	SenderLogin         string
	SenderID            int64
}

func parseIssueComment(body []byte) (issueCommentMeta, error) {
	var out issueCommentMeta
	event, err := github.ParseWebHook("issue_comment", body)
	if err != nil {
		return out, fmt.Errorf("parse webhook: %w", err)
	}
	ic, ok := event.(*github.IssueCommentEvent)
	if !ok || ic.Issue == nil || ic.Repo == nil || ic.Repo.Owner == nil || ic.Comment == nil || ic.Sender == nil {
		return out, errors.New("malformed issue_comment event")
	}
	if ic.Action == nil || ic.Comment.Body == nil || ic.Sender.Login == nil || ic.Issue.Number == nil {
		return out, errors.New("missing required issue_comment fields")
	}
	out.Action = *ic.Action
	out.Owner = *ic.Repo.Owner.Login
	out.Repo = *ic.Repo.Name
	out.IssueNumber = ic.Issue.GetNumber()
	if ic.Issue.PullRequestLinks != nil {
		out.IssuePullRequestURL = ic.Issue.PullRequestLinks.GetURL()
	}
	out.CommentID = ic.Comment.GetID()
	out.CommentBody = *ic.Comment.Body
	out.SenderLogin = *ic.Sender.Login
	out.SenderID = ic.Sender.GetID()
	return out, nil
}

// isReviewableAction reports whether a pull_request action should
// trigger a Boop review. The product contract is narrow: Boop
// fires on the first open of a PR, and on an explicit
// `@BoopPr ... review` comment after that. Subsequent pushes
// (`synchronize`), reopens, and "ready for review" transitions
// are deliberately ignored — the author's intent on those
// events is to update an in-flight review, not start a new
// one, and silently starting a fresh review would race with
// the existing one. Re-runs after the initial open go through
// the issue_comment path (see requestsReview).
func isReviewableAction(a string) bool {
	return a == "opened"
}

// isPaused is the operator-controlled mute check. Returns
// true if the operator has paused this installation via the
// dashboard (QUB-108), OR — since the 2026-09-17 review —
// if the HMAC-verified tenant row is paused. The second
// check closes the ordering gap: the installation id is
// parsed from the body/header before any crypto, so a
// delivery verified for paused tenant A carrying unpaused
// tenant B's installation id used to pass this gate; the
// verified tenant is checked by id, which is not
// attacker-influenced. The check is intentionally cheap —
// two single-row SELECTs — and runs before any K8s or
// GitHub work so a paused install costs only an SQLite
// read per webhook. The tenant pause lookup fails CLOSED
// (re-review #3, F2 — the same contract as the submit-time
// gate); the install mute stays best-effort, and a delivery
// it waves through during an outage is refused downstream.
//
// BOOP-43 splits the two answers: pauseReason distinguishes
// the tenant-pause (the admin surface's mute, acked with the
// rate_limited class — see pausedReason) from the
// installation-pause (the dashboard's mute, acked ignored).
func (h *Handler) isPaused(ctx context.Context, delivery string, installationID int64, verifiedTenantID string) bool {
	_, paused := h.pausedReason(ctx, delivery, installationID, verifiedTenantID)
	return paused
}

// pausedReason resolves the operator mute state and returns
// WHICH mute fired:
//
//   - "tenant_paused" — the admin surface paused the tenant
//     (BOOP-32 / BOOP-43's danger zone). The ack carries
//     the rate_limited class (writePausedAck), matching the
//     submitJob path's tenant_paused reset reason: the exit
//     criterion's "receiver starts rejecting webhooks with
//     rate_limited" reads the same on both paths.
//   - "pause_unverified" — the tenant pause lookup could not
//     run (a store outage). Re-review #3 (F2): the entry gate
//     shares the submit-time gate's fail-closed contract — an
//     operator control the lookup cannot verify refuses the
//     delivery rather than wave it through — and carries its
//     own reason so the ack names the outage, not a pause.
//   - "install_paused" — the dashboard's per-installation
//     mute (QUB-108). Acked as plain "ignored".
//   - "" — nothing is muted.
//
// The install mute keeps its best-effort contract: its ack
// class is "ignored", not a rate limit, and a delivery it
// waves through during an outage is still refused by the
// fail-closed tenant gate downstream (or, for a legacy
// delivery with no verified tenant, by the submit-time
// gate's unverified arm) — so the weak link cannot let work
// proceed.
func (h *Handler) pausedReason(ctx context.Context, delivery string, installationID int64, verifiedTenantID string) (string, bool) {
	if h.store == nil {
		return "", false
	}
	paused, err := h.store.IsInstallationPaused(ctx, installationID)
	if err != nil {
		h.logger.Warn("is paused check", "delivery", delivery, "installation", installationID, "err", err)
	}
	if paused {
		h.logger.Info("installation paused, dropping webhook", "delivery", delivery, "installation", installationID)
		return "install_paused", true
	}
	if verifiedTenantID != "" {
		tenant, terr := h.store.GetTenant(ctx, verifiedTenantID)
		if terr != nil && !errors.Is(terr, store.ErrUnknownTenant) {
			h.logger.Warn("tenant pause check unverified; failing closed", "delivery", delivery, "tenant", verifiedTenantID, "err", terr)
			return "pause_unverified", true
		}
		if terr == nil && (tenant.Paused || tenant.OffboardedAt != nil) {
			h.logger.Info("tenant paused, dropping webhook", "delivery", delivery, "tenant", verifiedTenantID)
			return "tenant_paused", true
		}
	}
	return "", false
}

// rateLimitedDetail renders the ack detail for a rate-limited
// submission, keyed on the reset reason (re-review #8, F2). Each
// zero-reset reason names itself — the paused wording is not a
// catch-all another gate's reason can inherit — and a reset time
// is promised only when one exists. Shared with the webhook entry
// gate's writePausedAck so the two gates cannot drift.
func rateLimitedDetail(reason string, resetAt time.Time) string {
	switch reason {
	case "tenant_paused":
		return "rate_limited; the tenant is paused — an operator must resume it"
	case "pause_unverified":
		return "rate_limited; the pause check could not be verified (store unavailable)"
	}
	if resetAt.IsZero() {
		return "rate_limited"
	}
	return fmt.Sprintf("rate_limited; resets at %s UTC", resetAt.Format("15:04"))
}

// writePausedAck answers a muted delivery. Tenant pauses get
// the rate_limited class (status "tenant_paused", detail
// naming the operator action); an unverified pause check gets the
// same class with a detail naming the outage, not a pause
// (re-review #3, F1); installation mutes keep the historic
// "ignored / installation paused" shape (QUB-108). The detail
// rendering is the submit path's (re-review #8, F2).
func (h *Handler) writePausedAck(w http.ResponseWriter, delivery, reason string) {
	if reason == "tenant_paused" || reason == "pause_unverified" {
		writeAck(w, reason, rateLimitedDetail(reason, time.Time{}), delivery)
		return
	}
	writeAck(w, "ignored", "installation paused", delivery)
}

// resolveTenantPVCLease looks up the per-tenant-repo
// PVC + Lease the BOOP-14 onboarding controller
// provisioned for the webhook's installation_id +
// (owner, repo). Returns the PVC name, on-PVC subPath,
// and Lease name. Missing tenant_repo rows (the receiver
// was deployed without BOOP-14 onboarded repos, or the
// onboarding init Job is still running) return empty
// strings for all three so the Job falls back to the
// legacy EmptyDir work volume and the Lease acquire is
// skipped.
//
// A non-ready onboarding_state also returns empty
// strings so a half-onboarded repo cannot leak the
// legacy clone path through the cached one. The
// receiver-side guard is the load-bearing seam: even
// if the runner's cached-path code could tolerate a
// stale .git, the onboarding controller's "init Job
// succeeded" flip is the source of truth for "this
// PVC has a working tree."
//
// The lookup is best-effort: a transient store error
// is logged and treated as "no tenant PVC / Lease." A
// future change that wants hard-fail behaviour (reject
// the review until onboarding completes) is a one-line
// edit here.
//
// BOOP-16: the Lease name rides the same lookup so the
// per-repo serialisation guard does not duplicate the
// tenant + tenant_repo SELECT. A future change that
// splits the two lookups (e.g. a dedicated
// `lease_for_repo` table) is a one-place edit here.
func (h *Handler) resolveTenantPVCLease(ctx context.Context, installationID int64, owner, repo string) (pvcName, subPath, leaseName string) {
	if h.store == nil {
		return "", "", ""
	}
	tenant, err := h.store.LookupTenantByInstallation(ctx, installationID)
	if err != nil {
		// ErrUnknownTenant is the legacy single-tenant
		// case (the receiver was deployed before
		// BOOP-10). Logged at debug (not warn) so
		// the receiver's normal startup log doesn't
		// flood with "tenant not found."
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Warn("tenant lookup for PVC resolution failed", "installation", installationID, "err", err)
		}
		return "", "", ""
	}
	row, err := h.store.GetTenantRepo(ctx, tenant.ID, owner, repo)
	if err != nil {
		// ErrUnknownTenantRepo is the per-repo
		// "not onboarded" case. The receiver still
		// runs the review via the legacy clone
		// path; the operator can onboard the repo
		// later via the BOOP-14 admin route.
		if !errors.Is(err, store.ErrUnknownTenantRepo) {
			h.logger.Warn("tenant_repo lookup failed", "tenant", tenant.ID, "owner", owner, "repo", repo, "err", err)
		}
		return "", "", ""
	}
	if row.OnboardingState != store.OnboardingReady {
		// The init Job has not finished yet. The
		// receiver falls back to the legacy clone
		// path for this review; the next review
		// (after the init Job completes) hits the
		// cached path.
		h.logger.Info("tenant_repo onboarding not ready; falling back to legacy clone path", "tenant", tenant.ID, "owner", owner, "repo", repo, "state", row.OnboardingState)
		return "", "", ""
	}
	if row.PVCName == "" {
		// Defensive: a tenant_repo row exists with
		// state=ready but no PVC name. Should not
		// happen — BOOP-14's OnboardTenantRepo writes
		// both atomically — but a future migration
		// could leave rows in this shape.
		h.logger.Warn("tenant_repo ready but PVCName empty", "tenant", tenant.ID, "owner", owner, "repo", repo)
		return "", "", ""
	}
	return row.PVCName, tenantRepoSubPath(tenant.ID, owner, repo), row.LeaseName
}

// tenantRepoSubPath lives in jobbuilder.go; this file
// uses the same definition via the package-local
// declaration order (jobbuilder.go is loaded before
// handler.go).

func verifySignature(header string, body []byte, secret string) bool {
	if !strings.HasPrefix(header, "sha256=") {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	expected := hex.EncodeToString(mac.Sum(nil))
	got := strings.TrimPrefix(header, "sha256=")
	return subtle.ConstantTimeCompare([]byte(expected), []byte(got)) == 1
}

// hmacFailActor derives the audit-log actor for a
// failed HMAC verification. The actor has to be
// non-empty (the audit table rejects empty) but a
// signature failure is unauthenticated by definition;
// the most useful persistent identity is the peer's
// remote address. The X-Forwarded-For header is
// honored when present because GitHub's webhook
// deliveries land via the configured proxy chain in
// production, and the immediate peer is the proxy —
// the XFF chain is what survives in logs anyway.
//
// A missing or unparseable peer yields
// "unauthenticated:unknown"; the operator sees this
// string in the audit feed and knows the receiver
// was hit by something that wasn't GitHub's egress
// (most likely a deployment-time smoke test or a
// misconfigured reverse proxy).
func hmacFailActor(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		// Take the leftmost address — the original
		// client per RFC 7239.
		if i := strings.Index(xff, ","); i > 0 {
			xff = xff[:i]
		}
		xff = strings.TrimSpace(xff)
		if xff != "" {
			return "unauthenticated:" + xff
		}
	}
	if host := r.RemoteAddr; host != "" {
		// r.RemoteAddr is host:port; drop the port.
		if i := strings.LastIndex(host, ":"); i > 0 {
			host = host[:i]
		}
		return "unauthenticated:" + host
	}
	return "unauthenticated:unknown"
}

func writeAck(w http.ResponseWriter, status, detail, delivery string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":   status,
		"detail":   detail,
		"delivery": delivery,
		"ts":       time.Now().UTC().Format(time.RFC3339),
	})
}

// Store returns the receiver's persistent store, or nil if the
// data layer is disabled. main.go uses it to log whether the
// data layer is on or off; the dashboard handlers use it
// directly to read.
func (h *Handler) Store() *store.Store { return h.store }

// publicRunURL builds the tenant-side run-view URL for the
// summary footer: <PublicBaseURL>/t/<tenant>/runs/<job>. Empty
// PublicBaseURL yields "" (the runner omits the link rather than
// guessing an origin). A tenant-less legacy run (empty tenantID)
// has no tenant page to deep-link, so it also yields "".
func (h *Handler) publicRunURL(tenantID, jobName string) string {
	if h.cfg.PublicBaseURL == "" || tenantID == "" {
		return ""
	}
	return strings.TrimRight(h.cfg.PublicBaseURL, "/") + "/t/" +
		url.PathEscape(tenantID) + "/runs/" + url.PathEscape(jobName)
}

// receiverServiceURL is the in-cluster URL the runner Jobs POST
// telemetry, status, and learnings back to: the receiver's own
// Service, which lives in Config.TargetNamespace next to the Jobs
// it submits. Every DashboardURL handed to a runner or init Job
// goes through here, so the value resolves from wherever the Job
// actually runs — a hardcoded Service DNS only worked while the
// whole stack sat in dev-tools (BOOP-395 review, F1).
func (h *Handler) receiverServiceURL() string {
	return fmt.Sprintf("http://boop-receiver.%s.svc.cluster.local:8080", h.cfg.TargetNamespace)
}

// publicPRURL builds the tenant-side PR-view URL for the summary
// footer's PR link: <PublicBaseURL>/t/<tenant>/prs/<owner>/<repo>/
// <number>. The shape mirrors apps/web-tenant/src/app/t/[slug]/
// prs/[owner]/[repo]/[number]/page.tsx; a rename there breaks
// every footer link. Empty PublicBaseURL yields "" (the runner
// omits the link rather than guessing an origin). A tenant-less
// legacy run (empty tenantID) has no tenant page to deep-link,
// so it also yields "".
func (h *Handler) publicPRURL(tenantID, owner, repo string, number int) string {
	if h.cfg.PublicBaseURL == "" || tenantID == "" {
		return ""
	}
	return strings.TrimRight(h.cfg.PublicBaseURL, "/") + "/t/" +
		url.PathEscape(tenantID) + "/prs/" +
		url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/" +
		url.PathEscape(strconv.Itoa(number))
}

// resolveTenantForJob returns the (tenantID, priorityClass)
// pair the BOOP-20 + BOOP-21 paths need at submit time.
//
// BOOP-112 splits the old silent ("", "") fall-through into
// its two causes:
//
//   - store.ErrUnknownTenant — a definitive "no tenant row for
//     this installation" — is returned to the caller, which
//     refuses the delivery: the receiver cannot attribute the
//     work (no cap, no run row, the platform OpenRouter key
//     would pay), so it does not do the work.
//   - any other store error keeps the fail-open contract —
//     ("", "", nil) and a Warn naming the error transient — so
//     a KMS or Postgres blip does not 500 every delivery.
//     Operators spot a sustained backend failure from the
//     receiver logs and recover via the existing tenant
//     seeding runbook (see seedHomelabTenant in main.go).
//     The empty id does not reach work unattributed: the
//     operator pause gate reads it as the outage's
//     fingerprint and refuses (tenantPauseState, re-review #3
//     B1), so the fail-open here only shapes the return
//     value, not the outcome.
//
// A nil store (data layer disabled) returns ("", "", nil): the
// legacy pre-BOOP-10 behaviour, unchanged.
func (h *Handler) resolveTenantForJob(ctx context.Context, installationID int64) (tenantID, priorityClass, reviewMaxDepth string, err error) {
	if h.store == nil {
		return "", "", "", nil
	}
	tenant, err := h.store.LookupTenantByInstallation(ctx, installationID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			return "", "", "", err
		}
		h.logger.Warn("tenant lookup for submit failed (transient; proceeding unattributed)", "installation", installationID, "err", err)
		return "", "", "", nil
	}
	return tenant.ID, tenant.PriorityClass, reviewMaxDepthForPlan(tenant.Plan), nil
}

// reviewMaxDepthForPlan is the deepest review depth the tenant's
// plan buys (BOOP-329). The runner caps its auto-selected depth
// with it, so a plan that buys Base never runs an Apex review.
//
// An unknown plan resolves through PlanSpecFor's documented
// fallback — the cheapest tier — so a typo'd plan value degrades
// to the shallowest review rather than the deepest.
func reviewMaxDepthForPlan(plan store.TenantPlan) string {
	return string(store.PlanSpecFor(plan).MaxReviewDepth)
}

// reviewMaxDepthForTenant resolves the tenant's max depth, for the
// paths that build a Job from a stored run rather than from a
// webhook (the rerun path).
//
// A lookup failure resolves to base, the tight end of the ladder:
// a cap that cannot be resolved must tighten the review, not lift
// it. The same reasoning is why the runner treats an empty
// BOOP_REVIEW_MAX_DEPTH as base rather than as "no cap".
func (h *Handler) reviewMaxDepthForTenant(ctx context.Context, tenantID string) string {
	if h.store == nil || tenantID == "" {
		return string(store.ReviewDepthBase)
	}
	tenant, err := h.store.GetTenant(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant lookup for the review depth failed; the depth is base", "tenant", tenantID, "err", err)
		return string(store.ReviewDepthBase)
	}
	return reviewMaxDepthForPlan(tenant.Plan)
}

// pauseState is what the operator pause gate learned about the
// tenant. Three answers, because the gate now refuses on two
// different grounds and the ack must not conflate them
// (re-review #3, F1):
//
//   - pauseClear — the tenant exists and is not paused. Submit.
//   - pauseSet — an operator paused the tenant. Refuse on the
//     tenant_paused path; no reset time, an operator resumes it.
//   - pauseUnknown — the lookup could not run (a store outage),
//     or no tenant could be resolved at all. Refuse fail-closed:
//     the pause is an operator control, so a gate that cannot
//     verify the stop must not wave the delivery through. The
//     refusal carries its own reset reason (pause_unverified)
//     so nobody is told a pause nobody set.
type pauseState int

const (
	pauseClear pauseState = iota
	pauseSet
	pauseUnknown
)

// tenantPauseState resolves the operator pause state for the
// tenant the submission is attributed to.
//
// Store failures FAIL CLOSED (re-review #2, B1): the pause is an
// operator control, not a best-effort cost gate, so a lookup that
// cannot confirm the tenant is unpaused refuses the submission — a
// transient DB outage must not silently lift an operator's stop.
//
// Two shapes answer pauseUnknown rather than pauseSet, and the
// distinction is the point (re-review #3, B1 + F1):
//
//   - a non-empty tenant whose GetTenant errors is an outage at
//     the gate itself;
//   - an EMPTY tenant id is the same outage one step earlier —
//     resolveTenantForJob's documented fail-open lands ("", "", nil)
//     here, and the verified-tenant reconciliation lookup fails the
//     same way, so the empty id is the outage's fingerprint, not a
//     legacy shape. The earlier code returned "not paused" for it,
//     which let an outage bypass the gate entirely.
//
// The arms that stay pauseClear:
//
//   - a nil store is the legacy pre-BOOP-10 mode: no data layer,
//     no pause control to enforce (unchanged);
//   - ErrUnknownTenant is not an outage — the store answered and
//     the row is definitively absent, so there is nothing to
//     honor or refute (the store maps only sql.ErrNoRows to the
//     sentinel; closed DBs and scan errors hit the arm above).
//
// An offboarded tenant answers pauseSet even when its pause flag
// has been cleared (re-review #8, B1): OffboardTenant stamps
// paused=1 with the offboarding columns and the admin resume
// clears only paused, so the row reads offboarded + not paused —
// the entry gate refuses it the same way, and the dispatch paths
// that bypass the entry gate (the coalesce tick, the on-demand
// POST) reach this gate alone.
//
// The cost/policy gates (allowed_repos, monthly budget) keep their
// fail-open contracts: they are best-effort controls. This one is
// not. During an outage the ack reads pause_unverified with no
// reset time; the Warn log line is what tells the operator the
// refusal was the outage, not the pause.
func (h *Handler) tenantPauseState(ctx context.Context, tenantID string) pauseState {
	if h.store == nil {
		return pauseClear
	}
	if tenantID == "" {
		return pauseUnknown
	}
	tenant, err := h.store.GetTenant(ctx, tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			return pauseClear
		}
		h.logger.Warn("tenant pause lookup failed; failing closed", "tenant", tenantID, "err", err)
		return pauseUnknown
	}
	if tenant.Paused || tenant.OffboardedAt != nil {
		return pauseSet
	}
	return pauseClear
}

// nextUTCMonthStart returns 00:00:00 UTC on the first day of
// the month after `now`'s month. Used by the monthly-budget
// gate's pause reset so the Retry-After names when the cap
// actually lifts.
func nextUTCMonthStart(now time.Time) time.Time {
	t := now.UTC()
	return time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, time.UTC)
}

// tenantBudgetDoc is the parsed shape of the tenant_config
// budget column. The field names mirror the BOOP-30 PATCH
// validator (tenantconfig.validateBudget) — the store treats
// the document as opaque bytes, so the webhook layer owns the
// read-side parse.
type tenantBudgetDoc struct {
	MonthlyUSDCap     float64 `json:"monthly_usd_cap"`
	PeriodStart       string  `json:"period_start"`
	AlertThresholdPct float64 `json:"alert_threshold_pct"`
	OnCapBehavior     string  `json:"on_cap_behavior"`
}

// checkAllowedRepos is the BOOP-30 repo allowlist gate.
// A missing config row or the ["*"] wildcard passes; any other
// list is the closed set — the (owner, repo) under review must
// appear verbatim. Returns ("repo_not_allowed", "owner/repo")
// when the repo is outside the allowlist, ("", "") otherwise.
// A store error is fail-open (logged) — the gate must not turn
// a transient store error into a refused review.
func (h *Handler) checkAllowedRepos(ctx context.Context, tenantID, owner, repo string) (string, string) {
	if h.store == nil || tenantID == "" {
		return "", ""
	}
	cfg, err := h.store.GetTenantConfig(ctx, tenantID)
	if err != nil {
		// ErrUnknownTenantConfig = no row = the table default
		// (["*"]) applies. Other errors: fail open, logged.
		if !errors.Is(err, store.ErrUnknownTenantConfig) {
			h.logger.Warn("tenant config for allowlist check failed", "tenant", tenantID, "err", err)
		}
		return "", ""
	}
	if len(cfg.AllowedRepos) == 0 {
		return "", ""
	}
	for _, entry := range cfg.AllowedRepos {
		if entry == "*" {
			return "", ""
		}
		if entry == owner+"/"+repo {
			return "", ""
		}
	}
	return "repo_not_allowed", fmt.Sprintf("%s/%s is not in the tenant's allowed_repos", owner, repo)
}

// checkMonthlyBudget is the BOOP-30 monthly spend gate. The
// spend window is the budget document's period_start when it
// parses as a date, else the UTC calendar month (the same
// window cost_this_month renders). At or over monthly_usd_cap:
//   - on_cap_behavior "pause" (or absent — the conservative
//     default) → rate-limited with ResetAt at the next period
//     boundary;
//   - "continue" / "continue_bill_overage" → the review
//     proceeds (warned).
//
// A corrupt budget doc or a failed spend query fails open
// (logged) — the gate is best-effort, like the other policy gates.
func (h *Handler) checkMonthlyBudget(ctx context.Context, tenantID string) (string, time.Time) {
	if h.store == nil || tenantID == "" {
		return "", time.Time{}
	}
	cfg, err := h.store.GetTenantConfig(ctx, tenantID)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownTenantConfig) {
			h.logger.Warn("tenant config for budget check failed", "tenant", tenantID, "err", err)
		}
		return "", time.Time{}
	}
	var doc tenantBudgetDoc
	if err := json.Unmarshal(cfg.Budget, &doc); err != nil {
		h.logger.Warn("budget doc unreadable", "tenant", tenantID, "err", err)
		return "", time.Time{}
	}
	if doc.MonthlyUSDCap <= 0 {
		return "", time.Time{}
	}
	now := time.Now().UTC()
	var windowStart time.Time
	var resetAt time.Time
	if ps, perr := time.Parse(time.RFC3339, strings.TrimSpace(doc.PeriodStart)); perr == nil {
		windowStart = ps.UTC()
		resetAt = windowStart.AddDate(0, 1, 0)
	} else {
		windowStart = time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
		resetAt = nextUTCMonthStart(now)
	}
	spend, err := h.store.TenantSpendSince(ctx, tenantID, windowStart, now)
	if err != nil {
		h.logger.Warn("tenant spend for budget check failed", "tenant", tenantID, "err", err)
		return "", time.Time{}
	}
	if spend < doc.MonthlyUSDCap {
		return "", time.Time{}
	}
	behavior := strings.TrimSpace(doc.OnCapBehavior)
	switch behavior {
	case "continue", "continue_bill_overage":
		h.logger.Warn("tenant over monthly budget; continuing per on_cap_behavior", "tenant", tenantID, "spend_usd", spend, "cap_usd", doc.MonthlyUSDCap, "behavior", behavior)
		return "", time.Time{}
	default:
		// "pause" or absent — the cap stops the reviews.
		return "monthly_budget", resetAt
	}
}
