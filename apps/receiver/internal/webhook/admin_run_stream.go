package webhook

// BOOP-138: live output for a running review — the running
// Job's container logs relayed to a platform admin as an SSE
// stream. The runner's real-time narrative goes to pod stdout,
// which kubectl logs -f reaches but the admin console cannot.
//
// SSE, not polling (decision recorded in the ticket): a long
// review produces a slow, uneven trickle; polling either
// hammers the receiver or lags minutes behind, and its failure
// mode is silent. EventSource auto-reconnects, which matters
// because receiver restarts break the stream mid-review.
//
// Server timeout exemption: http.Server.WriteTimeout is 30s
// (main.go), which kills any streaming response. This handler
// clears the per-request write deadline via
// http.ResponseController — the same mechanism regardless of
// the server's configured timeout — so the stream survives
// past 30s on the real server struct. "It worked in dev" is
// not the exit criterion; the write-timeout test pins the
// mechanism against a server with WriteTimeout set.
//
// The stream is bounded: a context deadline at the run's Job
// deadline (the review-kind default — 30 min for a first review,
// 45 min for a re-review — or the tenant's active_deadline_seconds
// override; BOOP-455) closes it with an end event. No unbounded
// relay. No
// persistence here — stdout is canonical and BOOP-136 owns the
// persisted copy; a pod disappearing mid-stream hands off to
// BOOP-137's artifact path with a final end event carrying the
// fresh store status (EventSource reconnects while the run is
// still in flight).

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// runLogStreamProbeEvery is how often a stream with no pod yet
// re-probes. The runner's first pod can take tens of seconds
// to schedule; the admin sees a waiting event until it lands.
const runLogStreamProbeEvery = 5 * time.Second

// runLogStreamKeepalive is the SSE comment interval. The K8s
// log stream can idle >30s between runner log lines; without a
// keepalive an idle proxy in the path may close the connection
// and the client cannot tell a stalled stream from a dead one.
const runLogStreamKeepalive = 15 * time.Second

// AdminRunLogStream handles GET /api/admin/runs/{id}/logs/stream
// (BOOP-138). Registered WITHOUT enforceJSONAccept: the response
// is text/event-stream, not JSON, so the Accept gate would
// reject the EventSource's own request (text/event-stream) and
// every proxied reconnect with a 406.
//
// A terminal run is 409 — the persisted log (BOOP-137) is the
// read path for terminal runs; a live stream for a run that
// already ended would relay nothing.
func (h *Handler) AdminRunLogStream(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}

	// The timeout exemption: clear the server's write deadline
	// for this request only. Without this, WriteTimeout (30s
	// in main.go) kills the stream mid-review.
	if rc := http.NewResponseController(w); rc != nil {
		_ = rc.SetWriteDeadline(time.Time{})
		_ = rc.SetReadDeadline(time.Time{})
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	// The run lookup is unconditional: not-found and terminal
	// refusal must hold even when RunLogStreamMax is set (tests
	// shorten it; production leaves it unset).
	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin run stream run check", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.Status != store.StatusPending && run.Status != store.StatusRunning {
		writeJSON(w, http.StatusConflict, map[string]string{"reason": "run_already_terminal"})
		return
	}

	streamCap := h.cfg.RunLogStreamMax
	if streamCap <= 0 {
		// The fallback must cover the Job it watches, not the
		// review-kind default: a re-review's Job gets 45 min
		// (resolveJobDeadlineSecs), so the stream would otherwise
		// end 15 minutes before the summary posts. The tenant's
		// active_deadline_seconds override moves the cap with the
		// Job in both directions — a stretched Job keeps its
		// stream, a shortened one stops being overwatched after
		// the Job is gone. A failed tenant lookup degrades to the
		// review-kind default: the stream is a diagnostic, so a
		// store hiccup shortens the relay rather than failing the
		// request.
		tenantDeadline := int64(0)
		if run.TenantID != "" {
			if cfg, err := h.store.GetTenantConfig(r.Context(), run.TenantID); err == nil {
				_, _, tenantDeadline = tenantRunnerResources(string(cfg.RunnerResources))
			}
		}
		streamCap = time.Duration(resolveJobDeadlineSecs(tenantDeadline, int64(run.ReviewNumber))) * time.Second
	}
	ctx, cancel := context.WithTimeout(r.Context(), streamCap)
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	keepalive := time.NewTicker(runLogStreamKeepalive)
	defer keepalive.Stop()

	for {
		podName := h.latestJobPodName(ctx, runID)
		if podName == "" {
			// No pod yet (pending): tell the client, keep the
			// stream open, re-probe until the deadline.
			if !sseEvent(w, flusher, "waiting", `{"reason":"pod_not_yet_scheduled"}`) {
				return
			}
			if !sseSleep(ctx, keepalive) {
				h.sseEndEvent(w, flusher, runID)
				return
			}
			continue
		}
		if h.relayPodLogs(ctx, w, flusher, keepalive, runID, podName) {
			return
		}
		// The log request itself failed (the pod may have
		// vanished between the list and the log call). Loop
		// and re-probe — a retry-on-failure Job creates
		// multiple pods over its lifetime.
		if !sseSleep(ctx, keepalive) {
			h.sseEndEvent(w, flusher, runID)
			return
		}
	}
}

