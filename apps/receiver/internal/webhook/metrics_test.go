package webhook

// Metrics tests. The /metrics endpoint is a thin wrapper
// around the in-memory counters; the load-bearing
// assertions are on the counter store.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestMetricsCounters_IncRun(t *testing.T) {
	m := newMetricsCounters()
	m.IncRun("regression-hunter", "succeeded")
	m.IncRun("regression-hunter", "succeeded")
	m.IncRun("regression-hunter", "failed")
	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()
	if !strings.Contains(body, `boop_runs_total{lens="regression-hunter",outcome="succeeded"} 2`) {
		t.Errorf("expected 2 succeeded runs; got: %s", body)
	}
	if !strings.Contains(body, `boop_runs_total{lens="regression-hunter",outcome="failed"} 1`) {
		t.Errorf("expected 1 failed run; got: %s", body)
	}
}

func TestMetricsCounters_FindingsLifecycle(t *testing.T) {
	m := newMetricsCounters()
	m.IncFindingEmitted("design-pattern", "blocking")
	m.IncFindingEmitted("design-pattern", "blocking")
	m.IncFindingEmitted("design-pattern", "blocking")
	m.IncFindingPosted("design-pattern", "blocking")
	m.IncFindingPosted("design-pattern", "blocking")
	m.IncFindingRejected("design-pattern", "no path:line")
	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()
	if !strings.Contains(body, `boop_findings_total{lens="design-pattern",tier="blocking"} 3`) {
		t.Errorf("expected 3 emitted; got: %s", body)
	}
	if !strings.Contains(body, `boop_findings_posted_total{lens="design-pattern",tier="blocking"} 2`) {
		t.Errorf("expected 2 posted; got: %s", body)
	}
	if !strings.Contains(body, `boop_findings_rejected_total{lens="design-pattern",reason="no path:line"} 1`) {
		t.Errorf("expected 1 rejected; got: %s", body)
	}
}

func TestMetricsCounters_RunDurationHistogram(t *testing.T) {
	m := newMetricsCounters()
	// 3 runs at 0.5s, 2 runs at 60s, 1 run at 300s.
	for i := 0; i < 3; i++ {
		m.ObserveRunDuration("lens-a", 0.5)
	}
	for i := 0; i < 2; i++ {
		m.ObserveRunDuration("lens-a", 60)
	}
	m.ObserveRunDuration("lens-a", 300)
	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()
	// le=1 bucket should hold 3 (the 0.5s observations).
	if !strings.Contains(body, `boop_run_duration_seconds_bucket{lens="lens-a",le="1"} 3`) {
		t.Errorf("expected le=1 bucket to be 3; got: %s", body)
	}
	// le=120 should hold 3 + 2 = 5.
	if !strings.Contains(body, `boop_run_duration_seconds_bucket{lens="lens-a",le="120"} 5`) {
		t.Errorf("expected le=120 bucket to be 5; got: %s", body)
	}
	// +Inf bucket is 6 (all observations).
	if !strings.Contains(body, `boop_run_duration_seconds_bucket{lens="lens-a",le="+Inf"} 6`) {
		t.Errorf("expected +Inf bucket to be 6; got: %s", body)
	}
	// Count line is 6.
	if !strings.Contains(body, `boop_run_duration_seconds_count{lens="lens-a"} 6`) {
		t.Errorf("expected count to be 6; got: %s", body)
	}
}

func TestMetricsCounters_EmptyExposition(t *testing.T) {
	m := newMetricsCounters()
	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()
	// boop_up should always be 1.
	if !strings.Contains(body, "boop_up 1") {
		t.Errorf("boop_up should be 1; got: %s", body)
	}
	// No metrics rows for empty counters.
	if strings.Contains(body, "boop_runs_total{") {
		t.Errorf("empty counters should not emit rows; got: %s", body)
	}
}

