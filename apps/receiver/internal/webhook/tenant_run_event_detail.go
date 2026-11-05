package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	tenantDetailObjectLimit = 512 << 10
	tenantDetailFieldLimit  = 16 << 10
)

type spanReference struct{ kind, filename, scope, stage string }

// selectSpanReference requires stable span identity and one exact reference.
// References on different transitions must agree; no timestamp guessing.
func selectSpanReference(events []store.RunSpanTransition) (spanReference, openapi.TenantRunEventDetailState, bool) {
	if len(events) == 0 {
		return spanReference{}, openapi.Unavailable, false
	}
	first := events[0]
	latest := first
	var ref spanReference
	hasRef := false
	for _, e := range events {
		if e.SpanID != first.SpanID || e.Kind != first.Kind || e.Scope != first.Scope || e.Stage != first.Stage || e.Sequence <= 0 {
			return spanReference{}, openapi.Withheld, true
		}
		if e.Sequence > latest.Sequence {
			latest = e
		}
		if (e.ArtifactKind == nil) != (e.ArtifactFilename == nil) {
			return spanReference{}, openapi.Withheld, true
		}
		if e.ArtifactKind == nil {
			continue
		}
		candidate := spanReference{*e.ArtifactKind, *e.ArtifactFilename, e.Scope, e.Stage}
		if !safeEventIdentifier(candidate.filename, eventFilename, 128) ||
			(e.Kind != "model_call" || candidate.kind != "response") && (e.Kind != "tool_call" || candidate.kind != "tool_invocation") {
			return spanReference{}, openapi.Withheld, true
		}
		if hasRef && candidate != ref {
			return spanReference{}, openapi.Withheld, true
		}
		ref, hasRef = candidate, true
	}
	if hasRef {
		return ref, openapi.Available, true
	}
	if latest.Status == "running" || latest.Status == "retrying" {
		return spanReference{}, openapi.Pending, true
	}
	return spanReference{}, openapi.Unavailable, true
}

