package workflow

// Durable coding-foreman workflow (BOOP-574, #1084; trust envelope
// decision 5, confirmed: receiver-side sequencing, runner stage
// slices).
//
// One workflow per approved plan owns the plan's position in time:
// it parks on the plan's signal topic until the tenant approval
// lands, launches the foreman's dispatch slice as a Job, parks until
// every coder reports (through the coding-result endpoint's signal),
// launches assess slices as verdicts land, and ends when every item
// is merged, the plan halts on a protection refusal, or a slice
// reports it cannot proceed. Every wake re-reads the durable plan,
// verdict, and merge records in a checkpointed step before acting —
// signals are wake-ups, never state — so a receiver restart, a lost
// signal, or a duplicate delivery converges on the same next action
// instead of racing it. Stage judgment stays in the foreman runner:
// this workflow only sequences, submits slice Jobs, and demultiplexes
// signals.
import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// ForemanWorkflowName is the DBOS workflow registration name shared
// between enqueue and recovery.
const ForemanWorkflowName = "foreman"

// Foreman terminal statuses.
const (
	ForemanStatusCompleted  = "completed"
	ForemanStatusHalted     = "halted"
	ForemanStatusNoContext  = "no_context"
	ForemanStatusBlocked    = "blocked"
	ForemanStatusSuperseded = "superseded"
	ForemanStatusFailed     = "failed"
)

// foremanParkTimeout bounds one park segment. A timeout is not a
// failure: the workflow re-reads durable state and parks again. The
// segment bound exists so a wedged receive surfaces as an error
// instead of spinning.
const foremanParkTimeout = 24 * time.Hour

const foremanMaxParkSegments = 48

// ForemanOutcome is the terminal return value of a foreman workflow.
type ForemanOutcome struct {
	PlanID string `json:"plan_id"`
	Status string `json:"status"`
}

// ForemanStore is the foreman workflow's read/write edge over the
// durable records. *store.Store satisfies it directly.
type ForemanStore interface {
	GetPlanByID(ctx context.Context, tenantID, planID string) (store.Plan, error)
	SetPlanStatus(ctx context.Context, tenantID, planID string, status store.PlanStatus) error
	LatestReviewRunForPR(ctx context.Context, tenantID, owner, repo string, prNumber int) (store.Run, error)
	GetLatestRunVerdict(ctx context.Context, runID string) (store.RunVerdict, error)
	GetGoal(ctx context.Context, tenantID, id string) (store.Goal, error)
}

// ForemanRunner owns the durable foreman workflow and its
// collaborators so DBOS recovery re-invokes the same closure after a
// receiver restart.
type ForemanRunner struct {
	submit SubmitEdge
	store  ForemanStore
}

// NewForemanRunner builds the foreman workflow's runner.
func NewForemanRunner(submit SubmitEdge, s ForemanStore) *ForemanRunner {
	return &ForemanRunner{submit: submit, store: s}
}

// ForemanOptions returns the workflow registration the orchestrator
// applies at boot for the foreman workflow. It rides the existing
// partitioned dispatch queue, keyed by tenant/owner/repo like
// dispatches.
func ForemanOptions(submit SubmitEdge, s ForemanStore) []Option {
	runner := NewForemanRunner(submit, s)
	return []Option{
		WithWorkflow(runner.Workflow(), dbos.WithWorkflowName(ForemanWorkflowName)),
	}
}

// Workflow returns the DBOS workflow function to register before launch.
func (r *ForemanRunner) Workflow() dbos.Workflow[webhook.ForemanInput, ForemanOutcome] {
	return r.foreman
}

// foremanExec carries one workflow execution's local sequencing state.
// Local state only ever holds signal hints and counters: every
// decision re-reads the store in a checkpointed step, so replay after
// a restart re-derives the same state.
type foremanExec struct {
	r        *ForemanRunner
	in       webhook.ForemanInput
	failed   map[string]bool
	sliceSeq int
	stepN    int
}

func (e *foremanExec) nextStepName(prefix string) string {
	e.stepN++
	return fmt.Sprintf("%s-%d", prefix, e.stepN)
}

