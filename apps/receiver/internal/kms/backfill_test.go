package kms

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"
)

type fakeBackfillStore struct {
	tenants map[string][3][]byte
	secrets map[string][][]byte // encs, index-aligned with kinds
	kinds   map[string][]string
	updates int
}

func (f *fakeBackfillStore) ListTenantIDs(context.Context) ([]string, error) {
	var ids []string
	for id := range f.tenants {
		ids = append(ids, id)
	}
	return ids, nil
}

func (f *fakeBackfillStore) TenantEncryptedBlobs(_ context.Context, id string) ([]byte, []byte, []byte, error) {
	b := f.tenants[id]
	return b[0], b[1], b[2], nil
}

func (f *fakeBackfillStore) UpdateTenantEncryptedBlobs(_ context.Context, id string, client, webhook, openrouter []byte) error {
	f.tenants[id] = [3][]byte{client, webhook, openrouter}
	f.updates++
	return nil
}

func (f *fakeBackfillStore) ListTenantSecretEncs(_ context.Context, id string) ([]string, [][]byte, error) {
	return f.kinds[id], f.secrets[id], nil
}

func (f *fakeBackfillStore) UpdateTenantSecretEnc(_ context.Context, id, kind string, enc []byte) error {
	for i, k := range f.kinds[id] {
		if k == kind {
			f.secrets[id][i] = enc
		}
	}
	f.updates++
	return nil
}

type testProvider struct{}

func (testProvider) Name() string { return "test" }
func (testProvider) Encrypt(_ context.Context, p []byte) ([]byte, error) {
	return append([]byte("ct:"), p...), nil
}
func (testProvider) Decrypt(_ context.Context, c []byte) ([]byte, error) {
	return []byte(strings.TrimPrefix(string(c), "ct:")), nil
}

func TestBackfillSealsLegacyPlaintext(t *testing.T) {
	sealed, err := Seal(context.Background(), testProvider{}, []byte("already"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{
			"a": {sealed, []byte("webhook"), []byte("openrouter")},
			"b": {nil, nil, nil},
		},
		kinds:   map[string][]string{"a": {"openrouter"}, "b": nil},
		secrets: map[string][][]byte{"a": {[]byte("tenant-key")}},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, testProvider{}, log)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if counts.Tenants != 1 || counts.TenantSecrets != 1 {
		t.Fatalf("counts = %+v, want 1 tenant + 1 secret", counts)
	}
	for i, blob := range store.tenants["a"] {
		if !IsSealed(blob) {
			t.Errorf("tenant column %d not sealed: %q", i, blob)
		}
	}
	if !IsSealed(store.secrets["a"][0]) {
		t.Errorf("tenant secret not sealed: %q", store.secrets["a"][0])
	}

	// Idempotent: a second run finds nothing plaintext.
	before := store.updates
	counts, err = Backfill(context.Background(), store, testProvider{}, log)
	if err != nil || counts.Tenants != 0 || counts.TenantSecrets != 0 {
		t.Fatalf("second run = %+v, %v", counts, err)
	}
	if store.updates != before {
		t.Errorf("second run wrote %d rows", store.updates-before)
	}
}

func TestBackfillIsNoopForNoopProvider(t *testing.T) {
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{"a": {[]byte("plain"), nil, nil}},
		kinds:   map[string][]string{"a": nil},
		secrets: map[string][][]byte{"a": nil},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, NewNoop(), log)
	if err != nil || counts.Tenants != 0 || counts.TenantSecrets != 0 {
		t.Fatalf("noop backfill = %+v, %v", counts, err)
	}
	if store.updates != 0 {
		t.Errorf("noop backfill wrote %d rows", store.updates)
	}
}