// #872: the four SLO signals are pre-aggregated counters with closed
// label vocabularies, exposed for PrometheusRule alerts.
func TestMetricsCounters_SLOSignals(t *testing.T) {
	m := newMetricsCounters()
	m.IncReviewTerminal("acme", true)
	m.IncReviewTerminal("acme", true)
	m.IncReviewTerminal("acme", false)
	m.IncReviewTerminal("globex", false)
	m.IncJobSubmissionFailure("create_job")
	m.IncJobSubmissionFailure("create_job")
	m.IncJobSubmissionFailure("credentials")
	m.IncTelemetryReject("telemetry", "4xx")
	m.IncTelemetryReject("telemetry", "4xx")
	m.IncTelemetryReject("status", "5xx")
	m.IncRunDeadlineExceeded()

	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()
	for _, want := range []string{
		"# TYPE boop_review_total counter",
		`boop_review_total{tenant="acme"} 3`,
		`boop_review_total{tenant="globex"} 1`,
		"# TYPE boop_review_success_total counter",
		`boop_review_success_total{tenant="acme"} 2`,
		"# TYPE boop_job_submission_failures_total counter",
		`boop_job_submission_failures_total{failure_class="create_job"} 2`,
		`boop_job_submission_failures_total{failure_class="credentials"} 1`,
		"# TYPE boop_telemetry_rejected_total counter",
		`boop_telemetry_rejected_total{endpoint="telemetry",status_class="4xx"} 2`,
		`boop_telemetry_rejected_total{endpoint="status",status_class="5xx"} 1`,
		"# TYPE boop_run_deadline_exceeded_total counter",
		"boop_run_deadline_exceeded_total 1",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q in exposition:\n%s", want, body)
		}
	}
	// A tenant with zero successes has no success series (empty rows
	// omitted), so the PromQL ratio yields no datapoint rather than NaN.
	if strings.Contains(body, `boop_review_success_total{tenant="globex"}`) {
		t.Errorf("globex has no successes and should have no success series; got: %s", body)
	}
	// The single-series deadline counter is always present, starting at 0.
	empty := httptest.NewRecorder()
	newMetricsCounters().WriteProm(empty)
	if !strings.Contains(empty.Body.String(), "boop_run_deadline_exceeded_total 0") {
		t.Errorf("zero baseline missing; got: %s", empty.Body.String())
	}
}