func (r *ForemanRunner) foreman(ctx dbos.Context, in webhook.ForemanInput) (ForemanOutcome, error) {
	e := &foremanExec{r: r, in: in, failed: map[string]bool{}}
	return e.run(ctx)
}

func (e *foremanExec) run(ctx dbos.Context) (ForemanOutcome, error) {
	// Phase 1: wait for the tenant approval (decision 3). The plan
	// loads first, so an approval that landed before this workflow
	// started is seen on entry, signalled or not.
	for {
		plan, err := e.loadPlan(ctx)
		if err != nil {
			return e.fail(err)
		}
		switch plan.Status {
		case store.PlanStatusHalted:
			return e.outcome(ForemanStatusHalted), nil
		case store.PlanStatusCompleted:
			return e.outcome(ForemanStatusCompleted), nil
		case store.PlanStatusSuperseded:
			return e.outcome(ForemanStatusSuperseded), nil
		case store.PlanStatusApproved, store.PlanStatusInFlight:
			goto approved
		}
		if err := e.waitSignal(ctx); err != nil {
			return e.fail(err)
		}
	}
approved:
	// Phase 2: mark the plan in flight and launch the dispatch slice.
	// The slice runner confirms context (its definition gate) before
	// dispatching anything and reports back through the slice-result
	// endpoint; the outcome decides whether the loop proceeds.
	if err := e.setStatus(ctx, store.PlanStatusInFlight); err != nil {
		return e.fail(err)
	}
	if err := e.launchSlice(ctx, "dispatch", nil, nil, nil); err != nil {
		return e.fail(err)
	}
	outcome, err := e.waitSliceResult(ctx)
	if err != nil {
		return e.fail(err)
	}
	switch {
	case outcome == ForemanStatusNoContext:
		return e.outcome(ForemanStatusNoContext), nil
	case strings.HasPrefix(outcome, "blocked"):
		return e.outcome(ForemanStatusBlocked), nil
	case outcome == ForemanStatusFailed:
		return e.outcome(ForemanStatusFailed), nil
	case outcome == "dispatched":
		// proceed to completion loop
	default:
		return e.fail(fmt.Errorf("foreman dispatch slice returned unexpected outcome %q", outcome))
	}

	// Phase 3: completion loop. Each pass re-reads the plan; coders
	// that failed their test gate join the next assess slice as
	// retries; items whose pull requests all carry verdicts go to an
	// assess slice, which merges, iterates, or halts per item.
	for {
		plan, err := e.loadPlan(ctx)
		if err != nil {
			return e.fail(err)
		}
		if plan.Status == store.PlanStatusHalted {
			return e.outcome(ForemanStatusHalted), nil
		}
		if allItemsDone(plan) {
			if err := e.setStatus(ctx, store.PlanStatusCompleted); err != nil {
				return e.fail(err)
			}
			return e.outcome(ForemanStatusCompleted), nil
		}
		pending := pendingItems(plan, e.failed)
		if len(pending) > 0 {
			if err := e.waitSignal(ctx); err != nil {
				return e.fail(err)
			}
			continue
		}
		assessments, criteria, ready, err := e.assembleAssessments(ctx, plan)
		if err != nil {
			return e.fail(err)
		}
		if !ready {
			if err := e.waitSignal(ctx); err != nil {
				return e.fail(err)
			}
			continue
		}
		failedIDs := e.sortedFailed()
		e.failed = map[string]bool{}
		if err := e.launchSlice(ctx, "assess", assessments, criteria, failedIDs); err != nil {
			return e.fail(err)
		}
		outcome, err := e.waitSliceResult(ctx)
		if err != nil {
			return e.fail(err)
		}
		switch {
		case outcome == "merged" || outcome == "iterating":
			continue
		case outcome == ForemanStatusHalted:
			return e.outcome(ForemanStatusHalted), nil
		case outcome == ForemanStatusNoContext:
			return e.outcome(ForemanStatusNoContext), nil
		case strings.HasPrefix(outcome, "blocked"):
			return e.outcome(ForemanStatusBlocked), nil
		case outcome == ForemanStatusFailed:
			return e.outcome(ForemanStatusFailed), nil
		default:
			return e.fail(fmt.Errorf("foreman assess slice returned unexpected outcome %q", outcome))
		}
	}
}

