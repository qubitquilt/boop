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
//
// A future PR adds the build_info gauge + a
// boop_failure_class_total counter that reads the runs
// table's failure_class column. Today the per-run
// counters come from the in-memory counters thread-safe
// around Prometheus scrapes; aggregation over the full
// runs table is the next step.

import (
	"context"
	"fmt"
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
// consistency checks live in the dashboard's /api/stats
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

	startedAt time.Time
}

func newMetricsCounters() *metricsCounters {
	return &metricsCounters{
		runsByLens:         make(map[string]map[string]uint64),
		findingsByLens:     make(map[string]map[string]uint64),
		findingsPosted:     make(map[string]map[string]uint64),
		findingsRejected:   make(map[string]map[string]uint64),
		costByLens:         make(map[string]float64),
		reactionsByTier:    make(map[string]map[string]uint64),
		botFindingsByBot:   make(map[string]uint64),
		runDurationsByLens: make(map[string][]float64),
		startedAt:          time.Now().UTC(),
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
	// dashboard's p50/p95 view; older observations drop.
	if len(m.runDurationsByLens[lens]) > 1000 {
		m.runDurationsByLens[lens] = m.runDurationsByLens[lens][len(m.runDurationsByLens[lens])-1000:]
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
// boot keeps the dashboard's panel continuous.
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
		WHERE r.started_at >= ?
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
// dashboard's "By tier" view reads. The HTTP handler is
// defined in findings.go (FindingsRollup); the helper
// below stays as a no-op for callers that already have
// a (from, to) window in hand.
//
// Per (lens, severity): 👍 / 👎 / 🎯 counts and
// precision. The "kill filter ratio" half of the
// panel reads from store.KillFilterRatio via
// /api/stats/kill-filter.
var _ = (*Handler)(nil) // keep imports in sync
