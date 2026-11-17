package workflow

// The workflow definition reader (BOOP-524's sibling, BOOP-535).
//
// One file, two readers. This is the receiver's: it reads the
// workflow-level fields of a definition and ignores the stage-level
// ones. The runner's reader lives in
// `apps/runner/src/lib/definition.ts` and reads the other half.
//
// The split is not a convenience. ADR-WORKFLOW-B-04 decision 2 settled
// it: the runner interprets a definition's stages, and the receiver
// holds the workflow's position in time. One engine, two views of one
// document.
//
// The receiver's fields are the ones that decide what the workflow IS:
// which definition it is, which runner profile it runs under, where it
// starts, how long it may run, what it delivers, and which child
// workflows it may dispatch. The receiver never learns what a stage
// means.
//
// The stage-level fields are ignored here, and they are ignored
// leniently: a definition carrying a malformed stage still reads on
// this side. The two sides split the fields, so each side tolerates
// the other's — the runner's reader is the one that refuses a
// malformed stage.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"time"

	"go.yaml.in/yaml/v3"
)

// tokenPattern is the schema's token shape.
//
// A token is lower-case letters, digits and hyphens, starting with a
// letter or a digit. The reader applies the same rule the runner's
// schema does, to every identifier it reads: the two readers are held
// to one corpus (`workflows/fixtures/readers.yaml`), and a rule they
// read differently is a contract that drifted.
var tokenPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// isToken reports whether the value is a token.
func isToken(value string) bool {
	return tokenPattern.MatchString(value)
}

// Definition is the receiver's view of a definition document.
//
// It is the workflow-level half and nothing else. A field the runner
// reads is not here, so a definition that carries a malformed stage
// still reads on this side.
type Definition struct {
	// Workflow is the definition's id. It is the file's name
	// without the extension: `workflows/<id>.yaml`.
	Workflow string
	// Version is the definition's version. A definition is frozen
	// per instance: a change does not touch an instance that is
	// already running.
	Version int
	// RunnerProfile is the profile the workflow runs under
	// (ADR-WORKFLOW-B-03). An unknown profile is refused when the
	// receiver resolves it, not here: the reader does not know which
	// profiles exist.
	RunnerProfile string
	// Entry is the stage the run starts at.
	Entry string
	// Deadline is how long the workflow may run before it halts.
	Deadline time.Duration
	// GoalDeliverable is what the workflow produces.
	GoalDeliverable string
	// Dispatch is the child workflows this workflow may start. The
	// receiver holds the parent-child links, so the set is its
	// field; a stage's own dispatch says which stage starts which
	// child, and that field is the runner's.
	Dispatch []DispatchEntry
}

// DispatchEntry is one child workflow this workflow may dispatch.
type DispatchEntry struct {
	// Workflow is the child workflow's id.
	Workflow string
	// Profile is the runner profile the child runs under. Empty
	// means the child's own definition names it.
	Profile string
	// Payload is the static payload the child starts with.
	Payload map[string]any
}

// rawDefinition is the YAML shape the receiver reads.
//
// It carries the workflow-level fields and nothing else. The
// stage-level fields are absent on purpose: yaml.v3 ignores a key the
// target does not declare, so a definition's stages never reach this
// struct, and a malformed stage is a malformed document only to the
// runner.
//
// The deadline is a string here and a duration in the parsed
// definition, because "72h" is not a number YAML can carry and Go's
// duration parser is the thing that reads it.
type rawDefinition struct {
	Workflow      string `yaml:"workflow"`
	Version       int    `yaml:"version"`
	RunnerProfile string `yaml:"runner_profile"`
	Entry         string `yaml:"entry"`
	Deadline      string `yaml:"deadline"`
	Goal          struct {
		Deliverable string `yaml:"deliverable"`
	} `yaml:"goal"`
	Dispatch []struct {
		Workflow string         `yaml:"workflow"`
		Profile  string         `yaml:"profile"`
		Payload  map[string]any `yaml:"payload"`
	} `yaml:"dispatch"`
}