func (e *foremanExec) outcome(status string) ForemanOutcome {
	return ForemanOutcome{PlanID: e.in.PlanID, Status: status}
}

func (e *foremanExec) fail(err error) (ForemanOutcome, error) {
	return e.outcome(ForemanStatusFailed), err
}

func (e *foremanExec) loadPlan(ctx dbos.Context) (store.Plan, error) {
	name := e.nextStepName("load-plan")
	plan, err := dbos.RunAsStep(ctx, func(stepCtx context.Context) (store.Plan, error) {
		return e.r.store.GetPlanByID(stepCtx, e.in.TenantID, e.in.PlanID)
	}, dbos.WithStepName(name))
	if err != nil {
		return store.Plan{}, fmt.Errorf("foreman load plan %s: %w", e.in.PlanID, err)
	}
	return plan, nil
}

func (e *foremanExec) setStatus(ctx dbos.Context, status store.PlanStatus) error {
	name := e.nextStepName("set-plan-status")
	_, err := dbos.RunAsStep(ctx, func(stepCtx context.Context) (bool, error) {
		if stepErr := e.r.store.SetPlanStatus(stepCtx, e.in.TenantID, e.in.PlanID, status); stepErr != nil {
			return false, stepErr
		}
		return true, nil
	}, dbos.WithStepName(name))
	if err != nil {
		return fmt.Errorf("foreman set plan status %s: %w", status, err)
	}
	return nil
}

// launchSlice submits one foreman stage slice Job. The slice inputs
// are assembled from the durable plan inside the step, so a replayed
// step re-submits the same Job identity (the submit edge treats the
// duplicate as success) instead of a second, divergent slice.
func (e *foremanExec) launchSlice(ctx dbos.Context, kind string, assessments []webhook.ForemanSliceAssessment, criteria []webhook.ForemanSliceGoalCriterion, failedIDs []string) error {
	e.sliceSeq++
	seq := e.sliceSeq
	name := e.nextStepName("submit-slice")
	_, err := dbos.RunAsStep(ctx, func(stepCtx context.Context) (bool, error) {
		plan, loadErr := e.r.store.GetPlanByID(stepCtx, e.in.TenantID, e.in.PlanID)
		if loadErr != nil {
			return false, loadErr
		}
		slice := foremanSliceFromPlan(e.in, plan, kind, seq, assessments, criteria, failedIDs)
		raw, marshalErr := json.Marshal(slice)
		if marshalErr != nil {
			return false, marshalErr
		}
		headSHA := plan.InputRepoSHA
		if headSHA == "" {
			headSHA = e.in.HeadSHA
		}
		_, submitErr := e.r.submit.SubmitIntent(stepCtx, webhook.ReviewIntent{
			TenantID:         e.in.TenantID,
			Owner:            e.in.Owner,
			Repo:             e.in.Repo,
			Profile:          store.ProfileCodingForeman,
			AnchorType:       "ticket",
			AnchorRef:        e.in.PlanID,
			HeadSHA:          headSHA,
			BaseRef:          e.in.BaseRef,
			Attempt:          seq,
			ForemanSliceJSON: string(raw),
		})
		if submitErr != nil {
			return false, submitErr
		}
		return true, nil
	}, dbos.WithStepName(name))
	if err != nil {
		return fmt.Errorf("foreman submit %s slice: %w", kind, err)
	}
	return nil
}

// waitSliceResult parks until the slice's result signal lands,
// demultiplexing any coder signals that arrive meanwhile. Merge
// refusal signals also wake it; the caller's next load observes the
// halted plan.
func (e *foremanExec) waitSliceResult(ctx dbos.Context) (string, error) {
	for {
		msg, err := e.recv(ctx)
		if err != nil {
			return "", err
		}
		e.noteSignal(msg)
		if strings.HasPrefix(msg, "slice:") {
			return strings.TrimPrefix(msg, "slice:"), nil
		}
	}
}

// waitSignal parks for the next signal of any kind.
func (e *foremanExec) waitSignal(ctx dbos.Context) error {
	msg, err := e.recv(ctx)
	if err != nil {
		return err
	}
	e.noteSignal(msg)
	return nil
}

