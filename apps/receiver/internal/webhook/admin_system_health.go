package webhook

// BOOP-140: the system-health endpoint. One read-only response
// that answers "is the review system healthy right now, and how
// fast is it?" — assembled from data the store already holds.
// The stuck-run definition is the reconciler's own orphan grace
// (k8s_reconcile.go), passed through so the page and the loop
// agree by construction.

import (
	"context"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminSystemHealthResponse is the body of
// GET /api/admin/system/health. Sections mirror the /system
// page's panels (BOOP-141).
type AdminSystemHealthResponse struct {
	// Version and Commit are the receiver's own build stamp
	// (the GET /api/version fields, repeated here so one read
	// answers both). The /system page does not render them yet.
	Version string                `json:"version"`
	Commit  string                `json:"commit"`
	Now     store.SystemHealthNow `json:"now"`
	Perf    struct {
		Window7d       store.SystemHealthWindow         `json:"window_7d"`
		Window30d      store.SystemHealthWindow         `json:"window_30d"`
		FailureClasses []store.SystemHealthFailureClass `json:"failure_classes"`
	} `json:"performance"`
	// AnalysisConditions is NULL-tolerant: run_stats is sparse
	// until the runner reports (BOOP-135); an empty window is
	// zero-valued, which the UI greys out with a reason.
	AnalysisConditions store.RunStatsRollups        `json:"analysis_conditions"`
	Fleet              []store.SystemHealthFleetRow `json:"fleet"`
	StuckRuns          []store.Run                  `json:"stuck_runs"`
	GeneratedAt        time.Time                    `json:"generated_at"`
}

// AdminSystemHealth serves GET /api/admin/system/health
// (BOOP-140).
func (h *Handler) AdminSystemHealth(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// The reconciler's orphan grace — reused, not restated.
	orphanGrace := orphanGraceSeconds * time.Second
	now, perf7, perf30, classes, fleet, stuck, err := h.store.SystemHealthSnapshot(ctx, orphanGrace)
	if err != nil {
		h.logger.Warn("admin system health", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	version, commit := h.versionInfo()
	resp := AdminSystemHealthResponse{
		Version:   version,
		Commit:    commit,
		Now:       now,
		Fleet:     fleet,
		StuckRuns: stuck,
	}
	resp.Perf.Window7d = perf7
	resp.Perf.Window30d = perf30
	resp.Perf.FailureClasses = classes
	resp.AnalysisConditions, err = h.store.RunStatsRollups(ctx, time.Now().UTC().Add(-30*24*time.Hour), time.Now().UTC())
	if err != nil {
		h.logger.Warn("admin system health rollups", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	resp.GeneratedAt = time.Now().UTC()
	writeJSON(w, http.StatusOK, resp)
}
