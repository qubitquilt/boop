package webhook

// BOOP-575 (#1085): the push trigger.
//
// A push to the repository's base branch dispatches one learning
// run for the push's head commit (trust envelope decision 2 in
// docs/references/2026-12-24-learning-trust-envelope.md). Every
// other push — a non-base branch, a tag, a branch deletion — is
// acknowledged and ignored. The dispatch executor that stands up
// the learning Job lives in learning_dispatch.go.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/go-github/v68/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// pushMeta is the slice of a GitHub `push` webhook payload the
// receiver reads at ingress (BOOP-575, #1085).
type pushMeta struct {
	Ref           string
	Before        string
	After         string
	Owner         string
	Repo          string
	DefaultBranch string
	HeadCommitID  string
	HeadCommitMsg string
	Deleted       bool
	SenderLogin   string
}

func parsePush(body []byte) (pushMeta, error) {
	var out pushMeta
	event, err := github.ParseWebHook(eventPush, body)
	if err != nil {
		return out, fmt.Errorf("parse webhook: %w", err)
	}
	pe, ok := event.(*github.PushEvent)
	if !ok || pe.Repo == nil || pe.Repo.Owner == nil || pe.Repo.Owner.Login == nil || pe.Repo.Name == nil {
		return out, errors.New("malformed push event")
	}
	out.Owner = *pe.Repo.Owner.Login
	out.Repo = *pe.Repo.Name
	out.Ref = pe.GetRef()
	out.Before = pe.GetBefore()
	out.After = pe.GetAfter()
	out.DefaultBranch = pe.Repo.GetDefaultBranch()
	if pe.Deleted != nil {
		out.Deleted = *pe.Deleted
	}
	if pe.HeadCommit != nil {
		out.HeadCommitID = pe.HeadCommit.GetID()
		out.HeadCommitMsg = pe.HeadCommit.GetMessage()
	}
	if pe.Sender != nil && pe.Sender.Login != nil {
		out.SenderLogin = *pe.Sender.Login
	}
	return out, nil
}

// isZeroSHA reports whether sha is the all-zeroes sentinel a
// deletion push carries as its head.
func isZeroSHA(sha string) bool {
	return strings.Trim(sha, "0") == "" && sha != ""
}

// handlePush serves GitHub `push` deliveries (BOOP-575, #1085). One
// learning run per push to the base branch, on the push's head
// commit; merge commits learn through their linked pull request via
// the edge graph the executor reads.
func (h *Handler) handlePush(ctx context.Context, w http.ResponseWriter, delivery string, installationID int64, tenantID string, body []byte) {
	push, err := parsePush(body)
	if err != nil {
		h.logger.Warn("parse push", "delivery", delivery, "err", err)
		http.Error(w, "parse push", http.StatusBadRequest)
		return
	}
	coord := fmt.Sprintf("%s/%s@%s", push.Owner, push.Repo, push.After)
	if reason, paused := h.pausedReason(ctx, delivery, installationID, tenantID); paused {
		h.writePausedAck(w, delivery, reason)
		return
	}
	if push.Deleted || isZeroSHA(push.After) {
		h.logger.Info("push ignored: branch deletion",
			"delivery", delivery, "tenant", tenantID, "ref", push.Ref)
		writeAck(w, "ignored", fmt.Sprintf("push on %s is a deletion; nothing to learn", push.Ref), delivery)
		return
	}
	branch, ok := strings.CutPrefix(push.Ref, "refs/heads/")
	if !ok {
		h.logger.Info("push ignored: not a branch push",
			"delivery", delivery, "tenant", tenantID, "ref", push.Ref)
		writeAck(w, "ignored", fmt.Sprintf("push ref %q is not a branch", push.Ref), delivery)
		return
	}
	if strings.TrimSpace(push.DefaultBranch) == "" {
		// Fail closed: without the payload's default branch the
		// receiver cannot tell a base-branch push from any other,
		// and guessing would dispatch learning runs for every
		// branch in the repository.
		h.logger.Warn("push ignored: payload names no default branch",
			"delivery", delivery, "tenant", tenantID, "repo", push.Repo)
		writeAck(w, "ignored", "push payload names no default branch", delivery)
		return
	}
	if branch != push.DefaultBranch {
		h.logger.Info("push ignored: not the base branch",
			"delivery", delivery, "tenant", tenantID, "ref", push.Ref, "default_branch", push.DefaultBranch)
		writeAck(w, "ignored", fmt.Sprintf("push on %s is not the base branch %s", branch, push.DefaultBranch), delivery)
		return
	}
	profileName, enabled, err := h.resolveRoutingProfile(ctx, tenantID, eventPush)
	if err != nil {
		h.logger.Error("resolve routing rule", "delivery", delivery, "tenant", tenantID, "event", eventPush, "err", err)
		http.Error(w, "resolve routing rule failed", http.StatusInternalServerError)
		return
	}
	if !enabled {
		h.logger.Info("routing rule disabled",
			"delivery", delivery, "tenant", tenantID, "event", eventPush,
			"commit", coord)
		writeAck(w, "routing_disabled", fmt.Sprintf("refused: routing rule for event %q is disabled", eventPush), delivery)
		return
	}
	intent := DispatchIntent{
		CallerProfile:  "webhook",
		TenantID:       tenantID,
		InstallationID: installationID,
		Owner:          push.Owner,
		Repo:           push.Repo,
		AnchorType:     string(store.AnchorTypeBranch),
		AnchorRef:      push.Ref,
		Facet:          profileName,
		Workflow:       profileName,
		HeadSHA:        push.After,
		BaseRef:        push.DefaultBranch,
		Payload: map[string]any{
			"commit_sha":      push.After,
			"commit_ref":      store.FormatCommitRef(push.Owner, push.Repo, push.After),
			"before":          push.Before,
			"ref":             push.Ref,
			"default_branch":  push.DefaultBranch,
			"head_commit_msg": firstLine(push.HeadCommitMsg),
			"pusher":          push.SenderLogin,
		},
	}
	if h.workflowDispatcher != nil {
		wfID, err := h.workflowDispatcher.EnqueueDispatch(ctx, intent)
		if err != nil {
			h.logger.Error("enqueue learning workflow failed",
				"delivery", delivery, "tenant", tenantID, "commit", coord, "err", err)
			http.Error(w, "enqueue learning workflow failed", http.StatusInternalServerError)
			return
		}
		h.logger.Info("learning workflow enqueued",
			"delivery", delivery, "tenant", tenantID, "commit", coord,
			"profile", profileName, "workflow_id", wfID)
		writeAck(w, "enqueued", fmt.Sprintf("learning workflow %s enqueued for %s", wfID, coord), delivery)
		return
	}
	h.logger.Info("learning push recorded (durable dispatcher not configured)",
		"delivery", delivery, "tenant", tenantID, "commit", coord, "profile", profileName)
	writeAck(w, "accepted", fmt.Sprintf("push recorded for profile %q (%s)", profileName, coord), delivery)
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return strings.TrimSpace(s[:i])
	}
	return strings.TrimSpace(s)
}
