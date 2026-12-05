package webhook

// BOOP-1370: the tier PATCH response is the generated TierPacketQuota
// schema, not the store struct. The handler projects the store row
// onto the generated type, so a store field rename cannot ship as a
// silent wire change. This test decodes the body into that type: if
// the handler ever marshals the store value again, a renamed store
// field empties the decoded field and the test fails.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
)

func TestAdminPatchTier_ResponseIsTheGeneratedSchema(t *testing.T) {
	h := newTestHandlerWithStore(t)
	req := httptest.NewRequest(http.MethodPatch, "/api/admin/tiers/solo",
		strings.NewReader(`{"max_packets_per_review": 4}`))
	req.SetPathValue("tier", "solo")
	rec := httptest.NewRecorder()

	h.AdminPatchTier(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var got openapi.TierPacketQuota
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("the body does not decode as TierPacketQuota: %v", err)
	}
	if got.Tier != openapi.TierPacketQuotaTierSolo {
		t.Errorf("tier = %q, want %q", got.Tier, openapi.TierPacketQuotaTierSolo)
	}
	if got.MaxPacketsPerReview != 4 {
		t.Errorf("max_packets_per_review = %d, want 4", got.MaxPacketsPerReview)
	}
	if strings.TrimSpace(got.Description) == "" {
		t.Error("description is empty; the store row's description did not reach the wire key")
	}
}