// sseSleep waits for the next probe tick, the keepalive tick,
// or the stream deadline. False means the deadline won and the
// caller should close with an end event.
func sseSleep(ctx context.Context, keepalive *time.Ticker) bool {
	select {
	case <-ctx.Done():
		return false
	case <-keepalive.C:
		return true
	case <-time.After(runLogStreamProbeEvery):
		return true
	}
}

// latestJobPodName finds the newest pod of the run's Job (the
// run id IS the Job name), the same newest-by-start-time rule
// classifyJobExit uses for failure classification.
func (h *Handler) latestJobPodName(ctx context.Context, jobName string) string {
	if h.kube == nil {
		return ""
	}
	pods, err := h.kube.CoreV1().Pods(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: "job-name=" + jobName,
	})
	if err != nil || len(pods.Items) == 0 {
		return ""
	}
	latest := ""
	var latestStart time.Time
	for i := range pods.Items {
		p := &pods.Items[i]
		if p.Status.StartTime == nil {
			continue
		}
		if latest == "" || p.Status.StartTime.After(latestStart) {
			latest = p.Name
			latestStart = p.Status.StartTime.Time
		}
	}
	return latest
}

// relayPodLogs streams one pod's follow log as SSE data events,
// one event per log line, with periodic keepalive comments.
// Always returns true after emitting the final end event (log
// EOF, deadline, or a client hang-up); false is returned only
// when the log request itself failed before streaming, so the
// caller re-probes for a newer pod.
func (h *Handler) relayPodLogs(
	ctx context.Context,
	w http.ResponseWriter,
	flusher http.Flusher,
	keepalive *time.Ticker,
	runID, podName string,
) bool {
	if h.kube == nil {
		return h.sseEndEvent(w, flusher, runID)
	}
	req := h.kube.CoreV1().Pods(h.cfg.TargetNamespace).GetLogs(podName, &corev1.PodLogOptions{
		Follow: true,
	})
	stream, err := req.Stream(ctx)
	if err != nil {
		return false
	}
	defer stream.Close()

	lines := make(chan string, 64)
	go func() {
		scanner := bufio.NewScanner(stream)
		// Runner log lines can be long (LLM payload summaries);
		// 1 MiB per line is far above any healthy line.
		scanner.Buffer(make([]byte, 64*1024), 1024*1024)
		for scanner.Scan() {
			select {
			case lines <- scanner.Text():
			case <-ctx.Done():
				close(lines)
				return
			}
		}
		close(lines)
	}()

	for {
		select {
		case line, ok := <-lines:
			if !ok {
				// EOF: the pod ended (or died). Hand off to
				// the artifact path with the fresh store
				// state; EventSource reconnects if the run
				// is still going.
				return h.sseEndEvent(w, flusher, runID)
			}
			if !sseEvent(w, flusher, "", line) {
				return true
			}
		case <-keepalive.C:
			if !sseKeepalive(w, flusher) {
				return true
			}
		case <-ctx.Done():
			h.sseEndEvent(w, flusher, runID)
			return true
		}
	}
}

// sseEndEvent emits the final `event: end` carrying the run's
// status read fresh from the store, so the client can fall back
// to the artifact logs (BOOP-137). Uses a fresh context: the
// stream's own context may already be expired at the deadline.
// Returns false when the client connection is already gone.
func (h *Handler) sseEndEvent(w http.ResponseWriter, flusher http.Flusher, runID string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), storeQueryTimeout)
	defer cancel()
	payload := map[string]string{"status": "unknown"}
	if run, err := h.store.GetRun(ctx, runID); err == nil {
		payload["status"] = string(run.Status)
		if run.FailureClass != "" {
			payload["failure_class"] = run.FailureClass
		}
	}
	raw, _ := json.Marshal(payload)
	return sseEvent(w, flusher, "end", string(raw))
}

// sseEvent writes one SSE frame and flushes it. An empty event
// name is a plain data frame. Returns false when the write
// failed — the client hung up.
func sseEvent(w io.Writer, flusher http.Flusher, event, data string) bool {
	if event != "" {
		if _, err := fmt.Fprintf(w, "event: %s\n", event); err != nil {
			return false
		}
	}
	if _, err := fmt.Fprintf(w, "data: %s\n\n", data); err != nil {
		return false
	}
	flusher.Flush()
	return true
}

// sseKeepalive writes an SSE comment line — ignored by
// EventSource, but it keeps intermediaries from closing an
// idle connection.
func sseKeepalive(w io.Writer, flusher http.Flusher) bool {
	_, err := io.WriteString(w, ": keepalive\n\n")
	if err != nil {
		return false
	}
	flusher.Flush()
	return true
}
