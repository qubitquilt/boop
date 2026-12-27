package workflow

// The receiver's reader for the workflow definition schema (BOOP-535).
//
// The reader reads the workflow-level fields and ignores the
// stage-level ones. These tests pin both halves of that statement:
// the fields the receiver reads, the fields it tolerates, and the
// digest both sides agree on.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// corpusCase is one case of the readers' shared corpus.
type corpusCase struct {
	Name     string `yaml:"name"`
	Expect   string `yaml:"expect"`
	Document string `yaml:"document"`
}

// readerCorpus is the shared corpus, as the file holds it.
//
// The workflow_fields cases are the fields both readers read: one
// verdict, and both readers have to give it. The runner_fields cases
// are the fields only the runner reads, so the receiver's reader does
// not read them at all and accepts every one of them.
type readerCorpus struct {
	WorkflowFields []corpusCase `yaml:"workflow_fields"`
	RunnerFields   []corpusCase `yaml:"runner_fields"`
}

// readCorpus reads the shared corpus.
//
// It is the same file the runner's contract test reads
// (`apps/runner/src/lib/definition.contract.test.ts`), and it is what
// keeps the two readers from drifting: a rule one side reads
// differently fails the other side's test.
func readCorpus(t *testing.T) readerCorpus {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "workflows", "fixtures", "readers.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read the readers' corpus: %v", err)
	}
	var corpus readerCorpus
	if err := yaml.Unmarshal(raw, &corpus); err != nil {
		t.Fatalf("parse the readers' corpus: %v", err)
	}
	if len(corpus.WorkflowFields) == 0 {
		t.Fatal("the readers' corpus has no case: the contract would ship untested")
	}
	return corpus
}

// sharedDigest is the digest both sides pin.
//
// The runner computes the digest in TypeScript and the receiver
// computes it here, so the two implementations are pinned to the same
// expected value for the same bytes. A change to either one that moves
// the digest breaks a test on the other side.
const sharedDigest = "f5c8c16248d27f5c20ffe42213208e7f35d35541e1c35e6bb0f785f5ae7ee2df"

// completeDefinition is a definition with every workflow-level field
// filled in.
const completeDefinition = `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
  criteria:
    - dimension: ticket-completion
      primitive: noul
      question: Does the change deliver what the ticket asked for?
stages:
  - id: context-gathering
    deliverable: populated-context-state
`

// TestBOOP535_TheReaderReadsTheWorkflowLevelFields pins what the
// receiver takes from a definition.
func TestBOOP535_TheReaderReadsTheWorkflowLevelFields(t *testing.T) {
	definition, err := ReadDefinition([]byte(completeDefinition))
	if err != nil {
		t.Fatalf("ReadDefinition: %v", err)
	}
	if definition.Workflow != "reference-review" {
		t.Errorf("the workflow = %q, want reference-review", definition.Workflow)
	}
	if definition.Version != 1 {
		t.Errorf("the version = %d, want 1", definition.Version)
	}
	if definition.RunnerProfile != "review" {
		t.Errorf("the runner profile = %q, want review", definition.RunnerProfile)
	}
	if definition.Entry != "context-gathering" {
		t.Errorf("the entry = %q, want context-gathering", definition.Entry)
	}
	if definition.Deadline.Hours() != 72 {
		t.Errorf("the deadline = %s, want 72h", definition.Deadline)
	}
	if definition.GoalDeliverable != "review-posted" {
		t.Errorf("the goal deliverable = %q, want review-posted", definition.GoalDeliverable)
	}
}

// TestBOOP535_TheReaderReadsTheDispatchEntries pins the receiver's
// second workflow-level field: the children this workflow may start.
func TestBOOP535_TheReaderReadsTheDispatchEntries(t *testing.T) {
	definition, err := ReadDefinition([]byte(`
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
dispatch:
  - workflow: triage
    profile: triage
    payload:
      source: review
stages:
  - id: context-gathering
    deliverable: populated-context-state
`))
	if err != nil {
		t.Fatalf("ReadDefinition: %v", err)
	}
	if len(definition.Dispatch) != 1 {
		t.Fatalf("the dispatch entries = %d, want 1", len(definition.Dispatch))
	}
	entry := definition.Dispatch[0]
	if entry.Workflow != "triage" {
		t.Errorf("the child = %q, want triage", entry.Workflow)
	}
	if entry.Profile != "triage" {
		t.Errorf("the child's profile = %q, want triage", entry.Profile)
	}
	if entry.Payload["source"] != "review" {
		t.Errorf("the child's payload = %v, want the source", entry.Payload)
	}
}

