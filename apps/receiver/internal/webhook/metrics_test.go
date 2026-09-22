package webhook

// Metrics tests. The /metrics endpoint is a thin wrapper
// around the in-memory counters; the load-bearing
// assertions are on the counter store.

import (
	"net/http/httptest"
	"strings"
	"testing"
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