func (e *foremanExec) recv(ctx dbos.Context) (string, error) {
	topic := webhook.ForemanSignalTopic(e.in.PlanID)
	for segment := 0; segment < foremanMaxParkSegments; segment++ {
		msg, err := dbos.Recv[string](ctx, topic, foremanParkTimeout)
		if err == nil {
			return msg, nil
		}
		if ctx.Err() != nil {
			return "", fmt.Errorf("foreman receive on %s: %w", topic, err)
		}
		// Segment timeout: nothing arrived; the caller's loop
		// re-reads durable state and parks again.
	}
	return "", fmt.Errorf("foreman receive on %s: no signal within %d park segments", topic, foremanMaxParkSegments)
}

// noteSignal folds a wake-up into the local hint state. Only coder
// failure/completion hints are kept; everything else is a nudge to
// re-read the store.
func (e *foremanExec) noteSignal(msg string) {
	if itemID, ok := strings.CutPrefix(msg, "coder:failed:"); ok {
		e.failed[itemID] = true
	}
	if itemID, ok := strings.CutPrefix(msg, "coder:done:"); ok {
		delete(e.failed, itemID)
	}
}

func (e *foremanExec) sortedFailed() []string {
	out := make([]string, 0, len(e.failed))
	for id := range e.failed {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// assembleAssessments loads, per item with a pull request, the latest
// review run and its verdict, plus the goal's criteria. ready is
// false until every PR item carries a verdict; the caller parks and
// re-assembles on the next wake.
// foremanAssessmentBundle is one assemble step's checkpointed result.
type foremanAssessmentBundle struct {
	Assessments []webhook.ForemanSliceAssessment
	Criteria    []webhook.ForemanSliceGoalCriterion
	Ready       bool
}

func (e *foremanExec) assembleAssessments(ctx dbos.Context, plan store.Plan) ([]webhook.ForemanSliceAssessment, []webhook.ForemanSliceGoalCriterion, bool, error) {
	name := e.nextStepName("assemble-assessments")
	bundle, err := dbos.RunAsStep(ctx, func(stepCtx context.Context) (foremanAssessmentBundle, error) {
		out := foremanAssessmentBundle{Ready: true}
		goal, goalErr := e.r.store.GetGoal(stepCtx, e.in.TenantID, plan.GoalID)
		if goalErr != nil {
			return out, fmt.Errorf("load goal %s: %w", plan.GoalID, goalErr)
		}
		for _, c := range goal.Criteria {
			out.Criteria = append(out.Criteria, webhook.ForemanSliceGoalCriterion{
				Dimension: string(c.Dimension),
				Threshold: c.Threshold,
			})
		}
		for _, item := range plan.Items {
			if item.PRNumber <= 0 {
				continue
			}
			a := webhook.ForemanSliceAssessment{
				ItemID:   item.ID,
				PRNumber: item.PRNumber,
				PRURL:    item.PRURL,
			}
			run, runErr := e.r.store.LatestReviewRunForPR(stepCtx, e.in.TenantID, e.in.Owner, e.in.Repo, item.PRNumber)
			if runErr != nil {
				if errors.Is(runErr, store.ErrUnknownRun) {
					out.Ready = false
					out.Assessments = append(out.Assessments, a)
					continue
				}
				return out, runErr
			}
			a.ReviewedHeadSHA = run.CommitSHA
			verdict, verdictErr := e.r.store.GetLatestRunVerdict(stepCtx, run.ID)
			if verdictErr != nil {
				if errors.Is(verdictErr, store.ErrUnknownRunVerdict) {
					out.Ready = false
					out.Assessments = append(out.Assessments, a)
					continue
				}
				return out, verdictErr
			}
			a.Verdict = &webhook.ForemanSliceVerdict{
				Outcome: verdict.Outcome,
				TicketCompletion: webhook.ForemanSliceDimension{
					Met: verdict.TicketCompletion.Met, Score: verdict.TicketCompletion.Score, Threshold: verdict.TicketCompletion.Threshold,
				},
				CodeCorrectness: webhook.ForemanSliceDimension{
					Met: verdict.CodeCorrectness.Met, Score: verdict.CodeCorrectness.Score, Threshold: verdict.CodeCorrectness.Threshold,
				},
			}
			out.Assessments = append(out.Assessments, a)
		}
		return out, nil
	}, dbos.WithStepName(name))
	if err != nil {
		return nil, nil, false, fmt.Errorf("foreman assemble assessments: %w", err)
	}
	return bundle.Assessments, bundle.Criteria, bundle.Ready, nil
}

func foremanSliceFromPlan(in webhook.ForemanInput, plan store.Plan, kind string, round int, assessments []webhook.ForemanSliceAssessment, criteria []webhook.ForemanSliceGoalCriterion, failedIDs []string) webhook.ForemanSlice {
	items := make([]webhook.ForemanSliceItem, 0, len(plan.Items))
	for _, item := range plan.Items {
		items = append(items, webhook.ForemanSliceItem{
			ID:               item.ID,
			ThemeID:          item.ThemeID,
			TicketID:         item.TicketID,
			Title:            item.Title,
			Branch:           item.Branch,
			Scope:            item.Scope,
			DefinitionOfDone: item.DefinitionOfDone,
			State:            string(item.State),
			PRNumber:         item.PRNumber,
			PRURL:            item.PRURL,
		})
	}
	headSHA := plan.InputRepoSHA
	if headSHA == "" {
		headSHA = in.HeadSHA
	}
	return webhook.ForemanSlice{
		Slice:         kind,
		Round:         round,
		PlanID:        plan.ID,
		TenantID:      plan.TenantID,
		GoalID:        plan.GoalID,
		Owner:         in.Owner,
		Repo:          in.Repo,
		BaseRef:       in.BaseRef,
		HeadSHA:       headSHA,
		PlanStatus:    string(plan.Status),
		Items:         items,
		FailedItemIDs: failedIDs,
		Assessments:   assessments,
		GoalCriteria:  criteria,
	}
}

func allItemsDone(plan store.Plan) bool {
	if len(plan.Items) == 0 {
		return false
	}
	for _, item := range plan.Items {
		if item.State != store.PlanItemStateDone {
			return false
		}
	}
	return true
}

func pendingItems(plan store.Plan, failed map[string]bool) []store.PlanItem {
	var pending []store.PlanItem
	for _, item := range plan.Items {
		if item.PRNumber > 0 || failed[item.ID] {
			continue
		}
		pending = append(pending, item)
	}
	return pending
}

// EnqueueForeman enqueues the durable foreman workflow for a plan
// with its deterministic workflow id. DBOS treats an enqueue with an
// existing workflow_id as idempotent.
func (o *Orchestrator) EnqueueForeman(_ context.Context, in webhook.ForemanInput) (string, error) {
	if o == nil || o.dbos == nil {
		return "", errors.New("the orchestrator is not running")
	}
	workflowID := webhook.ForemanWorkflowID(in.PlanID)
	partitionKey := fmt.Sprintf("%s/%s/%s", in.TenantID, strings.ToLower(in.Owner), strings.ToLower(in.Repo))
	handle, err := dbos.Enqueue[ForemanOutcome, webhook.ForemanInput](o.dbos,
		DispatchQueue, ForemanWorkflowName, in,
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey(partitionKey),
	)
	if err != nil {
		return "", fmt.Errorf("enqueue foreman workflow %s: %w", workflowID, err)
	}
	return handle.GetWorkflowID(), nil
}

// NotifyForemanSignal wakes a parked foreman workflow by sending one
// signal message on the plan's topic.
func (o *Orchestrator) NotifyForemanSignal(_ context.Context, planID, message string) error {
	if o == nil || o.dbos == nil {
		return errors.New("the orchestrator is not running")
	}
	if strings.TrimSpace(planID) == "" {
		return errors.New("plan id is required")
	}
	workflowID := webhook.ForemanWorkflowID(planID)
	if err := dbos.Send(o.dbos, workflowID, message, webhook.ForemanSignalTopic(planID)); err != nil {
		return fmt.Errorf("send foreman signal %q to workflow %s: %w", message, workflowID, err)
	}
	return nil
}

var (
	_ webhook.ForemanEnqueuer = (*Orchestrator)(nil)
	_ webhook.ForemanNotifier = (*Orchestrator)(nil)
)
