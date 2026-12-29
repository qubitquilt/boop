package webhook

// Prometheus /metrics endpoint.
//
// A minimal hand-rolled exposition format. No external
// deps — Prometheus's text exposition is plain ASCII, and
// pulling in client_golang would be heavier than the rest
// of the receiver's binary.
//
// Metrics surfaced (no PII; all are aggregate counters
// and histograms):
//
//   boop_runs_total{lens,outcome}             Counter
//   boop_findings_total{lens,tier}            Counter (emitted per lens × severity)
//   boop_findings_posted_total{lens,tier}     Counter (kept after kill filter)
//   boop_findings_rejected_total{lens,reason} Counter (kill filter rejections)
//   boop_run_duration_seconds{lens}           Histogram (succeeded runs only)
//   boop_cost_usd_total{lens}                 Counter
//   boop_reactions_total{tier,reaction_type}  Counter
//   boop_bot_findings_total{bot}              Counter
//   boop_review_total{tenant}                 Counter (terminal reviews)
//   boop_review_success_total{tenant}         Counter (succeeded reviews)
//   boop_job_submission_failures_total{failure_class} Counter
//   boop_telemetry_rejected_total{endpoint,status_class} Counter
//   boop_run_deadline_exceeded_total          Counter
//
// A future PR adds a boop_failure_class_total counter
// that reads the runs table's failure_class column.
// Today the per-run counters come from the in-memory
// counters thread-safe around Prometheus scrapes;
// aggregation over the full runs table is the next step.
//
// The four #872 SLO signals are pre-aggregated counters with
// closed/bounded label vocabularies: tenant (slug/id only),
// failure_class, telemetry endpoint and status_class. They
// are counted at the receiver's real terminal/status/
// telemetry paths and exposed for PrometheusRule alerts;
// the scrape config and rules themselves live in
// homelab-infra (see docs/operations.md).

