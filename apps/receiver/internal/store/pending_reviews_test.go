package store

import (
	"context"
	"errors"
	"testing"
)

// BOOP-303: the coalesced mid-run push is one row per PR, newest head
// wins, and a delete only lands on the SHA it names.

func TestBOOP303_PendingReviewUpsertNewestWins(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	first := PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        "aaaaaaa",
		BaseRef:        "main",
		InstallationID: 123,
	}
	if err := s.UpsertPendingReview(ctx, first); err != nil {
		t.Fatalf("upsert first: %v", err)
	}
	second := first
	second.HeadSHA = "bbbbbbb"
	second.TenantID = "acme-2"
	if err := s.UpsertPendingReview(ctx, second); err != nil {
		t.Fatalf("upsert second: %v", err)
	}
	got, err := s.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.HeadSHA != "bbbbbbb" {
		t.Errorf("head = %q, want the newest bbbbbbb", got.HeadSHA)
	}
	if got.TenantID != "acme-2" {
		t.Errorf("tenant = %q, want acme-2", got.TenantID)
	}
}

func TestBOOP303_PendingReviewDeleteIsHeadGuarded(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	p := PendingReview{
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        "bbbbbbb",
		BaseRef:        "main",
		InstallationID: 123,
	}
	if err := s.UpsertPendingReview(ctx, p); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// A stale dispatch deleting the older SHA must not remove the row.
	if err := s.DeletePendingReview(ctx, "acme", "boop", 7, "aaaaaaa"); err != nil {
		t.Fatalf("stale delete: %v", err)
	}
	if _, err := s.GetPendingReview(ctx, "acme", "boop", 7); err != nil {
		t.Fatalf("row should survive a stale delete: %v", err)
	}
	if err := s.DeletePendingReview(ctx, "acme", "boop", 7, "bbbbbbb"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := s.GetPendingReview(ctx, "acme", "boop", 7); !errors.Is(err, ErrUnknownPendingReview) {
		t.Fatalf("get after delete err = %v, want ErrUnknownPendingReview", err)
	}
}

func TestBOOP303_PendingReviewDeleteRejectsAnEmptySHA(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.DeletePendingReview(ctx, "acme", "boop", 7, ""); !errors.Is(err, ErrEmptyPendingReviewKey) {
		t.Fatalf("delete err = %v, want ErrEmptyPendingReviewKey", err)
	}
	if err := s.DeletePendingReview(ctx, "", "boop", 7, "bbbbbbb"); !errors.Is(err, ErrEmptyPendingReviewKey) {
		t.Fatalf("empty owner err = %v, want ErrEmptyPendingReviewKey", err)
	}
}

func TestBOOP303_PendingReviewRejectsBadCoordinates(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	bad := []PendingReview{
		{Owner: "", Repo: "boop", PRNumber: 1, HeadSHA: "aaaaaaa", BaseRef: "main", InstallationID: 1},
		{Owner: "acme", Repo: "", PRNumber: 1, HeadSHA: "aaaaaaa", BaseRef: "main", InstallationID: 1},
		{Owner: "acme", Repo: "boop", PRNumber: 0, HeadSHA: "aaaaaaa", BaseRef: "main", InstallationID: 1},
		{Owner: "acme", Repo: "boop", PRNumber: 1, HeadSHA: "", BaseRef: "main", InstallationID: 1},
		{Owner: "acme", Repo: "boop", PRNumber: 1, HeadSHA: "aaaaaaa", BaseRef: "", InstallationID: 1},
		{Owner: "acme", Repo: "boop", PRNumber: 1, HeadSHA: "aaaaaaa", BaseRef: "main", InstallationID: 0},
	}
	for i, p := range bad {
		if err := s.UpsertPendingReview(ctx, p); err == nil {
			t.Errorf("case %d: expected an error for %+v", i, p)
		}
	}
}
