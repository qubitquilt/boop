package workflow

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// SystemDatabase is the receiver's own connection to its database.
//
// It is an interface so the check can be handed the store's pool
// without this package depending on the store package. *sql.DB
// satisfies it.
type SystemDatabase interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// VerifySystemDatabase proves the DBOS system tables live in the
// receiver's own database.
//
// This is the check behind "no second database, no second DSN". It
// is not a convention, because the alternative breaks silently. The
// receiver enqueues inside its own transaction (the spike's check 0
// measured it), and a transaction on one database cannot enqueue
// into another. A system database that lived elsewhere would make
// the run row and the workflow two different commits: the run would
// commit and the workflow would never exist, which is the exact gap
// the reconcile sweep used to close. The sweep is deleted, so the
// gap has to be impossible rather than repaired.
//
// The check asks the receiver's own connection whether the system
// tables are visible from it. They are visible when they are in the
// same database. They are invisible when they are in another one.
//
// It runs after the context is launched, because the system tables
// are created by the launch: before it, the answer would be "no" for
// a correct configuration too.
func VerifySystemDatabase(ctx context.Context, db SystemDatabase, schema string) error {
	if db == nil {
		return errors.New("the receiver has no database connection, so the DBOS system tables cannot be in its database")
	}
	if schema == "" {
		schema = Schema
	}
	// The name is schema-qualified, so the connection's search_path
	// cannot hide the answer, and the parameter is cast to text so
	// Postgres does not have to infer the type of a bare argument.
	var table sql.NullString
	if err := db.QueryRowContext(ctx,
		`SELECT to_regclass($1::text)::text`, schema+".workflow_status",
	).Scan(&table); err != nil {
		return fmt.Errorf("the DBOS system tables are not visible from the receiver's database: %w", err)
	}
	if !table.Valid || table.String == "" {
		return fmt.Errorf(
			"the DBOS system tables are not in the receiver's own database (looked for %s.workflow_status): the enqueue rides the receiver's transaction, and a transaction on one database cannot enqueue into another",
			schema,
		)
	}
	return nil
}