// #872: label values must stay safe for Prometheus text exposition and
// bounded in cardinality even if a caller passes unsanitized text.
func TestMetricsCounters_LabelEscapingAndCardinality(t *testing.T) {
	m := newMetricsCounters()
	for i := 0; i < 100; i++ {
		// Quotes, backslashes, newlines, spaces and non-ASCII would
		// break text exposition or allow high cardinality if passed
		// through verbatim. Vary only the unsafe characters so all
		// 100 inputs must collapse onto one bounded series.
		m.IncReviewTerminal(`bad"tenant\`+strings.Repeat("!", i)+"\n é", true)
		m.IncJobSubmissionFailure(fmt.Sprintf(`err\n"class-%d"`, i))
		m.IncTelemetryReject(fmt.Sprintf("/api/runs/run-%d/telemetry", i), "4xx")
	}
	w := httptest.NewRecorder()
	m.WriteProm(w)
	body := w.Body.String()

	// Exactly one bounded series for each family (plus the deadline
	// baseline), regardless of how many distinct input strings landed.
	counts := map[string]int{}
	for _, line := range strings.Split(body, "\n") {
		for _, family := range []string{
			"boop_review_total{", "boop_review_success_total{",
			"boop_job_submission_failures_total{", "boop_telemetry_rejected_total{",
		} {
			if strings.HasPrefix(line, family) {
				counts[family]++
				// Every emitted label value is inside the safe alphabet.
				for _, r := range line {
					if r > 127 || r == '\\' || r == '\n' || r == '\t' {
						t.Errorf("unsafe byte %q in exposition line %q", r, line)
						break
					}
				}
			}
		}
	}
	for family, got := range counts {
		if got != 1 {
			t.Errorf("%s emitted %d series, want 1 (bounded cardinality)", family, got)
		}
	}
	if !strings.Contains(body, `boop_review_total{tenant="bad_tenant_"} 100`) {
		t.Errorf("expected all 100 increments on one bounded tenant series; got: %s", body)
	}
	if !strings.Contains(body, `boop_review_success_total{tenant="bad_tenant_"} 100`) {
		t.Errorf("expected all 100 successes on one bounded tenant series; got: %s", body)
	}
	if !strings.Contains(body, `boop_job_submission_failures_total{failure_class="other"} 100`) {
		t.Errorf("unknown failure classes must collapse to other; got: %s", body)
	}
	if !strings.Contains(body, `boop_telemetry_rejected_total{endpoint="telemetry",status_class="4xx"} 100`) {
		t.Errorf("run ids must not enter telemetry labels; got: %s", body)
	}

	// Closed vocabularies used by the call sites stay untouched.
	if got := boundedMetricLabel("acme-corp_1"); got != "acme-corp_1" {
		t.Errorf("boundedMetricLabel(acme-corp_1) = %q", got)
	}
	if got := boundedMetricLabel(""); got != metricLabelUnknown {
		t.Errorf("boundedMetricLabel(empty) = %q, want %q", got, metricLabelUnknown)
	}
	if got := boundedMetricLabel(strings.Repeat("a", 200)); len(got) != metricMaxLabelLen {
		t.Errorf("boundedMetricLabel(200 chars) len = %d, want %d", len(got), metricMaxLabelLen)
	}
	if got := telemetryMetricEndpoint("/api/runs/boop-acme-1-abc1234/lens_telemetry"); got != "lens_telemetry" {
		t.Errorf("telemetryMetricEndpoint = %q, want lens_telemetry", got)
	}
	if got := telemetryMetricEndpoint("/api/runs/boop-acme-1-abc1234/unknown"); got != "other" {
		t.Errorf("telemetryMetricEndpoint = %q, want other", got)
	}
	for status, want := range map[int]string{400: "4xx", 401: "4xx", 429: "4xx", 500: "5xx", 503: "5xx", 202: "other"} {
		if got := metricStatusClass(status); got != want {
			t.Errorf("metricStatusClass(%d) = %q, want %q", status, got, want)
		}
	}
}

func TestMetricsCounters_ConcurrentSLOIncrements(t *testing.T) {
	m := newMetricsCounters()
	const goroutines = 16
	const perG = 50
	var wg sync.WaitGroup
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < perG; j++ {
				m.IncReviewTerminal("acme", true)
				m.IncJobSubmissionFailure("create_job")
				m.IncTelemetryReject("telemetry", "4xx")
				m.IncRunDeadlineExceeded()
			}
		}()
	}
	wg.Wait()
	w := httptest.NewRecorder()
	m.WriteProm(w)
	want := goroutines * perG
	for _, line := range []string{
		`boop_review_total{tenant="acme"} ` + fmt.Sprint(want),
		`boop_review_success_total{tenant="acme"} ` + fmt.Sprint(want),
		`boop_job_submission_failures_total{failure_class="create_job"} ` + fmt.Sprint(want),
		`boop_telemetry_rejected_total{endpoint="telemetry",status_class="4xx"} ` + fmt.Sprint(want),
		"boop_run_deadline_exceeded_total " + fmt.Sprint(want),
	} {
		if !strings.Contains(w.Body.String(), line) {
			t.Errorf("missing %q in concurrent exposition", line)
		}
	}
}

// #872: the telemetry rejection counter is wired at telemetryReject,
// #1129's single rejection funnel, with bounded labels and no run id.
func TestTelemetryRejectCountsSLOCounter(t *testing.T) {
	h := &Handler{}
	req := httptest.NewRequest("POST", "/api/runs/boop-acme-1-deadbeef/telemetry", nil)
	w := httptest.NewRecorder()
	h.telemetryReject(w, req, http.StatusBadRequest, "bad json", telemetryPayloadShape{}, nil)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	rec := httptest.NewRecorder()
	h.CounterAccess().WriteProm(rec)
	if !strings.Contains(rec.Body.String(), `boop_telemetry_rejected_total{endpoint="telemetry",status_class="4xx"} 1`) {
		t.Errorf("expected one telemetry 4xx counter increment; got: %s", rec.Body.String())
	}
}

// #872: the review success/target counters and deadline counter are
// wired on the real terminal status path, keyed on the run's tenant
// and deduplicated against retried terminal POSTs.
func TestSLO872_TerminalStatusCountsReviewAndDeadline(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStore(t)
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanTeam,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	const runOK = "boop-slo872-acme-widgets-000001"
	const runDeadline = "boop-slo872-acme-widgets-000002"
	for _, id := range []string{runOK, runDeadline} {
		if _, err := h.store.UpsertRun(ctx, store.Run{
			ID: id, Owner: "acme", Repo: "widgets", PRNumber: 7,
			CommitSHA: strings.Repeat("a", 40), Status: store.StatusRunning,
			TenantID: "acme", StartedAt: time.Now().UTC(),
		}); err != nil {
			t.Fatalf("seed run %s: %v", id, err)
		}
	}
	if rr := postTerminalStatusBody(t, h, runOK, `{"stage":"succeeded"}`); rr.Code != http.StatusNoContent {
		t.Fatalf("succeeded status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	// A retried terminal POST must not double-count.
	if rr := postTerminalStatusBody(t, h, runOK, `{"stage":"succeeded"}`); rr.Code != http.StatusNoContent {
		t.Fatalf("retry status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	if rr := postTerminalStatusBody(t, h, runDeadline, `{"stage":"failed","error":"DeadlineExceeded: Job was active longer than specified deadline"}`); rr.Code != http.StatusNoContent {
		t.Fatalf("deadline status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	rec := httptest.NewRecorder()
	h.CounterAccess().WriteProm(rec)
	for _, want := range []string{
		`boop_review_total{tenant="acme"} 2`,
		`boop_review_success_total{tenant="acme"} 1`,
		"boop_run_deadline_exceeded_total 1",
	} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Errorf("missing %q; got:\n%s", want, rec.Body.String())
		}
	}
}

// #872: the reconciler's terminal-Job fallback counts runs whose pod
// died at the active deadline without posting a terminal status.
func TestSLO872_ReconcilerCountsDeadlineTermination(t *testing.T) {
	ctx := context.Background()
	st := storetest.Open(t)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanTeam,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	const runID = "boop-slo872-acme-widgets-000003"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: runID, Owner: "acme", Repo: "widgets", PRNumber: 7,
		CommitSHA: strings.Repeat("a", 40), Status: store.StatusRunning,
		TenantID: "acme", StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	h := newReconcileTestHandler(t, st)
	job := initJobForReconcile(true)
	job.Name = runID
	proceed, done := h.reconcileJobRunStatus(ctx, job, runID)
	if !proceed || !done {
		t.Fatalf("reconcileJobRunStatus = (%v, %v), want (true, true)", proceed, done)
	}
	rec := httptest.NewRecorder()
	h.CounterAccess().WriteProm(rec)
	for _, want := range []string{
		`boop_review_total{tenant="acme"} 1`,
		"boop_run_deadline_exceeded_total 1",
	} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Errorf("missing %q; got:\n%s", want, rec.Body.String())
		}
	}
}

// #872: submission failures are counted at the real submit path with
// closed failure classes, never error text or PR/run identifiers.
func TestSLO872_SubmissionFailureCounter(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	h := newSubmitCoreTestHandler(st, kubefake.NewSimpleClientset())

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-slo872",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           513,
		headSHA:          "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		baseRef:          "../not-a-ref",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err == nil || !errors.Is(err, errBuildJobSpec) {
		t.Fatalf("submitJobCore = (%+v, %v), want errBuildJobSpec", res, err)
	}
	if got := submissionFailureClass(err); got != submissionFailBuildSpec {
		t.Errorf("submissionFailureClass = %q, want %q", got, submissionFailBuildSpec)
	}
	if got := submissionFailureClass(errEmptySkillSet); got != submissionFailEmptySkillSet {
		t.Errorf("submissionFailureClass(empty skill set) = %q, want %q", got, submissionFailEmptySkillSet)
	}
	if got := submissionFailureClass(errors.New("other failure")); got != submissionFailIntent {
		t.Errorf("submissionFailureClass(other) = %q, want %q", got, submissionFailIntent)
	}
	rec := httptest.NewRecorder()
	h.CounterAccess().WriteProm(rec)
	if !strings.Contains(rec.Body.String(), `boop_job_submission_failures_total{failure_class="build_spec"} 1`) {
		t.Errorf("expected one build_spec failure; got:\n%s", rec.Body.String())
	}
}