import (
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// metricsCounters is the in-memory counter store. The
// Prometheus scrape reads from this directly; counters
// survive the lifetime of the receiver (no DB round-trip
// per scrape). Aggregation queries for backfill /
// consistency checks live in the /api/stats
// path.
//
// Counters are stored as map[lens]map[tier]float64 etc.
// because the cardinality is small (a handful of lenses
// × four tiers × ~5 reaction types). A flat
// map[string]float64 keyed by a Prometheus label string
// would be faster but harder to inspect during a debug
// session; the nested map is the right shape.
type metricsCounters struct {
	mu sync.RWMutex

	runsByLens         map[string]map[string]uint64 // lens → outcome → count
	findingsByLens     map[string]map[string]uint64 // lens → tier → count (emitted)
	findingsPosted     map[string]map[string]uint64 // lens → tier → count (posted)
	findingsRejected   map[string]map[string]uint64 // lens → reason → count
	costByLens         map[string]float64           // lens → USD total
	reactionsByTier    map[string]map[string]uint64 // tier → reaction_type → count
	botFindingsByBot   map[string]uint64            // bot → count
	runDurationsByLens map[string][]float64         // lens → durations (for histogram)

	// #872 SLO counters. Keys are closed vocabularies or bounded
	// tenant slugs — never PR titles, run ids, emails or secrets.
	reviewTotalByTenant   map[string]uint64            // tenant → terminal reviews
	reviewSuccessByTenant map[string]uint64            // tenant → succeeded reviews
	submissionFailures    map[string]uint64            // failure_class → count
	telemetryRejects      map[string]map[string]uint64 // endpoint → status_class → count
	runDeadlineExceeded   uint64                       // active-deadline terminations

	startedAt time.Time
}

func newMetricsCounters() *metricsCounters {
	return &metricsCounters{
		runsByLens:            make(map[string]map[string]uint64),
		findingsByLens:        make(map[string]map[string]uint64),
		findingsPosted:        make(map[string]map[string]uint64),
		findingsRejected:      make(map[string]map[string]uint64),
		costByLens:            make(map[string]float64),
		reactionsByTier:       make(map[string]map[string]uint64),
		botFindingsByBot:      make(map[string]uint64),
		runDurationsByLens:    make(map[string][]float64),
		reviewTotalByTenant:   make(map[string]uint64),
		reviewSuccessByTenant: make(map[string]uint64),
		submissionFailures:    make(map[string]uint64),
		telemetryRejects:      make(map[string]map[string]uint64),
		startedAt:             time.Now().UTC(),
	}
}

// IncRun records a run with its outcome and lens. The
// "lens" is "orchestrator" for the synthetic row or the
// expert name for per-expert rows.
func (m *metricsCounters) IncRun(lens, outcome string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.runsByLens[lens] == nil {
		m.runsByLens[lens] = make(map[string]uint64)
	}
	m.runsByLens[lens][outcome]++
}

func (m *metricsCounters) IncFindingEmitted(lens, tier string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.findingsByLens[lens] == nil {
		m.findingsByLens[lens] = make(map[string]uint64)
	}
	m.findingsByLens[lens][tier]++
}

func (m *metricsCounters) IncFindingPosted(lens, tier string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.findingsPosted[lens] == nil {
		m.findingsPosted[lens] = make(map[string]uint64)
	}
	m.findingsPosted[lens][tier]++
}

func (m *metricsCounters) IncFindingRejected(lens, reason string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.findingsRejected[lens] == nil {
		m.findingsRejected[lens] = make(map[string]uint64)
	}
	m.findingsRejected[lens][reason]++
}

func (m *metricsCounters) AddCost(lens string, usd float64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.costByLens[lens] += usd
}

func (m *metricsCounters) IncReaction(tier, reactionType string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.reactionsByTier[tier] == nil {
		m.reactionsByTier[tier] = make(map[string]uint64)
	}
	m.reactionsByTier[tier][reactionType]++
}

func (m *metricsCounters) IncBotFinding(bot string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.botFindingsByBot[bot]++
}

func (m *metricsCounters) ObserveRunDuration(lens string, secs float64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runDurationsByLens[lens] = append(m.runDurationsByLens[lens], secs)
	// Bound the slice — Prometheus histograms don't
	// keep all observations; they bucket them. A 1000-
	// observation cap per lens is plenty for the
	// p50/p95 view; older observations drop.
	if len(m.runDurationsByLens[lens]) > 1000 {
		m.runDurationsByLens[lens] = m.runDurationsByLens[lens][len(m.runDurationsByLens[lens])-1000:]
	}
}

// IncReviewTerminal records one distinct terminal review for a tenant,
// incrementing boop_review_total always and boop_review_success_total
// when the outcome succeeded. Two counters avoid division-by-zero/NaN
// in the PromQL success ratio (see docs/operations.md).
func (m *metricsCounters) IncReviewTerminal(tenant string, succeeded bool) {
	t := boundedMetricLabel(tenant)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.reviewTotalByTenant[t]++
	if succeeded {
		m.reviewSuccessByTenant[t]++
	}
}

// IncJobSubmissionFailure records one failed Job submission by its
// closed failure-class vocabulary. Unknown classes collapse to "other"
// so a new error string can never inflate cardinality.
func (m *metricsCounters) IncJobSubmissionFailure(class string) {
	c := boundedSubmissionFailureClass(class)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.submissionFailures[c]++
}

// IncTelemetryReject records one rejected runner telemetry POST.
// Both labels are normalised onto closed vocabularies here, so a raw
// request path or an unexpected status can never enter a label.
func (m *metricsCounters) IncTelemetryReject(endpoint, statusClass string) {
	ep := telemetryMetricEndpoint(endpoint)
	cls := statusClass
	if cls != "4xx" && cls != "5xx" {
		cls = "other"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.telemetryRejects[ep] == nil {
		m.telemetryRejects[ep] = make(map[string]uint64)
	}
	m.telemetryRejects[ep][cls]++
}

// IncRunDeadlineExceeded records one run terminated at its active Job
// deadline (K8s DeadlineExceeded; 30 min default, tenant overrides
// possible — BOOP-455).
func (m *metricsCounters) IncRunDeadlineExceeded() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runDeadlineExceeded++
}

const (
	metricLabelUnknown = "(unknown)"
	metricMaxLabelLen  = 64
)

// boundedMetricLabel keeps a label value safe for Prometheus text
// exposition and bounded in cardinality: only [a-zA-Z0-9_.-] survive,
// every run of quotes, backslashes, newlines, non-ASCII or spaces
// collapses to a single '_', and the result is capped at
// metricMaxLabelLen. An empty value becomes metricLabelUnknown. The
// fixed vocabularies used for failure classes, endpoints and status
// classes are already inside this alphabet; tenant ids are slugs and
// land here as-is.
func boundedMetricLabel(s string) string {
	if s == "" {
		return metricLabelUnknown
	}
	var b strings.Builder
	lastUnderscore := false
	for _, r := range s {
		if b.Len() >= metricMaxLabelLen {
			break
		}
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			b.WriteRune(r)
			lastUnderscore = r == '_'
		} else if !lastUnderscore {
			b.WriteByte('_')
			lastUnderscore = true
		}
	}
	out := b.String()
	if out == "" || out == "_" {
		return metricLabelUnknown
	}
	return out
}

