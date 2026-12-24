package webhook

// BOOP-575 (#1085): the push trigger and the learning dispatch
// executor.
//
// A push to the repository's base branch dispatches one learning
// run for the push's head commit (trust envelope decision 2 in
// docs/references/2026-12-24-learning-trust-envelope.md). Every
// other push — a non-base branch, a tag, a branch deletion — is
// acknowledged and ignored. The dispatch executor then stands up
// the learning Job with its context stamped into the environment
// from store rows (decision 5): the commit, the pull requests and
// tickets the edge graph links to it, the tenant's themes, the
// linked tickets' goals with their criteria, and the linked runs'
// verdicts. No runner-facing read endpoints exist for this data.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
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

// executeLearningDispatch is the dispatch executor's learning arm
// (BOOP-575, #1085): it stamps the head commit's context — built
// from store rows, never from the request body — into the learning
// Job's environment and submits the run.
func (h *Handler) executeLearningDispatch(ctx context.Context, intent DispatchIntent) (DispatchSubmission, error) {
	commitSHA, _ := intent.Payload["commit_sha"].(string)
	commitSHA = strings.TrimSpace(commitSHA)
	if commitSHA == "" {
		commitSHA = strings.TrimSpace(intent.HeadSHA)
	}
	if commitSHA == "" {
		return DispatchSubmission{}, fmt.Errorf("learning dispatch requires payload commit_sha or head_sha")
	}
	if h.store == nil {
		return DispatchSubmission{}, fmt.Errorf("data layer disabled: cannot build learning context")
	}
	baseRef := strings.TrimSpace(intent.BaseRef)
	if baseRef == "" {
		baseRef, _ = intent.Payload["default_branch"].(string)
		baseRef = strings.TrimSpace(baseRef)
	}
	branchRef := strings.TrimSpace(intent.AnchorRef)
	if branchRef == "" && baseRef != "" {
		branchRef = "refs/heads/" + baseRef
	}
	subject, _ := intent.Payload["head_commit_msg"].(string)
	contextJSON, err := h.buildLearningContextJSON(ctx, intent.TenantID, intent.Owner, intent.Repo, commitSHA, baseRef, branchRef, strings.TrimSpace(subject))
	if err != nil {
		return DispatchSubmission{}, err
	}
	submission, err := h.SubmitIntent(ctx, ReviewIntent{
		TenantID:            intent.TenantID,
		Owner:               intent.Owner,
		Repo:                intent.Repo,
		Profile:             store.ProfileLearning,
		AnchorType:          string(store.AnchorTypeBranch),
		AnchorRef:           branchRef,
		HeadSHA:             commitSHA,
		BaseRef:             baseRef,
		InstallationID:      intent.InstallationID,
		Attempt:             intent.attempt(),
		LearningContextJSON: contextJSON,
		DeliveryID:          intent.IdempotencyKey,
	})
	if err != nil {
		return DispatchSubmission{}, fmt.Errorf("submit learning job for commit %s: %w", commitSHA, err)
	}
	return DispatchSubmission{RunID: submission.JobName}, nil
}

// The learning context document stamped as BOOP_LEARNING_CONTEXT_JSON.
// The runner's learning input contract reads exactly this shape.
type learningContext struct {
	CommitSHA string `json:"commit_sha"`
	// CommitSubject is the head commit message's first line when
	// the dispatch payload carried one. Empty when unknown.
	CommitSubject string                  `json:"commit_subject,omitempty"`
	CommitRef     string                  `json:"commit_ref"`
	BaseRef       string                  `json:"base_ref"`
	BranchRef     string                  `json:"branch_ref"`
	PRs           []learningPRContext     `json:"pull_requests"`
	Tickets       []learningTicketContext `json:"tickets"`
	Themes        []learningThemeContext  `json:"themes"`
	Goals         []learningGoalContext   `json:"goals"`
	Verdicts      []learningVerdictCtx    `json:"verdicts"`
}

type learningPRContext struct {
	PRRef    string `json:"pr_ref"`
	PRNumber int    `json:"pr_number"`
}

type learningTicketContext struct {
	TicketID   string `json:"ticket_id"`
	ExternalID string `json:"external_id"`
	Title      string `json:"title"`
	ThemeID    string `json:"theme_id,omitempty"`
	GoalID     string `json:"goal_id,omitempty"`
}