func (h *Handler) TenantRunEventDetail(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID, runID, spanID := r.PathValue("id"), r.PathValue("runID"), r.PathValue("spanID")
	if tenantID == "" || runID == "" || !safeEventIdentifier(spanID, eventIdentifier, 128) {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant event detail run lookup failed")
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	detail := openapi.TenantRunEventDetail{SpanId: spanID, State: openapi.Unavailable}
	write := func() { w.Header().Set("Cache-Control", "no-store"); writeJSON(w, http.StatusOK, detail) }
	events, err := h.store.ListRunSpanTransitions(ctx, runID, spanID)
	if errors.Is(err, store.ErrRunSpanTooLarge) {
		detail.State = openapi.Withheld
		write()
		return
	}
	if err != nil {
		h.logger.Warn("tenant event detail lookup failed")
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	ref, state, found := selectSpanReference(events)
	if !found {
		http.Error(w, "span not found", http.StatusNotFound)
		return
	}
	detail.State = state
	if state != openapi.Available {
		write()
		return
	}
	rows, err := h.store.FindRunEventArtifacts(ctx, runID, ref.kind, ref.filename, ref.scope, ref.stage)
	if err != nil {
		h.logger.Warn("tenant event detail artifact lookup failed")
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if len(rows) == 0 {
		// The uploader may still be indexing a live span. A terminal span with
		// no matching row is historical/missing, not permanently pending.
		latest := events[0]
		for _, e := range events {
			if e.Sequence > latest.Sequence {
				latest = e
			}
		}
		if latest.Status == "running" || latest.Status == "retrying" {
			detail.State = openapi.Pending
		} else {
			detail.State = openapi.Unavailable
		}
		write()
		return
	}
	if len(rows) != 1 {
		detail.State = openapi.Withheld
		write()
		return
	}
	artifact := rows[0]
	if !artifact.Uploaded {
		detail.State = openapi.Pending
		write()
		return
	}
	if artifact.SizeBytes < 0 || artifact.SizeBytes > tenantDetailObjectLimit {
		detail.State, detail.Truncated = openapi.Withheld, true
		write()
		return
	}
	if !h.artifactsClient.Configured() {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	reader, size, exists, err := h.artifactsClient.DownloadObject(ctx, artifact.S3Key)
	if err != nil {
		h.logger.Warn("tenant event detail object open failed")
		http.Error(w, "artifact read failed", http.StatusInternalServerError)
		return
	}
	if !exists {
		detail.State = openapi.Unavailable
		write()
		return
	}
	defer reader.Close()
	if size < 0 || size > tenantDetailObjectLimit {
		detail.State, detail.Truncated = openapi.Withheld, true
		write()
		return
	}
	body, err := io.ReadAll(io.LimitReader(reader, tenantDetailObjectLimit+1))
	if err != nil {
		h.logger.Warn("tenant event detail object read failed")
		http.Error(w, "artifact read failed", http.StatusInternalServerError)
		return
	}
	if len(body) > tenantDetailObjectLimit {
		detail.State, detail.Truncated = openapi.Withheld, true
		write()
		return
	}
	detail = projectTenantSpanDetail(spanID, ref.kind, body)
	write()
}

// decodeUniqueJSON rejects duplicate keys at every depth, including ignored
// fields. Ambiguous JSON must not make an allowlist select the wrong value.
func decodeUniqueJSON(data []byte) (any, error) {
	if !utf8.Valid(data) {
		return nil, errors.New("invalid JSON")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	v, err := readUniqueValue(d, 0)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errors.New("trailing JSON")
	}
	return v, nil
}

func readUniqueValue(d *json.Decoder, depth int) (any, error) {
	if depth > 32 {
		return nil, errors.New("JSON nesting limit")
	}
	token, err := d.Token()
	if err != nil {
		return nil, err
	}
	delim, isDelim := token.(json.Delim)
	if !isDelim {
		return token, nil
	}
	switch delim {
	case '{':
		m := map[string]any{}
		for d.More() {
			key, err := d.Token()
			if err != nil {
				return nil, err
			}
			name, ok := key.(string)
			if !ok {
				return nil, errors.New("invalid key")
			}
			if _, exists := m[name]; exists {
				return nil, errors.New("duplicate key")
			}
			value, err := readUniqueValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			m[name] = value
		}
		end, err := d.Token()
		if err != nil || end != json.Delim('}') {
			return nil, errors.New("invalid object")
		}
		return m, nil
	case '[':
		var a []any
		for d.More() {
			value, err := readUniqueValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			a = append(a, value)
		}
		end, err := d.Token()
		if err != nil || end != json.Delim(']') {
			return nil, errors.New("invalid array")
		}
		return a, nil
	default:
		return nil, errors.New("invalid JSON")
	}
}

// nestedSensitive inspects decoded args recursively, including key names and
// escaped values, before rendering. A single suspicious value withholds input.
func nestedSensitive(v any) bool {
	switch x := v.(type) {
	case string:
		return tenantTextSensitive(x)
	case []any:
		for _, child := range x {
			if nestedSensitive(child) {
				return true
			}
		}
	case map[string]any:
		for key, child := range x {
			if tenantCredentialKey.MatchString(key) || tenantTextSensitive(key) || nestedSensitive(child) {
				return true
			}
		}
	}
	return false
}

func projectTenantSpanDetail(spanID, kind string, body []byte) openapi.TenantRunEventDetail {
	out := openapi.TenantRunEventDetail{SpanId: spanID, State: openapi.Withheld}
	if len(body) > tenantDetailObjectLimit {
		out.Truncated = true
		return out
	}
	value, err := decodeUniqueJSON(body)
	if err != nil {
		return out
	}
	root, ok := value.(map[string]any)
	if !ok {
		return out
	}
	var input, output, message, reasoning *string
	if kind == "response" {
		response, ok := root["response"].(map[string]any)
		if !ok {
			return out
		}
		if v, exists := response["text"]; exists && v != nil {
			text, ok := v.(string)
			if !ok {
				return out
			}
			message = &text
		}
		if v, exists := response["reasoning"]; exists && v != nil {
			switch data := v.(type) {
			case string:
				reasoning = &data
			case []any:
				parts := make([]string, 0, len(data))
				for _, part := range data {
					text, ok := part.(string)
					if !ok {
						return out
					}
					parts = append(parts, text)
				}
				text := strings.Join(parts, "")
				reasoning = &text
			default:
				return out
			}
		}
		if flag, exists := response["reasoning_truncated"]; exists {
			b, ok := flag.(bool)
			if !ok {
				return out
			}
			out.Truncated = b
		}
		if _, hasError := response["error"]; hasError {
			message = nil
			reasoning = nil
			out.Redacted = true
		}
	} else if kind == "tool_invocation" {
		if args, exists := root["args"]; exists && args != nil {
			if nestedSensitive(args) {
				out.Redacted = true
			} else {
				b, err := json.Marshal(args)
				if err != nil {
					return out
				}
				text := string(b)
				input = &text
			}
		}
		var parts []string
		for _, key := range []string{"stdout", "stderr"} {
			if value, exists := root[key]; exists && value != nil {
				text, ok := value.(string)
				if !ok {
					return out
				}
				parts = append(parts, strings.ToUpper(key)+":\n"+text)
			}
		}
		if value, exists := root["exit_code"]; exists && value != nil {
			n, ok := value.(json.Number)
			if !ok {
				return out
			}
			code, err := n.Int64()
			if err != nil {
				return out
			}
			parts = append(parts, fmt.Sprintf("Exit code: %d", code))
		}
		for _, key := range []string{"stdout_truncated", "stderr_truncated"} {
			if v, exists := root[key]; exists {
				b, ok := v.(bool)
				if !ok {
					return out
				}
				out.Truncated = out.Truncated || b
			}
		}
		if len(parts) > 0 {
			text := strings.Join(parts, "\n")
			output = &text
		}
	} else {
		return out
	}
	// Detect all text before truncating so a secret after the visible limit
	// cannot turn a prefix of a sensitive field into a success.
	out.Input = screenDetailField(input, &out)
	out.Output = screenDetailField(output, &out)
	out.Message = screenDetailField(message, &out)
	out.Reasoning = screenDetailField(reasoning, &out)
	if out.Redacted && out.Input == nil && out.Output == nil && out.Message == nil && out.Reasoning == nil {
		return out
	}
	if out.Input == nil && out.Output == nil && out.Message == nil && out.Reasoning == nil {
		out.State = openapi.Unavailable
		return out
	}
	out.State = openapi.Available
	return out
}

func screenDetailField(field *string, out *openapi.TenantRunEventDetail) *string {
	if field == nil {
		return nil
	}
	if tenantTextSensitive(*field) {
		out.Redacted = true
		return nil
	}
	text := *field
	if len(text) > tenantDetailFieldLimit {
		text = text[:tenantDetailFieldLimit]
		for !utf8.ValidString(text) {
			text = text[:len(text)-1]
		}
		out.Truncated = true
	}
	return &text
}
