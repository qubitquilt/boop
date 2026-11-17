// Package workflow is the receiver's durable orchestration runtime
// (BOOP-523).
//
// The receiver is going to run its review pipeline on DBOS Transact
// instead of on a webhook request that can be interrupted. This
// package owns the wiring that makes that possible: the DBOS
// context, the pinned application version, the system schema, and
// the lifecycle around them.
//
// The wiring and nothing else. This package does not enqueue a
// workflow, does not define one, and does not change a request path.
// It creates the context the rest of the phase will use, proves the
// context is pointed at the right database, and drains it on the way
// out.
//
// The decisions it implements are in
// ADR-WORKFLOW-B-02 (Settled 2026-11-16, amended the same day):
//
//   - The DBOS system tables live in the receiver's own Postgres
//     database, under the `dbos` schema. Not a second database, not
//     a second DSN.
//   - The application version is one pinned value for the whole
//     phase. A code change inside the phase uses `dbos.Patch`.
//     Bumping the version strands the workflows that are parked
//     under the old one, and the phase has no fork runbook.
//   - The context lives in the receiver process. There is no second
//     service to deploy, and no second failure mode to reason about.
package workflow

import (
	"fmt"
	"strings"
)

// The environment variables the orchestrator's wiring is read from.
//
// They are the receiver's, not a tenant's. The orchestrator is a
// platform concern, so its values live in the receiver's Deployment
// and are read once at boot. The receiver's environment is the
// right home for a switch like this because the receiver already
// treats its environment as the boot contract: a value that is
// missing or wrong fails the boot, loudly, instead of surfacing as
// a failed delivery an hour later.
const (
	// EnvSystemDatabaseURL names the DSN of the DBOS system
	// database. The system tables live in the receiver's own
	// database, so this value is the receiver's database, not a
	// second one. The receiver proves that at boot: see
	// VerifySystemDatabase.
	EnvSystemDatabaseURL = "BOOP_DBOS_SYSTEM_DATABASE_URL"
	// EnvApplicationName names the application in the system
	// tables. It is what an operator sees in a query against
	// `dbos.workflow_status`, so it is worth naming rather than
	// leaving to a default nobody sees.
	EnvApplicationName = "BOOP_DBOS_APPLICATION_NAME"
	// EnvApplicationVersion carries the pinned application version.
	// It is one value for the whole phase; see
	// DefaultApplicationVersion.
	EnvApplicationVersion = "BOOP_DBOS_APPLICATION_VERSION"
)

const (
	// DefaultApplicationName is the application's name in the system
	// tables when the environment does not name one. It matches the
	// receiver's own name, so a row in `dbos.workflow_status` is
	// obviously the receiver's.
	DefaultApplicationName = "boop-receiver"
	// DefaultApplicationVersion is the pinned application version
	// for phase 1.
	//
	// It is a word and not a semver on purpose. A semver invites a
	// bump on every release, and a bump strands every workflow that
	// is parked under the old one: the new executor will not claim
	// it, and the phase has no fork runbook. A code change inside
	// the phase uses `dbos.Patch` instead, which is what the pinned
	// version is for.
	DefaultApplicationVersion = "phase1"
	// Schema is the DBOS system schema. It is not configurable:
	// the system tables live in the receiver's own database under
	// one name, and a second name would be a second thing to keep
	// in step.
	Schema = "dbos"
)

// Config is the orchestrator's wiring, resolved at boot.
//
// The zero value is not usable: the system database URL has no
// default, because there is no safe one. Everything else has a
// default, and FromEnv applies it.
type Config struct {
	// SystemDatabaseURL is the DSN of the DBOS system database. It
	// is the receiver's own database (decision D1). Empty is a
	// boot failure when the orchestrator is on.
	SystemDatabaseURL string
	// ApplicationName is the application's name in the system
	// tables. Empty means DefaultApplicationName.
	ApplicationName string
	// ApplicationVersion is the pinned application version. Empty
	// means DefaultApplicationVersion.
	ApplicationVersion string
	// Schema is the DBOS system schema. Empty means Schema.
	Schema string
}

// FromEnv builds the config from three environment values.
//
// The values are passed in rather than read here so the wiring is
// testable without touching the process environment, and so the
// names of the variables live in one place: the caller reads the
// environment and this function decides what the values mean.
//
// An empty application name or version takes its default. An empty
// system database URL does not: there is nothing to fall back to,
// and Validate refuses it.
func FromEnv(systemDatabaseURL, applicationName, applicationVersion string) Config {
	cfg := Config{
		SystemDatabaseURL:  strings.TrimSpace(systemDatabaseURL),
		ApplicationName:    strings.TrimSpace(applicationName),
		ApplicationVersion: strings.TrimSpace(applicationVersion),
		Schema:             Schema,
	}
	if cfg.ApplicationName == "" {
		cfg.ApplicationName = DefaultApplicationName
	}
	if cfg.ApplicationVersion == "" {
		cfg.ApplicationVersion = DefaultApplicationVersion
	}
	return cfg
}

// Validate reports whether the wiring can be used.
//
// The error names the variable that is missing, because the reader
// is an operator at a boot failure and the variable is the one thing
// they need.
func (c Config) Validate() error {
	if c.SystemDatabaseURL == "" {
		return fmt.Errorf("%s is required: the DBOS system tables live in the receiver's own database, and the receiver has to name it", EnvSystemDatabaseURL)
	}
	if c.ApplicationName == "" {
		return fmt.Errorf("%s is required (the default is %s, so this only fires when the value is whitespace)", EnvApplicationName, DefaultApplicationName)
	}
	if c.ApplicationVersion == "" {
		return fmt.Errorf("%s is required (the default is %s, so this only fires when the value is whitespace)", EnvApplicationVersion, DefaultApplicationVersion)
	}
	if c.Schema == "" {
		return fmt.Errorf("the DBOS system schema is required (it is %s)", Schema)
	}
	return nil
}
