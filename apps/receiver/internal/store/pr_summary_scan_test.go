package store

import (
	"database/sql"
	"errors"
	"testing"
)

type prSummaryErrorScanner struct{ err error }

func (s prSummaryErrorScanner) Scan(...any) error { return s.err }

// Scanner errors can be checked without opening Postgres. Only no-rows maps to
// summary absence; outages and conversion errors must not look like a miss.
func TestPRSummaryScanErrors(t *testing.T) {
	broken := errors.New("database unavailable")
	for _, tc := range []struct {
		name string
		err  error
		want error
	}{
		{"absent", sql.ErrNoRows, ErrUnknownPRSummary},
		{"store failure", broken, broken},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := scanPRSummary(prSummaryErrorScanner{tc.err})
			if !errors.Is(err, tc.want) {
				t.Fatalf("error = %v, want %v", err, tc.want)
			}
			if tc.err != sql.ErrNoRows && errors.Is(err, ErrUnknownPRSummary) {
				t.Fatal("store failure became summary absence")
			}
		})
	}
}