// boundedSubmissionFailureClass keeps the failure_class label inside
// the closed #872 vocabulary.
func boundedSubmissionFailureClass(class string) string {
	switch class {
	case submissionFailIntent, submissionFailBuildSpec, submissionFailEmptySkillSet,
		submissionFailCredentials, submissionFailProfile, submissionFailStore,
		submissionFailLease, submissionFailCreateJob, submissionFailSecret,
		submissionFailWorkflowEnqueue:
		return class
	default:
		return submissionFailOther
	}
}

// telemetryMetricEndpoint maps a request path onto the closed set of
// runner telemetry endpoints. The run id in the URL never enters a
// label.
func telemetryMetricEndpoint(path string) string {
	tail := path
	if i := strings.LastIndex(path, "/"); i >= 0 {
		tail = path[i+1:]
	}
	switch tail {
	case "telemetry", "status", "stages", "heartbeat", "lens_telemetry", "stats":
		return tail
	default:
		return "other"
	}
}

// metricStatusClass maps an HTTP status onto its bounded class.
func metricStatusClass(status int) string {
	switch {
	case status >= 400 && status < 500:
		return "4xx"
	case status >= 500 && status < 600:
		return "5xx"
	default:
		return "other"
	}
}

// Prometheus exposition. Each metric block is the
// "# TYPE name kind" line followed by per-label-sample
// lines. Empty metrics are omitted (no zero rows).
func (m *metricsCounters) WriteProm(w http.ResponseWriter) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	fmt.Fprintln(w, "# HELP boop_up Receiver process up")
	fmt.Fprintln(w, "# TYPE boop_up gauge")
	fmt.Fprintln(w, "boop_up 1")

	fmt.Fprintln(w, "# HELP boop_runs_total Total runs by lens and outcome")
	fmt.Fprintln(w, "# TYPE boop_runs_total counter")
	for _, lens := range sortedKeys(m.runsByLens) {
		for _, outcome := range sortedKeys(m.runsByLens[lens]) {
			fmt.Fprintf(w, "boop_runs_total{lens=%q,outcome=%q} %d\n", lens, outcome, m.runsByLens[lens][outcome])
		}
	}

	fmt.Fprintln(w, "# HELP boop_findings_total Total findings emitted (pre kill filter) by lens and tier")
	fmt.Fprintln(w, "# TYPE boop_findings_total counter")
	for _, lens := range sortedKeys(m.findingsByLens) {
		for _, tier := range sortedKeys(m.findingsByLens[lens]) {
			fmt.Fprintf(w, "boop_findings_total{lens=%q,tier=%q} %d\n", lens, tier, m.findingsByLens[lens][tier])
		}
	}

	fmt.Fprintln(w, "# HELP boop_findings_posted_total Total findings posted (post kill filter) by lens and tier")
	fmt.Fprintln(w, "# TYPE boop_findings_posted_total counter")
	for _, lens := range sortedKeys(m.findingsPosted) {
		for _, tier := range sortedKeys(m.findingsPosted[lens]) {
			fmt.Fprintf(w, "boop_findings_posted_total{lens=%q,tier=%q} %d\n", lens, tier, m.findingsPosted[lens][tier])
		}
	}

	fmt.Fprintln(w, "# HELP boop_findings_rejected_total Total findings rejected by kill filter by lens and reason")
	fmt.Fprintln(w, "# TYPE boop_findings_rejected_total counter")
	for _, lens := range sortedKeys(m.findingsRejected) {
		for _, reason := range sortedKeys(m.findingsRejected[lens]) {
			fmt.Fprintf(w, "boop_findings_rejected_total{lens=%q,reason=%q} %d\n", lens, reason, m.findingsRejected[lens][reason])
		}
	}

	fmt.Fprintln(w, "# HELP boop_cost_usd_total Total cost in USD by lens")
	fmt.Fprintln(w, "# TYPE boop_cost_usd_total counter")
	for _, lens := range sortedKeys(m.costByLens) {
		fmt.Fprintf(w, "boop_cost_usd_total{lens=%q} %.6f\n", lens, m.costByLens[lens])
	}

	fmt.Fprintln(w, "# HELP boop_reactions_total Total reactions received by tier and reaction type")
	fmt.Fprintln(w, "# TYPE boop_reactions_total counter")
	for _, tier := range sortedKeys(m.reactionsByTier) {
		for _, rt := range sortedKeys(m.reactionsByTier[tier]) {
			fmt.Fprintf(w, "boop_reactions_total{tier=%q,reaction_type=%q} %d\n", tier, rt, m.reactionsByTier[tier][rt])
		}
	}

	fmt.Fprintln(w, "# HELP boop_bot_findings_total Total inline comments written by bot")
	fmt.Fprintln(w, "# TYPE boop_bot_findings_total counter")
	for _, bot := range sortedKeysUint(m.botFindingsByBot) {
		fmt.Fprintf(w, "boop_bot_findings_total{bot=%q} %d\n", bot, m.botFindingsByBot[bot])
	}

	// #872 SLO signals. Labeled counters omit empty rows (matching the
	// rest of this exposition); the single-series deadline counter is
	// always present so rate() has a monotonic baseline from boot.
	fmt.Fprintln(w, "# HELP boop_review_total Total terminal reviews by tenant")
	fmt.Fprintln(w, "# TYPE boop_review_total counter")
	for _, tenant := range sortedKeys(m.reviewTotalByTenant) {
		fmt.Fprintf(w, "boop_review_total{tenant=%q} %d\n", tenant, m.reviewTotalByTenant[tenant])
	}

	fmt.Fprintln(w, "# HELP boop_review_success_total Total succeeded reviews by tenant")
	fmt.Fprintln(w, "# TYPE boop_review_success_total counter")
	for _, tenant := range sortedKeys(m.reviewSuccessByTenant) {
		fmt.Fprintf(w, "boop_review_success_total{tenant=%q} %d\n", tenant, m.reviewSuccessByTenant[tenant])
	}

	fmt.Fprintln(w, "# HELP boop_job_submission_failures_total Job submission failures by failure class")
	fmt.Fprintln(w, "# TYPE boop_job_submission_failures_total counter")
	for _, class := range sortedKeys(m.submissionFailures) {
		fmt.Fprintf(w, "boop_job_submission_failures_total{failure_class=%q} %d\n", class, m.submissionFailures[class])
	}

	fmt.Fprintln(w, "# HELP boop_telemetry_rejected_total Rejected runner telemetry POSTs by endpoint and status class")
	fmt.Fprintln(w, "# TYPE boop_telemetry_rejected_total counter")
	for _, ep := range sortedKeys(m.telemetryRejects) {
		for _, cls := range sortedKeys(m.telemetryRejects[ep]) {
			fmt.Fprintf(w, "boop_telemetry_rejected_total{endpoint=%q,status_class=%q} %d\n", ep, cls, m.telemetryRejects[ep][cls])
		}
	}

	fmt.Fprintln(w, "# HELP boop_run_deadline_exceeded_total Runs terminated at the active Job deadline")
	fmt.Fprintln(w, "# TYPE boop_run_deadline_exceeded_total counter")
	fmt.Fprintf(w, "boop_run_deadline_exceeded_total %d\n", m.runDeadlineExceeded)

	// Histogram for run duration. Five buckets in seconds.
	fmt.Fprintln(w, "# HELP boop_run_duration_seconds Run wall-clock duration by lens (succeeded runs only)")
	fmt.Fprintln(w, "# TYPE boop_run_duration_seconds histogram")
	for _, lens := range sortedKeys(m.runDurationsByLens) {
		writeDurationHistogram(w, lens, m.runDurationsByLens[lens])
	}

	// build_info gauge (always 1, with a constant label).
	fmt.Fprintln(w, "# HELP boop_build_info Build metadata (always 1)")
	fmt.Fprintln(w, "# TYPE boop_build_info gauge")
	fmt.Fprintf(w, "boop_build_info{uptime_seconds=%q} 1\n", fmt.Sprintf("%.0f", time.Since(m.startedAt).Seconds()))
}

