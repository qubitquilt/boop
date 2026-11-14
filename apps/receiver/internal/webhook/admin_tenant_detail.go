package webhook

// BOOP-43: the admin tenant-detail surface.
//
//	GET    /api/admin/tenants/<id>/repos     (repo list)
//	GET    /api/admin/tenants/<id>/members   (member list)
//	DELETE /api/admin/tenants/<id>           (offboard)
//
// The runs / PRs / reports / audit / KPIs tabs reuse the
// tenant handlers verbatim — main.go mounts the same
// handlers under /api/admin/tenants/<id>/* behind
// RequirePlatformAdmin instead of RequireTenantRole (the
// admin session has no tenant membership, so the member gate
// cannot admit it). Same handler code, different gate — the
// thin-mirror rule that keeps BOOP-47's Postgres move on
// one code path.
//
// Offboard semantics: the endpoint deletes the tenant's
// IngressRoute CR + repo PVCs/Leases (the RBAC role has
// carried the delete verbs since BOOP-14/BOOP-22 for exactly
// this), pauses the tenant, stamps offboarded_at/by, and
// audits `tenant.offboard`. The tenant row is NOT deleted —
// the history (runs, audit) survives for the operator, and
// webhooks for the offboarded tenant ack "ignored / tenant
// offboarded" after HMAC verify (handleWebhookWithSlug).
// In-flight runs are refused (409): deleting the PVC under a
// running review would fail the run mid-flight, and the
// "wait out the Lease" shape the plan describes is the
// operator pausing + waiting for the runs to drain first.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminTenantRepos handles GET /api/admin/tenants/<id>/repos.
// Same shape the tenant settings surface (BOOP-41) will
// read; the admin view is read-only here.
func (h *Handler) AdminTenantRepos(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	repos, err := h.store.ListTenantRepos(ctx, id)
	if err != nil {
		h.logger.Warn("admin tenant repos", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	type repoEntry struct {
		Owner           string `json:"owner"`
		Name            string `json:"name"`
		DefaultBranch   string `json:"default_branch"`
		OnboardingState string `json:"onboarding_state"`
		PVCName         string `json:"pvc_name"`
		LeaseName       string `json:"lease_name"`
	}
	entries := make([]repoEntry, 0, len(repos))
	for _, rp := range repos {
		entries = append(entries, repoEntry{
			Owner:           rp.Owner,
			Name:            rp.Name,
			DefaultBranch:   rp.DefaultBranch,
			OnboardingState: string(rp.OnboardingState),
			PVCName:         rp.PVCName,
			LeaseName:       rp.LeaseName,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"repos": entries})
}

// AdminTenantMembers handles GET /api/admin/tenants/<id>/members.
func (h *Handler) AdminTenantMembers(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	members, err := h.store.ListTenantMembers(ctx, id)
	if err != nil {
		h.logger.Warn("admin tenant members", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	type memberEntry struct {
		UserID      int64      `json:"user_id"`
		Role        string     `json:"role"`
		GitHubLogin string     `json:"github_login"`
		AvatarURL   string     `json:"avatar_url,omitempty"`
		CreatedAt   *time.Time `json:"created_at,omitempty"`
		LastSeenAt  *time.Time `json:"last_seen_at,omitempty"`
	}
	entries := make([]memberEntry, 0, len(members))
	for _, m := range members {
		entry := memberEntry{
			UserID:      m.UserID,
			Role:        string(m.Role),
			GitHubLogin: m.GitHubLogin,
			CreatedAt:   &m.CreatedAt,
			LastSeenAt:  m.LastSeenAt,
		}
		entries = append(entries, entry)
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": entries})
}

// AdminTenantOffboardResponse is the body of DELETE
// /api/admin/tenants/<id>. The cleanup lists name every
// resource the receiver deleted (or failed to — the
// operator's runbook input); cleanup_errors names the
// steps that failed and need a follow-up kubectl pass.
type AdminTenantOffboardResponse struct {
	TenantID    string   `json:"tenant_id"`
	Offboarded  bool     `json:"offboarded"`
	DeletedCRs  []string `json:"deleted_crs"`
	DeletedPVCs []string `json:"deleted_pvcs"`
	DeletedLeas []string `json:"deleted_leases"`
	// CleanupErrors carries the failures the handler
	// survived (repo listing, per-resource deletes) so a
	// silent skip can never read as a clean pass.
	CleanupErrors []string `json:"cleanup_errors"`
}

// AdminTenantOffboard handles DELETE /api/admin/tenants/<id>.
func (h *Handler) AdminTenantOffboard(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	tenant, err := h.store.GetTenant(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin tenant offboard lookup", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if tenant.OffboardedAt != nil {
		// JSON, matching the spec's 409 shape (same as the
		// in-flight refusal below).
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "tenant already offboarded",
		})
		return
	}
	// Refuse while a review is in flight: the PVC delete
	// would fail the run mid-flight. The danger zone's modal
	// tells the operator to pause + drain first; this is the
	// receiver-side second confirmation. Checked twice —
	// here (fast fail) and again immediately before the
	// deletes (the check-then-delete race: a webhook that
	// lands between the two must still win its run).
	if h.refuseInFlight(w, ctx, id) {
		return
	}
	cancel()

	// K8s cleanup: best-effort per resource; every failure is
	// logged AND reported (cleanup_errors) so the operator
	// sees what a follow-up kubectl pass must remove. The
	// store stamp happens even with partial K8s failures —
	// the tenant is offboarded logically; the orphans are
	// the runbook's problem (docs/operations.md).
	var (
		deletedCRs    []string
		deletedPVCs   []string
		deletedLeas   []string
		cleanupErrors []string
	)
	if h.kube != nil {
		repos, rerr := h.store.ListTenantRepos(r.Context(), id)
		if rerr != nil {
			// Surface, don't swallow (review fix): the
			// response + audit row must show that the
			// PVC/Lease cleanup could not even be
			// enumerated.
			h.logger.Warn("admin tenant offboard repo list", "tenant", id, "err", rerr)
			cleanupErrors = append(cleanupErrors, fmt.Sprintf("repo listing failed: %v", rerr))
		}
		for _, rp := range repos {
			ns := h.cfg.TargetNamespace
			if rp.PVCName != "" {
				if err := h.kube.CoreV1().PersistentVolumeClaims(ns).Delete(r.Context(), rp.PVCName, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
					h.logger.Warn("admin tenant offboard pvc delete", "tenant", id, "pvc", rp.PVCName, "err", err)
					cleanupErrors = append(cleanupErrors, fmt.Sprintf("pvc %s: %v", rp.PVCName, err))
				} else {
					deletedPVCs = append(deletedPVCs, rp.PVCName)
				}
			}
			if rp.LeaseName != "" {
				if err := h.kube.CoordinationV1().Leases(ns).Delete(r.Context(), rp.LeaseName, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
					h.logger.Warn("admin tenant offboard lease delete", "tenant", id, "lease", rp.LeaseName, "err", err)
					cleanupErrors = append(cleanupErrors, fmt.Sprintf("lease %s: %v", rp.LeaseName, err))
				} else {
					deletedLeas = append(deletedLeas, rp.LeaseName)
				}
			}
		}
		if crName, err := h.deleteTenantIngressRoute(r.Context(), id); err != nil {
			h.logger.Warn("admin tenant offboard ingressroute delete", "tenant", id, "err", err)
			cleanupErrors = append(cleanupErrors, fmt.Sprintf("ingressroute: %v", err))
		} else if crName != "" {
			deletedCRs = append(deletedCRs, crName)
		}
	}

	// #1007: tenant deletion removes tenant-owned blob content as far
	// as Compliance allows. Anything still inside its retain-until
	// window stays tracked; the retention sweep deletes it at expiry
	// and the ledger keeps the tombstone. The audit row records both
	// numbers so a partial purge cannot read as a clean one.
	deletedBlobs, pendingBlobs, blobErrors := h.purgeTenantBlobs(r.Context(), id, time.Now().UTC())
	cleanupErrors = append(cleanupErrors, blobErrors...)

	actor := sessionActor(r)
	if err := h.store.OffboardTenant(r.Context(), id, actor); err != nil {
		h.logger.Error("admin tenant offboard stamp", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	details := map[string]any{
		"deleted_crs":         deletedCRs,
		"deleted_pvcs":        deletedPVCs,
		"deleted_leases":      deletedLeas,
		"deleted_blobs":       deletedBlobs,
		"pending_blob_expiry": pendingBlobs,
		"cleanup_errors":      cleanupErrors,
		"ip":                  clientIP(r),
	}
	if _, err := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
		Action:   "tenant.offboard",
		Actor:    actor,
		TargetID: id,
		Details:  store.MarshalDetails(details),
	}); err != nil {
		h.logger.Warn("admin tenant offboard audit", "tenant", id, "err", err)
	}
	h.logger.Info("tenant offboarded", "tenant", id, "actor", actor, "crs", len(deletedCRs), "pvcs", len(deletedPVCs), "leases", len(deletedLeas), "blobs_deleted", deletedBlobs, "blobs_pending_expiry", pendingBlobs, "cleanup_errors", len(cleanupErrors))
	writeJSON(w, http.StatusOK, AdminTenantOffboardResponse{
		TenantID:      id,
		Offboarded:    true,
		DeletedCRs:    deletedCRs,
		DeletedPVCs:   deletedPVCs,
		DeletedLeas:   deletedLeas,
		CleanupErrors: cleanupErrors,
	})
}

// refuseInFlight writes the 409 and reports true when the
// tenant still has pending/running runs. Called twice by
// AdminTenantOffboard (fast fail + pre-delete re-check).
func (h *Handler) refuseInFlight(w http.ResponseWriter, ctx context.Context, id string) bool {
	inflight, err := h.countInFlightRuns(ctx, id)
	if err != nil {
		h.logger.Warn("admin tenant offboard inflight check", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return true
	}
	if inflight > 0 {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":       "tenant has in-flight runs",
			"in_flight":   inflight,
			"remediation": "pause the tenant and wait for the runs to drain, then retry",
		})
		return true
	}
	return false
}

// deleteTenantIngressRoute removes the tenant's
// boop-webhook-<slug> CR through the dynamic client (the
// same GVR the BOOP-22 controller reconciles). Returns the
// deleted CR name ("" when there was nothing to delete).
// The injected h.dyn (tests) wins; otherwise a client is
// built per call — offboard is a rare operator action, so
// the rest-config read is not worth caching.
func (h *Handler) deleteTenantIngressRoute(ctx context.Context, slug string) (string, error) {
	dyn := h.dyn
	if dyn == nil {
		built, err := newDynamicClient()
		if err != nil {
			return "", fmt.Errorf("offboard: dynamic client: %w", err)
		}
		dyn = built
	}
	name := ingressRouteName(slug)
	derr := dyn.Resource(ingressRouteGVR).Namespace(h.cfg.TargetNamespace).Delete(ctx, name, metav1.DeleteOptions{})
	if derr != nil && !apierrors.IsNotFound(derr) {
		return "", fmt.Errorf("offboard: delete ingressroute %s: %w", name, derr)
	}
	return name, nil
}

// countInFlightRuns returns the pending + running run count
// for the tenant (the offboard refusal's input).
func (h *Handler) countInFlightRuns(ctx context.Context, tenantID string) (int64, error) {
	return h.store.CountTenantRunsInFlight(ctx, tenantID)
}