// TestBOOP535_TheReaderIgnoresTheStageLevelFields is the tolerance
// test.
//
// The stage-level fields are the runner's. A definition carrying a
// malformed one still reads here, because the two sides split the
// fields and each side ignores the other's. The receiver's own fields
// are what it refuses on.
func TestBOOP535_TheReaderIgnoresTheStageLevelFields(t *testing.T) {
	cases := []struct {
		name     string
		document string
	}{
		{
			name: "the stages are not a list",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
stages: not-a-list
`,
		},
		{
			name: "a stage's retry is not a policy",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
stages:
  - id: context-gathering
    deliverable: populated-context-state
    retry: not-a-policy
`,
		},
		{
			name: "a stage's outcome is not a list of criteria",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
stages:
  - id: context-gathering
    deliverable: populated-context-state
    outcome: not-criteria
`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			definition, err := ReadDefinition([]byte(tc.document))
			if err != nil {
				t.Fatalf("ReadDefinition: %v", err)
			}
			if definition.Workflow != "reference-review" {
				t.Errorf("the workflow = %q, want reference-review", definition.Workflow)
			}
			if definition.Deadline.Hours() != 72 {
				t.Errorf("the deadline = %s, want 72h", definition.Deadline)
			}
		})
	}
}

// TestBOOP535_TheReaderRefusesADefinitionItCannotDescribe pins the
// other half: the receiver's own fields, read badly, are refused
// here with the field named.
func TestBOOP535_TheReaderRefusesADefinitionItCannotDescribe(t *testing.T) {
	cases := []struct {
		name     string
		document string
		want     string
	}{
		{
			name: "no workflow id",
			document: `
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
`,
			want: "no workflow id",
		},
		{
			name: "no version",
			document: `
workflow: reference-review
runner_profile: review
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
`,
			want: "no version",
		},
		{
			name: "no runner profile",
			document: `
workflow: reference-review
version: 1
entry: context-gathering
deadline: 72h
goal:
  deliverable: review-posted
`,
			want: "no runner_profile",
		},
		{
			name: "no entry",
			document: `
workflow: reference-review
version: 1
runner_profile: review
deadline: 72h
goal:
  deliverable: review-posted
`,
			want: "no entry",
		},
		{
			name: "no deadline",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
goal:
  deliverable: review-posted
`,
			want: "no deadline",
		},
		{
			name: "a deadline that is not a duration",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: seven days
goal:
  deliverable: review-posted
`,
			want: "unreadable deadline",
		},
		{
			name: "no goal deliverable",
			document: `
workflow: reference-review
version: 1
runner_profile: review
entry: context-gathering
deadline: 72h
`,
			want: "no goal deliverable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ReadDefinition([]byte(tc.document))
			if err == nil {
				t.Fatalf("the reader accepted a definition with %s", tc.name)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Errorf("the error does not name the problem (%q): %v", tc.want, err)
			}
		})
	}
}

// TestBOOP535_TheReadersAgreeOnTheSharedCorpus holds the receiver's
// reader to the corpus both readers are held to.
//
// The workflow-level fields are read by both readers, so one verdict
// covers both: a case the receiver's reader accepts and the runner's
// schema refuses is a contract that drifted. The stage-level fields
// are the runner's alone, and the receiver's reader does not read
// them, so it accepts every one of them.
func TestBOOP535_TheReadersAgreeOnTheSharedCorpus(t *testing.T) {
	corpus := readCorpus(t)
	for _, tc := range corpus.WorkflowFields {
		t.Run(tc.Name, func(t *testing.T) {
			_, err := ReadDefinition([]byte(tc.Document))
			if tc.Expect == "accept" {
				if err != nil {
					t.Errorf("the reader refused a definition the corpus says it accepts: %v", err)
				}
				return
			}
			if err == nil {
				t.Error("the reader accepted a definition the corpus says it refuses")
			}
		})
	}
	for _, tc := range corpus.RunnerFields {
		t.Run(tc.Name, func(t *testing.T) {
			if _, err := ReadDefinition([]byte(tc.Document)); err != nil {
				t.Errorf("the reader refused a definition with a malformed runner field: %v", err)
			}
		})
	}
}

// TestBOOP535_TheDigestIsTheSha256OfTheBytes pins the digest both
// sides agree on.
func TestBOOP535_TheDigestIsTheSha256OfTheBytes(t *testing.T) {
	got := DefinitionDigest([]byte("workflow: pin\n"))
	if got != sharedDigest {
		t.Errorf("the digest = %q, want %q", got, sharedDigest)
	}
	// The digest is of the bytes, so it does not move when the same
	// document is read twice.
	if again := DefinitionDigest([]byte("workflow: pin\n")); again != got {
		t.Errorf("the digest moved between reads: %q and %q", got, again)
	}
	// A different document is a different digest.
	if other := DefinitionDigest([]byte("workflow: other\n")); other == got {
		t.Error("two documents share a digest")
	}
}

// TestBOOP535_TheReferenceDefinitionIsValid pins the receiver's
// reader against the repository's reference definition.
//
// The file is the schema's example, and the two sides read the same
// document: the receiver reads its half, the runner reads its own.
// A definition that one side accepts and the other refuses is a
// split that drifted.
func TestBOOP535_TheReferenceDefinitionIsValid(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "workflows", "examples", "reference-review.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read the reference definition: %v", err)
	}
	definition, err := ReadDefinition(raw)
	if err != nil {
		t.Fatalf("ReadDefinition: %v", err)
	}
	if definition.Workflow != "reference-review" {
		t.Errorf("the workflow = %q, want reference-review", definition.Workflow)
	}
	if definition.Deadline.Hours() != 72 {
		t.Errorf("the deadline = %s, want 72h", definition.Deadline)
	}
	if definition.GoalDeliverable != "review-posted" {
		t.Errorf("the goal deliverable = %q, want review-posted", definition.GoalDeliverable)
	}
}

// TestBOOP571_TheTriageDefinitionIsValid pins the receiver's reader
// against workflows/triage.yaml so both Go and TypeScript agree on the
// triage workflow's identity, profile, entry stage, deadline, goal, and
// downstream planning dispatch.
func TestBOOP571_TheTriageDefinitionIsValid(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "workflows", "triage.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read workflows/triage.yaml: %v", err)
	}
	definition, err := ReadDefinition(raw)
	if err != nil {
		t.Fatalf("ReadDefinition(triage.yaml): %v", err)
	}
	if definition.Workflow != "triage" {
		t.Errorf("workflow = %q, want triage", definition.Workflow)
	}
	if definition.RunnerProfile != "triage" {
		t.Errorf("runner_profile = %q, want triage", definition.RunnerProfile)
	}
	if definition.Entry != "issue-intake" {
		t.Errorf("entry = %q, want issue-intake", definition.Entry)
	}
	if definition.Deadline.Minutes() != 10 {
		t.Errorf("deadline = %s, want 10m", definition.Deadline)
	}
	if definition.GoalDeliverable != "triage-verdict" {
		t.Errorf("goal deliverable = %q, want triage-verdict", definition.GoalDeliverable)
	}
	if len(definition.Dispatch) != 1 || definition.Dispatch[0].Workflow != "planning" || definition.Dispatch[0].Profile != "planning" {
		t.Errorf("dispatch = %+v, want single planning entry", definition.Dispatch)
	}
}

// TestBOOP572_ThePlanningDefinitionIsValid pins the receiver's reader
// against workflows/planning.yaml so both Go and TypeScript agree on the
// planning workflow's identity, profile, entry stage, deadline, goal, and
// downstream coding-foreman dispatch.
func TestBOOP572_ThePlanningDefinitionIsValid(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "workflows", "planning.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read workflows/planning.yaml: %v", err)
	}
	definition, err := ReadDefinition(raw)
	if err != nil {
		t.Fatalf("ReadDefinition(planning.yaml): %v", err)
	}
	if definition.Workflow != "planning" {
		t.Errorf("workflow = %q, want planning", definition.Workflow)
	}
	if definition.RunnerProfile != "planning" {
		t.Errorf("runner_profile = %q, want planning", definition.RunnerProfile)
	}
	if definition.Entry != "freeze-inputs" {
		t.Errorf("entry = %q, want freeze-inputs", definition.Entry)
	}
	if definition.Deadline.Minutes() != 15 {
		t.Errorf("deadline = %s, want 15m", definition.Deadline)
	}
	if definition.GoalDeliverable != "development-plan" {
		t.Errorf("goal deliverable = %q, want development-plan", definition.GoalDeliverable)
	}
	if len(definition.Dispatch) != 1 || definition.Dispatch[0].Workflow != "coding-foreman" || definition.Dispatch[0].Profile != "coding-foreman" {
		t.Errorf("dispatch = %+v, want single coding-foreman entry", definition.Dispatch)
	}
}

// TestBOOP575_TheLearningDefinitionIsValid pins the receiver's reader
// against workflows/learning.yaml so both Go and TypeScript agree on
// the learning workflow's identity, profile, entry stage, deadline,
// and goal. The definition declares no dispatch: a learning run is
// terminal, and its push trigger lives in the routing table.
func TestBOOP575_TheLearningDefinitionIsValid(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "workflows", "learning.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read workflows/learning.yaml: %v", err)
	}
	definition, err := ReadDefinition(raw)
	if err != nil {
		t.Fatalf("ReadDefinition(learning.yaml): %v", err)
	}
	if definition.Workflow != "learning" {
		t.Errorf("workflow = %q, want learning", definition.Workflow)
	}
	if definition.RunnerProfile != "learning" {
		t.Errorf("runner_profile = %q, want learning", definition.RunnerProfile)
	}
	if definition.Entry != "freeze-commit" {
		t.Errorf("entry = %q, want freeze-commit", definition.Entry)
	}
	if definition.Deadline.Minutes() != 15 {
		t.Errorf("deadline = %s, want 15m", definition.Deadline)
	}
	if definition.GoalDeliverable != "knowledge-entry" {
		t.Errorf("goal deliverable = %q, want knowledge-entry", definition.GoalDeliverable)
	}
	if len(definition.Dispatch) != 0 {
		t.Errorf("dispatch = %+v, want no downstream dispatch", definition.Dispatch)
	}
}