// ReadDefinition reads the workflow-level fields of a definition.
//
// A definition the receiver cannot describe is refused here, with the
// field named: the receiver does not run a workflow it cannot say what
// it is. The contract test (`apps/runner/src/lib/definition.contract.test.ts`)
// is what catches a malformed definition before it reaches a Job;
// this is the last line, for a definition that arrives some other way.
func ReadDefinition(raw []byte) (Definition, error) {
	var doc rawDefinition
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return Definition{}, fmt.Errorf("the workflow definition is not valid YAML: %w", err)
	}
	if doc.Workflow == "" {
		return Definition{}, errors.New("the workflow definition has no workflow id")
	}
	if !isToken(doc.Workflow) {
		return Definition{}, fmt.Errorf("the workflow definition's workflow id %q is not a token", doc.Workflow)
	}
	if doc.Version < 1 {
		return Definition{}, fmt.Errorf("the workflow definition %q has no version", doc.Workflow)
	}
	if doc.RunnerProfile == "" {
		return Definition{}, fmt.Errorf("the workflow definition %q has no runner_profile", doc.Workflow)
	}
	if !isToken(doc.RunnerProfile) {
		return Definition{}, fmt.Errorf("the workflow definition %q has a runner_profile that is not a token", doc.Workflow)
	}
	if doc.Entry == "" {
		return Definition{}, fmt.Errorf("the workflow definition %q has no entry", doc.Workflow)
	}
	if !isToken(doc.Entry) {
		return Definition{}, fmt.Errorf("the workflow definition %q has an entry that is not a token", doc.Workflow)
	}
	if doc.Deadline == "" {
		return Definition{}, fmt.Errorf("the workflow definition %q has no deadline", doc.Workflow)
	}
	deadline, err := time.ParseDuration(doc.Deadline)
	if err != nil {
		return Definition{}, fmt.Errorf("the workflow definition %q has an unreadable deadline %q: %w", doc.Workflow, doc.Deadline, err)
	}
	if deadline <= 0 {
		return Definition{}, fmt.Errorf("the workflow definition %q has a deadline of %s, which is not a budget", doc.Workflow, deadline)
	}
	if doc.Goal.Deliverable == "" {
		return Definition{}, fmt.Errorf("the workflow definition %q has no goal deliverable", doc.Workflow)
	}
	if !isToken(doc.Goal.Deliverable) {
		return Definition{}, fmt.Errorf("the workflow definition %q has a goal deliverable that is not a token", doc.Workflow)
	}
	definition := Definition{
		Workflow:        doc.Workflow,
		Version:         doc.Version,
		RunnerProfile:   doc.RunnerProfile,
		Entry:           doc.Entry,
		Deadline:        deadline,
		GoalDeliverable: doc.Goal.Deliverable,
	}
	for _, entry := range doc.Dispatch {
		if entry.Workflow == "" {
			return Definition{}, fmt.Errorf("the workflow definition %q has a dispatch entry with no workflow", doc.Workflow)
		}
		if !isToken(entry.Workflow) {
			return Definition{}, fmt.Errorf("the workflow definition %q has a dispatch entry whose workflow %q is not a token", doc.Workflow, entry.Workflow)
		}
		if entry.Profile != "" && !isToken(entry.Profile) {
			return Definition{}, fmt.Errorf("the workflow definition %q has a dispatch entry whose profile %q is not a token", doc.Workflow, entry.Profile)
		}
		definition.Dispatch = append(definition.Dispatch, DispatchEntry{
			Workflow: entry.Workflow,
			Profile:  entry.Profile,
			Payload:  entry.Payload,
		})
	}
	return definition, nil
}

// DefinitionDigest is the digest of a definition: the sha256 of its
// bytes, in hex.
//
// It is a digest of the bytes and not of the parsed document, so it
// is stable against anything that does not change the file. The
// receiver computes it and passes it to the Job; the runner verifies
// the bytes it received against it and refuses to start on a
// mismatch.
//
// The runner computes the same value in TypeScript
// (`apps/runner/src/lib/definition.ts`), and the two are pinned to the
// same expected digest by their tests: a change to either one that
// moves the digest breaks a test on the other side.
func DefinitionDigest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
