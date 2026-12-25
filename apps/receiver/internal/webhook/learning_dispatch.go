package webhook

// BOOP-575 (#1085): the learning dispatch executor and the
// learning context builders it stamps onto learning Jobs.
//
// Split out of push.go (#1548), mirroring the coding_dispatch.go
// split from foreman.go (#1540): ExecuteDispatch's facet switch
// in foreman.go routes here by facet name, while the executor —
// building the head commit's context from store rows (trust
// envelope decision 5 in
// docs/references/2026-12-24-learning-trust-envelope.md): the
// commit, the pull requests and tickets the edge graph links to
// it, the tenant's themes, the linked tickets' goals with their
// criteria, and the linked runs' verdicts — lives beside the
// dispatch edge it serves. No runner-facing read endpoints exist
// for this data.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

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
	// anchorRef is intent.AnchorRef passed through unchanged. On
	// the push path it names the base branch; on the manual
	// dispatch path the caller supplies it and nothing here
	// checks that it names a branch (the learning runner's
	// freeze-commit stage refuses a branch_ref that is not
	// the base branch). It is stamped unchanged as the
	// context's branch_ref and as the run's branch anchor.
	anchorRef := strings.TrimSpace(intent.AnchorRef)
	if anchorRef == "" && baseRef != "" {
		anchorRef = "refs/heads/" + baseRef
	}
	subject, _ := intent.Payload["head_commit_msg"].(string)
	contextJSON, err := h.buildLearningContextJSON(ctx, buildLearningContextArgs{
		tenantID:      intent.TenantID,
		owner:         intent.Owner,
		repo:          intent.Repo,
		commitSHA:     commitSHA,
		baseRef:       baseRef,
		anchorRef:     anchorRef,
		commitSubject: strings.TrimSpace(subject),
	})
	if err != nil {
		return DispatchSubmission{}, err
	}
	submission, err := h.SubmitIntent(ctx, ReviewIntent{
		TenantID:            intent.TenantID,
		Owner:               intent.Owner,
		Repo:                intent.Repo,
		Profile:             store.ProfileLearning,
		AnchorType:          string(store.AnchorTypeBranch),
		AnchorRef:           anchorRef,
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
	CommitSubject string                   `json:"commit_subject,omitempty"`
	CommitRef     string                   `json:"commit_ref"`
	BaseRef       string                   `json:"base_ref"`
	BranchRef     string                   `json:"branch_ref"`
	PRs           []learningPRContext      `json:"pull_requests"`
	Tickets       []learningTicketContext  `json:"tickets"`
	Themes        []learningThemeContext   `json:"themes"`
	Goals         []learningGoalContext    `json:"goals"`
	Verdicts      []learningVerdictContext `json:"verdicts"`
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

type learningVerdictContext struct {
	RunID                 string  `json:"run_id"`
	TicketCompletionScore float64 `json:"ticket_completion_score"`
	CodeCorrectnessScore  float64 `json:"code_correctness_score"`
}

// buildLearningContextArgs carries buildLearningContextJSON's
// inputs as named fields: seven plain strings positionally
// would let a transposed argument compile silently.
type buildLearningContextArgs struct {
	tenantID  string
	owner     string
	repo      string
	commitSHA string
	baseRef   string
	// anchorRef is stamped as the context document's
	// branch_ref; see executeLearningDispatch for where it
	// comes from and what is (not) checked about it.
	anchorRef     string
	commitSubject string
}

// buildLearningContextJSON assembles the head commit's learning
// context from the store: commit -> pull requests -> tickets via
// the edge graph, each ticket's lineage verdicts, the tenant's
// themes (with states, so the runner enforces confirmed-only), and
// the linked tickets' goals with their criteria.
func (h *Handler) buildLearningContextJSON(ctx context.Context, args buildLearningContextArgs) (string, error) {
	doc := learningContext{
		CommitSHA:     args.commitSHA,
		CommitRef:     store.FormatCommitRef(args.owner, args.repo, args.commitSHA),
		BaseRef:       args.baseRef,
		BranchRef:     args.anchorRef,
		CommitSubject: args.commitSubject,
		PRs:           []learningPRContext{},
		Tickets:       []learningTicketContext{},
		Themes:        []learningThemeContext{},
		Goals:         []learningGoalContext{},
		Verdicts:      []learningVerdictContext{},
	}

	prEdges, err := h.store.ListEdgesTo(ctx, args.tenantID, store.EdgeNodeCommit, doc.CommitRef, store.EdgeKindPRHasCommit)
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
		ticketEdges, err := h.store.ListEdgesTo(ctx, args.tenantID, store.EdgeNodePR, prRef, store.EdgeKindTicketHasPR)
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
		ticket, err := h.store.GetTicket(ctx, args.tenantID, ticketID)
		if err != nil {
			if errors.Is(err, store.ErrTicketNotFound) {
				h.logger.Warn("learning context: edge names unknown ticket; skipping",
					"tenant", args.tenantID, "ticket_id", ticketID)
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

		lineage, err := h.store.GetTicketLineage(ctx, args.tenantID, ticketID)
		if err != nil {
			return "", fmt.Errorf("load lineage for ticket %s: %w", ticketID, err)
		}
		for _, pr := range lineage.PRs {
			for _, run := range pr.Runs {
				if run.Verdict == nil || seenVerdictRun[run.RunID] {
					continue
				}
				seenVerdictRun[run.RunID] = true
				doc.Verdicts = append(doc.Verdicts, learningVerdictContext{
					RunID:                 run.RunID,
					TicketCompletionScore: run.Verdict.TicketCompletionScore,
					CodeCorrectnessScore:  run.Verdict.CodeCorrectnessScore,
				})
			}
		}
	}

	themes, err := h.store.ListThemes(ctx, args.tenantID)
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
		goal, err := h.store.GetGoal(ctx, args.tenantID, goalID)
		if err != nil {
			if errors.Is(err, store.ErrUnknownGoal) {
				h.logger.Warn("learning context: ticket names unknown goal; skipping",
					"tenant", args.tenantID, "goal_id", goalID)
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
		return "", fmt.Errorf("marshal learning context for commit %s: %w", args.commitSHA, err)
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
