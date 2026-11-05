package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	runEventsBodyLimit  = 64 << 10
	runEventsBatchLimit = 100
	runEventsPageLimit  = 200
)

var (
	eventIdentifier      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]*$`)
	eventModelIdentifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+-]*$`)
	eventFilename        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
)

type runEventsRequest struct {
	Events []store.RunEventInput `json:"events"`
}

func safeEventIdentifier(value string, pattern *regexp.Regexp, max int) bool {
	return len(value) > 0 && len(value) <= max && pattern.MatchString(value) && !strings.Contains(value, "..")
}

func validateRunEvent(e store.RunEventInput) bool {
	if !safeEventIdentifier(e.EventID, eventIdentifier, 128) ||
		!safeEventIdentifier(e.SpanID, eventIdentifier, 128) ||
		(e.Scope != "" && !safeEventIdentifier(e.Scope, eventIdentifier, 128)) ||
		!safeEventIdentifier(e.Stage, eventIdentifier, 128) ||
		!safeEventIdentifier(e.Name, eventIdentifier, 128) {
		return false
	}
	if e.ParentSpanID != nil && !safeEventIdentifier(*e.ParentSpanID, eventIdentifier, 128) {
		return false
	}
	switch e.Kind {
	case "stage", "expert", "model_call", "tool_call":
	default:
		return false
	}
	switch e.Status {
	case "running", "passed", "failed", "retrying", "unknown":
	default:
		return false
	}
	if e.Model != nil && (!safeEventIdentifier(*e.Model, eventModelIdentifier, 200) || strings.Contains(*e.Model, "//")) {
		return false
	}
	if (e.ArtifactKind == nil) != (e.ArtifactFilename == nil) {
		return false
	}
	if e.ArtifactKind != nil && (validateArtifactKind(*e.ArtifactKind) != nil ||
		!safeEventIdentifier(*e.ArtifactFilename, eventFilename, 128)) {
		return false
	}
	if e.InputTokens != nil && *e.InputTokens < 0 || e.OutputTokens != nil && *e.OutputTokens < 0 ||
		e.DurationMS != nil && *e.DurationMS < 0 ||
		e.CostUSD != nil && (*e.CostUSD < 0 || math.IsNaN(*e.CostUSD) || math.IsInf(*e.CostUSD, 0)) {
		return false
	}
	return true
}

func decodeRunEvents(r io.Reader) ([]store.RunEventInput, error) {
	decoder := json.NewDecoder(r)
	var raw json.RawMessage
	if err := decoder.Decode(&raw); err != nil {
		return nil, err
	}
	// Reject trailing JSON and force the size-limited reader to consume the
	// whole body, including whitespace after the document.
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("trailing data")
	}
	if err := validateRunEventKeys(raw); err != nil {
		return nil, err
	}
	var body runEventsRequest
	strict := json.NewDecoder(bytes.NewReader(raw))
	strict.DisallowUnknownFields()
	if err := strict.Decode(&body); err != nil {
		return nil, err
	}
	if len(body.Events) == 0 || len(body.Events) > runEventsBatchLimit {
		return nil, errors.New("invalid batch size")
	}
	for _, event := range body.Events {
		if !validateRunEvent(event) {
			return nil, errors.New("invalid event metadata")
		}
	}
	return body.Events, nil
}

// RecordRunEvents accepts metadata only. Artifact references are not URLs and
// grant no authority to read the referenced artifacts.
func (h *Handler) RecordRunEvents(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	events, err := decodeRunEvents(http.MaxBytesReader(w, r.Body, runEventsBodyLimit))
	if err != nil {
		var sizeErr *http.MaxBytesError
		if errors.As(err, &sizeErr) {
			http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "invalid event batch", http.StatusBadRequest)
		}
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.store.AppendRunEvents(ctx, id, events); err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownRun):
			http.Error(w, "unknown run", http.StatusNotFound)
		case errors.Is(err, store.ErrRunEventConflict):
			http.Error(w, "event id conflict", http.StatusConflict)
		default:
			h.logger.Warn("record run events", "run", id, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func parseRunEventPage(r *http.Request) (int64, int, error) {
	query := r.URL.Query()
	after, limit := int64(0), 50
	if values, ok := query["after"]; ok {
		if len(values) != 1 {
			return 0, 0, errors.New("invalid after")
		}
		v, err := strconv.ParseInt(values[0], 10, 64)
		if err != nil || v < 0 {
			return 0, 0, errors.New("invalid after")
		}
		after = v
	}
	if values, ok := query["limit"]; ok {
		if len(values) != 1 {
			return 0, 0, errors.New("invalid limit")
		}
		v, err := strconv.Atoi(values[0])
		if err != nil || v < 1 || v > runEventsPageLimit {
			return 0, 0, errors.New("invalid limit")
		}
		limit = v
	}
	return after, limit, nil
}

func (h *Handler) AdminRunEvents(w http.ResponseWriter, r *http.Request) {
	h.runEvents(w, r, r.PathValue("id"), "")
}

func (h *Handler) TenantRunEvents(w http.ResponseWriter, r *http.Request) {
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	h.runEvents(w, r, r.PathValue("runID"), tenantID)
}

func (h *Handler) runEvents(w http.ResponseWriter, r *http.Request, runID, tenantID string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if tenantID != "" {
		if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
			h.runEventsReadError(w, runID, err)
			return
		}
	}
	after, limit, err := parseRunEventPage(r)
	if err != nil {
		http.Error(w, "invalid pagination", http.StatusBadRequest)
		return
	}
	page, err := h.store.ListRunEvents(ctx, runID, after, limit)
	if err != nil {
		h.runEventsReadError(w, runID, err)
		return
	}
	if tenantID != "" {
		writeJSON(w, http.StatusOK, tenantRunEventPage(page))
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func tenantRunEventPage(page store.RunEventPage) openapi.TenantRunEventPage {
	out := openapi.TenantRunEventPage{RunId: page.RunID, NextCursor: page.NextCursor, HasMore: page.HasMore, Events: make([]openapi.TenantRunEvent, 0, len(page.Events))}
	for _, e := range page.Events {
		out.Events = append(out.Events, openapi.TenantRunEvent{
			EventId: e.EventID, SpanId: e.SpanID, ParentSpanId: e.ParentSpanID,
			Kind: openapi.TenantRunEventKind(e.Kind), Status: openapi.TenantRunEventStatus(e.Status),
			Scope: e.Scope, Stage: e.Stage, Name: e.Name, Model: e.Model,
			InputTokens: e.InputTokens, OutputTokens: e.OutputTokens, CostUsd: e.CostUSD,
			DurationMs: e.DurationMS, Sequence: e.Sequence, RecordedAt: e.RecordedAt,
		})
	}
	return out
}

func (h *Handler) runEventsReadError(w http.ResponseWriter, runID string, err error) {
	if errors.Is(err, store.ErrUnknownRun) {
		http.Error(w, "unknown run", http.StatusNotFound)
		return
	}
	h.logger.Warn("list run events", "run", runID, "err", err)
	http.Error(w, "store error", http.StatusInternalServerError)
}