type learningThemeContext struct {
	ThemeID     string `json:"theme_id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	State       string `json:"state"`
}

type learningGoalContext struct {
	GoalID   string                     `json:"goal_id"`
	Title    string                     `json:"title"`
	State    string                     `json:"state"`
	Criteria []learningCriterionContext `json:"criteria"`
}

type learningCriterionContext struct {
	Dimension string  `json:"dimension"`
	Question  string  `json:"question"`
	Threshold float64 `json:"threshold"`
}

type learningVerdictCtx struct {
	RunID                 string  `json:"run_id"`
	TicketCompletionScore float64 `json:"ticket_completion_score"`
	CodeCorrectnessScore  float64 `json:"code_correctness_score"`
}

// buildLearningContextJSON assembles the head commit's learning
// context from the store: commit -> pull requests -> tickets via
// the edge graph, each ticket's lineage verdicts, the tenant's
// themes (with states, so the runner enforces confirmed-only), and
// the linked tickets' goals with their criteria.
func (h *Handler) buildLearningContextJSON(ctx context.Context, tenantID, owner, repo, commitSHA, baseRef, branchRef, commitSubject string) (string, error) {
	doc := learningContext{
		CommitSHA:     commitSHA,
		CommitRef:     store.FormatCommitRef(owner, repo, commitSHA),
		BaseRef:       baseRef,
		BranchRef:     branchRef,
		CommitSubject: commitSubject,
		PRs:           []learningPRContext{},
		Tickets:       []learningTicketContext{},
		Themes:        []learningThemeContext{},
		Goals:         []learningGoalContext{},
		Verdicts:      []learningVerdictCtx{},
	}

	prEdges, err := h.store.ListEdgesTo(ctx, tenantID, store.EdgeNodeCommit, doc.CommitRef, store.EdgeKindPRHasCommit)
	if err != nil {
		return "", fmt.Errorf("load pull requests for commit %s: %w", doc.CommitRef, err)
	}
	seenPR := map[string]bool{}
	var prRefs []string
	for _, e := range prEdges {
		if e.FromType != store.EdgeNodePR || seenPR[e.FromRef] {
			continue
		}
		seenPR[e.FromRef] = true
		prRefs = append(prRefs, e.FromRef)
		doc.PRs = append(doc.PRs, learningPRContext{PRRef: e.FromRef, PRNumber: parsePRNumber(e.FromRef)})
	}

	seenTicket := map[string]bool{}
	var ticketIDs []string
	for _, prRef := range prRefs {
		ticketEdges, err := h.store.ListEdgesTo(ctx, tenantID, store.EdgeNodePR, prRef, store.EdgeKindTicketHasPR)
		if err != nil {
			return "", fmt.Errorf("load tickets for pull request %s: %w", prRef, err)
		}
		for _, e := range ticketEdges {
			if e.FromType != store.EdgeNodeTicket || seenTicket[e.FromRef] {
				continue
			}
			seenTicket[e.FromRef] = true
			ticketIDs = append(ticketIDs, e.FromRef)
		}
	}

	seenVerdictRun := map[string]bool{}
	goalIDs := map[string]bool{}
	for _, ticketID := range ticketIDs {
		ticket, err := h.store.GetTicket(ctx, tenantID, ticketID)
		if err != nil {
			if errors.Is(err, store.ErrTicketNotFound) {
				h.logger.Warn("learning context: edge names unknown ticket; skipping",
					"tenant", tenantID, "ticket_id", ticketID)
				continue
			}
			return "", fmt.Errorf("load ticket %s: %w", ticketID, err)
		}
		entry := learningTicketContext{
			TicketID:   ticket.ID,
			ExternalID: ticket.ExternalID,
			Title:      ticket.Title,
		}
		if ticket.ThemeID != nil {
			entry.ThemeID = *ticket.ThemeID
		}
		if ticket.GoalID != nil {
			entry.GoalID = *ticket.GoalID
			goalIDs[*ticket.GoalID] = true
		}
		doc.Tickets = append(doc.Tickets, entry)

		lineage, err := h.store.GetTicketLineage(ctx, tenantID, ticketID)
		if err != nil {
			return "", fmt.Errorf("load lineage for ticket %s: %w", ticketID, err)
		}
		for _, pr := range lineage.PRs {
			for _, run := range pr.Runs {
				if run.Verdict == nil || seenVerdictRun[run.RunID] {
					continue
				}
				seenVerdictRun[run.RunID] = true
				doc.Verdicts = append(doc.Verdicts, learningVerdictCtx{
					RunID:                 run.RunID,
					TicketCompletionScore: run.Verdict.TicketCompletionScore,
					CodeCorrectnessScore:  run.Verdict.CodeCorrectnessScore,
				})
			}
		}
	}

	themes, err := h.store.ListThemes(ctx, tenantID)
	if err != nil {
		return "", fmt.Errorf("load themes: %w", err)
	}
	for _, theme := range themes {
		doc.Themes = append(doc.Themes, learningThemeContext{
			ThemeID:     theme.ID,
			Title:       theme.Title,
			Description: theme.Description,
			State:       theme.State,
		})
	}

	for goalID := range goalIDs {
		goal, err := h.store.GetGoal(ctx, tenantID, goalID)
		if err != nil {
			if errors.Is(err, store.ErrUnknownGoal) {
				h.logger.Warn("learning context: ticket names unknown goal; skipping",
					"tenant", tenantID, "goal_id", goalID)
				continue
			}
			return "", fmt.Errorf("load goal %s: %w", goalID, err)
		}
		g := learningGoalContext{
			GoalID:   goal.ID,
			Title:    goal.Title,
			State:    string(goal.State),
			Criteria: []learningCriterionContext{},
		}
		for _, c := range goal.Criteria {
			g.Criteria = append(g.Criteria, learningCriterionContext{
				Dimension: string(c.Dimension),
				Question:  c.Question,
				Threshold: c.Threshold,
			})
		}
		doc.Goals = append(doc.Goals, g)
	}

	raw, err := json.Marshal(doc)
	if err != nil {
		return "", fmt.Errorf("marshal learning context for commit %s: %w", commitSHA, err)
	}
	return string(raw), nil
}

// parsePRNumber reads the number out of an "owner/repo#N" PR ref.
// A ref without a numeric suffix yields 0.
func parsePRNumber(prRef string) int {
	i := strings.LastIndexByte(prRef, '#')
	if i < 0 {
		return 0
	}
	n, err := strconv.Atoi(prRef[i+1:])
	if err != nil {
		return 0
	}
	return n
}