func writeDurationHistogram(w http.ResponseWriter, lens string, secs []float64) {
	// Standard Prometheus buckets for run duration in
	// seconds. 1s / 5s / 30s / 2m / 10m cover the full
	// range from fast PRs to long ones.
	buckets := []float64{1, 5, 30, 120, 600}
	counts := make([]uint64, len(buckets))
	var sum, leCount uint64
	for _, s := range secs {
		sum += uint64(s * 1000)
		for i, b := range buckets {
			if s <= b {
				counts[i]++
			}
		}
		leCount++
	}
	for i, b := range buckets {
		fmt.Fprintf(w, "boop_run_duration_seconds_bucket{lens=%q,le=%q} %d\n", lens, formatFloat(b), counts[i])
	}
	fmt.Fprintf(w, "boop_run_duration_seconds_bucket{lens=%q,le=\"+Inf\"} %d\n", lens, leCount)
	if leCount > 0 {
		fmt.Fprintf(w, "boop_run_duration_seconds_sum{lens=%q} %d.%03d\n", lens, sum/1000, sum%1000)
		fmt.Fprintf(w, "boop_run_duration_seconds_count{lens=%q} %d\n", lens, leCount)
	}
}

func formatFloat(f float64) string {
	if f == math.Trunc(f) {
		return fmt.Sprintf("%d", int64(f))
	}
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.4f", f), "0"), ".")
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func sortedKeysUint(m map[string]uint64) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// Metrics handles GET /metrics. Prometheus-format
// exposition. The handler is unauthenticated by design —
// the metrics are aggregate (no PII), and a scrape-side
// network policy keeps /metrics in-cluster.
//
// Future: accept ?detailed=1 to also include the runs
// table's rollups (a SQL-backed gauge sample). Today the
// counters are populated by the runner's POSTs; the
// receiver does not yet backfill from SQLite.
func (h *Handler) Metrics(w http.ResponseWriter, r *http.Request) {
	if h.metrics == nil {
		h.metrics = newMetricsCounters()
	}
	h.metrics.WriteProm(w)
	// BOOP-105: the retrospective series are store-derived, so they are
	// written AFTER the in-memory counters rather than inside WriteProm —
	// the counters struct knows nothing about the store.
	h.writeRetroProm(r.Context(), w)
}

// CounterAccess returns the receiver's metrics counters.
// The runner's POSTs (findings, reactions, lens
// telemetry, bot_findings) call IncX / AddCost methods on
// the returned struct; the /metrics scrape reads them
// out. Lazy-initialised so a receiver with zero scrapes
// never allocates the map.
func (h *Handler) CounterAccess() *metricsCounters {
	if h.metrics == nil {
		h.metrics = newMetricsCounters()
	}
	return h.metrics
}

// MetricsFromStore backfills the in-memory counters from
// the SQLite-backed store. Used at startup so a receiver
// restart doesn't reset the time series to zero —
// Prometheus expects monotonic counters; backfilling on
// boot keeps the panel continuous.
//
// A backfill failure is non-fatal (the counters stay
// zero and the next scrape builds them from the
// runner's POSTs). The error is logged so an operator
// sees the gap.
func (h *Handler) MetricsFromStore(ctx context.Context) {
	if h.store == nil || h.metrics == nil {
		return
	}
	rows, err := h.store.DB().QueryContext(ctx, `
		SELECT COALESCE(lt.lens, '(unknown)') AS lens,
			r.status AS outcome,
			COUNT(*) AS count,
			COALESCE(SUM(lt.cost_usd), 0) AS cost
		FROM runs r
		LEFT JOIN lens_telemetry lt ON lt.run_id = r.id
		WHERE r.started_at >= $1
		GROUP BY lt.lens, r.status
	`, time.Now().UTC().Add(-30*24*time.Hour).Format(time.RFC3339Nano))
	if err != nil {
		h.logger.Warn("metrics backfill", "err", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var (
			lens, outcome string
			count         int64
			cost          float64
		)
		if err := rows.Scan(&lens, &outcome, &count, &cost); err != nil {
			h.logger.Warn("metrics backfill scan", "err", err)
			continue
		}
		for i := int64(0); i < count; i++ {
			h.metrics.IncRun(lens, outcome)
		}
		if cost > 0 {
			h.metrics.AddCost(lens, cost)
		}
	}
	h.logger.Info("metrics backfill complete")
}

// FindingsRollup is the receiver-side rollup that the
// "By tier" view reads. The HTTP handler is
// defined in findings.go (FindingsRollup); the helper
// below stays as a no-op for callers that already have
// a (from, to) window in hand.
//
// Per (lens, severity): 👍 / 👎 / 🎯 counts and
// precision. The "kill filter ratio" half of the
// panel reads from store.KillFilterRatio via
// /api/stats/kill-filter.
var _ = (*Handler)(nil) // keep imports in sync

// --- BOOP-105: the retrospective series --------------------------------
//
// These are read from the STORE at scrape time rather than accumulated in
// memory like the review counters. The retro's own state lives in Postgres
// and a receiver restart must not reset its series — and the budget gauge in
// particular is meaningless as an in-memory counter, since it has to reflect
// the whole month's spend including everything before this process started.
//
// boop_retro_budget_remaining_usd is a gauge, which is unusual for this file:
// the existing Prometheus surface is export-only. It earns the place because
// a silent budget exhaustion is otherwise indistinguishable from a quiet
// week.

const retroBudgetCeilingUSD = 5.00

// writeRetroProm emits the five BOOP-105 series. Best-effort: a store error
// emits nothing rather than failing the scrape, because a broken
// /metrics is worse than a missing retrospective series.
func (h *Handler) writeRetroProm(ctx context.Context, w io.Writer) {
	if h.store == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, storeQueryTimeout)
	defer cancel()

	from := time.Now().UTC().Add(-30 * 24 * time.Hour)
	to := time.Now().UTC()

	runs, err := h.store.RetroStatusCounts(ctx, from, to)
	if err != nil {
		h.logger.Debug("retro metrics: status counts", "err", err)
		return
	}
	obs, err := h.store.RetroObservationCounts(ctx, from, to)
	if err != nil {
		h.logger.Debug("retro metrics: observation counts", "err", err)
		return
	}
	spend, err := h.store.RetroSpendThisMonth(ctx)
	if err != nil {
		h.logger.Debug("retro metrics: spend", "err", err)
		return
	}
	violations, err := h.store.RetroScopeViolations(ctx, from, to)
	if err != nil {
		h.logger.Debug("retro metrics: scope violations", "err", err)
		return
	}

	fmt.Fprintln(w, "# HELP boop_retro_runs_total Retrospectives by stratum and status")
	fmt.Fprintln(w, "# TYPE boop_retro_runs_total counter")
	for _, stratum := range []string{"baseline", "negative_reaction", "low_feedback", "prior_still_open", "run_failed"} {
		for _, status := range []string{"pending", "running", "succeeded", "failed", "skipped"} {
			fmt.Fprintf(w, "boop_retro_runs_total{stratum=%q,status=%q} %d\n",
				stratum, status, runs[stratum+"/"+status])
		}
	}

	fmt.Fprintln(w, "# HELP boop_retro_observations_total Retrospective observations by subsystem and severity")
	fmt.Fprintln(w, "# TYPE boop_retro_observations_total counter")
	for _, key := range sortedKeys(obs) {
		fmt.Fprintf(w, "boop_retro_observations_total{%s} %d\n", key, obs[key])
	}

	fmt.Fprintln(w, "# HELP boop_retro_cost_usd_total Total spend on retrospective analysis this month")
	fmt.Fprintln(w, "# TYPE boop_retro_cost_usd_total counter")
	fmt.Fprintf(w, "boop_retro_cost_usd_total %.6f\n", spend)

	fmt.Fprintln(w, "# HELP boop_retro_budget_remaining_usd Remaining monthly retrospective budget")
	fmt.Fprintln(w, "# TYPE boop_retro_budget_remaining_usd gauge")
	remaining := retroBudgetCeilingUSD - spend
	if remaining < 0 {
		remaining = 0
	}
	fmt.Fprintf(w, "boop_retro_budget_remaining_usd %.6f\n", remaining)

	fmt.Fprintln(w, "# HELP boop_retro_scope_violations_total Observations dropped by the scope gate (BOOP-105)")
	fmt.Fprintln(w, "# TYPE boop_retro_scope_violations_total counter")
	fmt.Fprintf(w, "boop_retro_scope_violations_total %d\n", violations)
}
