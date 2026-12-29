package webhook

// BOOP-32: the platform-wide audit read.
//
//	GET /api/admin/audit
//
// Filters: actor (substring), action (exact), target_type
// (the action's first dotted segment — the vocabulary is
// ValidAuditTargetType's), target_id (exact), from, to,
// cursor, limit. Cursor-paginated (keyset), ordered
// occurred_at (created_at) desc.
import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminAuditResponse is the body of GET /api/admin/audit
// (BOOP-32). The store's projection carries target_type
// (the action's first dotted segment) so the admin UI can
// group without re-parsing the action.
type AdminAuditResponse = store.PlatformAuditPage

// AdminAudit serves GET /api/admin/audit (BOOP-32).
func (h *Handler) AdminAudit(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	f := store.ListAuditEventsFilter{
		Actor:    q.Get("actor"),
		Action:   q.Get("action"),
		TargetID: q.Get("target_id"),
	}
	if s := q.Get("from"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			writeListParamError(w, "from", "must be RFC3339")
			return
		}
		f.From = t
	}
	if s := q.Get("to"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			writeListParamError(w, "to", "must be RFC3339")
			return
		}
		f.To = t
	}
	limit := 50
	if s := q.Get("limit"); s != "" {
		parsed, err := strconv.Atoi(s)
		if err != nil {
			writeListParamError(w, "limit", "must be an integer")
			return
		}
		if parsed <= 0 || parsed > 500 {
			writeListParamError(w, "limit", "must be between 1 and 500")
			return
		}
		limit = parsed
	}
	targetType := q.Get("target_type")
	if targetType != "" && !store.ValidAuditTargetType(store.AuditTargetType(targetType)) {
		writeListParamError(w, "target_type", "must be one of: config, feedback, rerun, install, tenant, platform, provision")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	page, err := h.store.PlatformListAuditEvents(ctx, f, targetType, q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("admin audit", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, page)
}
