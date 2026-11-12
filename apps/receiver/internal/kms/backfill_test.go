package kms

import (
	"bytes"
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
	// profiles is index-aligned with profileSlots; a nil entry is a
	// profile row with no key.
	profiles     map[string][][]byte
	profileSlots map[string][]string
	updates      int
	// onTenantRead runs once after the first tenant-column read,
	// simulating a concurrent writer landing between the backfill's read
	// and its compare-and-set update.
	onTenantRead func()
	// onSecretRead does the same after the tenant-secret read.
	onSecretRead func()
	// onProfileRead does the same after the provider-profile read.
	onProfileRead func()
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
	if f.onTenantRead != nil {
		f.onTenantRead()
		f.onTenantRead = nil
	}
	return b[0], b[1], b[2], nil
}

func (f *fakeBackfillStore) UpdateTenantEncryptedBlobs(_ context.Context, id string, oldClient, oldWebhook, oldOpenRouter, client, webhook, openrouter []byte) (bool, error) {
	b := f.tenants[id]
	if !bytes.Equal(b[0], oldClient) || !bytes.Equal(b[1], oldWebhook) || !bytes.Equal(b[2], oldOpenRouter) {
		return false, nil
	}
	f.tenants[id] = [3][]byte{client, webhook, openrouter}
	f.updates++
	return true, nil
}

func (f *fakeBackfillStore) ListTenantSecretEncs(_ context.Context, id string) ([]string, [][]byte, error) {
	// Copy so a concurrent write between read and update is visible to
	// the CAS, the way a real query's result set is a snapshot.
	encs := make([][]byte, len(f.secrets[id]))
	copy(encs, f.secrets[id])
	kinds := f.kinds[id]
	if f.onSecretRead != nil {
		f.onSecretRead()
		f.onSecretRead = nil
	}
	return kinds, encs, nil
}

func (f *fakeBackfillStore) UpdateTenantSecretEnc(_ context.Context, id, kind string, oldEnc, enc []byte) (bool, error) {
	for i, k := range f.kinds[id] {
		if k != kind {
			continue
		}
		if !bytes.Equal(f.secrets[id][i], oldEnc) {
			return false, nil
		}
		f.secrets[id][i] = enc
		f.updates++
		return true, nil
	}
	return false, nil
}

func (f *fakeBackfillStore) ListProviderProfileEncs(_ context.Context, id string) ([]string, [][]byte, error) {
	encs := make([][]byte, len(f.profiles[id]))
	copy(encs, f.profiles[id])
	slots := f.profileSlots[id]
	if f.onProfileRead != nil {
		f.onProfileRead()
		f.onProfileRead = nil
	}
	return slots, encs, nil
}

func (f *fakeBackfillStore) UpdateProviderProfileEnc(_ context.Context, id, slot string, oldEnc, enc []byte) (bool, error) {
	for i, s := range f.profileSlots[id] {
		if s != slot {
			continue
		}
		if !bytes.Equal(f.profiles[id][i], oldEnc) {
			return false, nil
		}
		f.profiles[id][i] = enc
		f.updates++
		return true, nil
	}
	return false, nil
}

type testProvider struct{}

func (testProvider) Name() string  { return "test" }
func (testProvider) Sealing() bool { return true }
func (testProvider) Encrypt(_ context.Context, p []byte) ([]byte, error) {
	return append([]byte("ct:"), p...), nil
}
func (testProvider) Decrypt(_ context.Context, c []byte) ([]byte, error) {
	return []byte(strings.TrimPrefix(string(c), "ct:")), nil
}

func TestBackfillSealsLegacyPlaintext(t *testing.T) {
	ctx := context.Background()
	sealed, err := Seal(ctx, testProvider{}, []byte("already"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{
			"a": {sealed, []byte("webhook"), []byte("openrouter")},
			"b": {nil, nil, nil},
		},
		kinds:        map[string][]string{"a": {"openrouter"}, "b": nil},
		secrets:      map[string][][]byte{"a": {[]byte("tenant-key")}},
		profileSlots: map[string][]string{"a": {"review"}},
		profiles:     map[string][][]byte{"a": {[]byte("provider-key")}},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(ctx, store, testProvider{}, log)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if counts.Tenants != 1 || counts.TenantSecrets != 1 || counts.ProviderProfile != 1 {
		t.Fatalf("counts = %+v, want 1 tenant + 1 secret + 1 provider profile", counts)
	}
	// The migration's contract is that every rewritten row is readable
	// by Open under the same provider; IsSealed alone would pass even if
	// the envelope framing and Open disagreed.
	wantPlaintext := []string{"already", "webhook", "openrouter"}
	for i, blob := range store.tenants["a"] {
		if !IsSealed(blob) {
			t.Errorf("tenant column %d not sealed: %q", i, blob)
		}
		got, err := Open(ctx, testProvider{}, blob)
		if err != nil || string(got) != wantPlaintext[i] {
			t.Errorf("tenant column %d open = %q, %v; want %q", i, got, err, wantPlaintext[i])
		}
	}
	if !IsSealed(store.secrets["a"][0]) {
		t.Errorf("tenant secret not sealed: %q", store.secrets["a"][0])
	}
	if got, err := Open(ctx, testProvider{}, store.secrets["a"][0]); err != nil || string(got) != "tenant-key" {
		t.Errorf("tenant secret open = %q, %v; want tenant-key", got, err)
	}
	// A provider profile key sealed by an earlier noop boot must be
	// rewrapped too, or kms.Open rejects it under the sealing provider.
	if !IsSealed(store.profiles["a"][0]) {
		t.Fatalf("provider profile key not sealed: %q", store.profiles["a"][0])
	}
	if got, err := Open(ctx, testProvider{}, store.profiles["a"][0]); err != nil || string(got) != "provider-key" {
		t.Errorf("provider profile open = %q, %v; want provider-key", got, err)
	}

	// Idempotent: a second run finds nothing plaintext.
	before := store.updates
	counts, err = Backfill(ctx, store, testProvider{}, log)
	if err != nil || counts.Tenants != 0 || counts.TenantSecrets != 0 || counts.ProviderProfile != 0 {
		t.Fatalf("second run = %+v, %v", counts, err)
	}
	if store.updates != before {
		t.Errorf("second run wrote %d rows", store.updates-before)
	}
}

func TestBackfillSkipsConcurrentlyUpdatedSecret(t *testing.T) {
	newer, err := Seal(context.Background(), testProvider{}, []byte("newer"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{"a": {nil, nil, nil}},
		kinds:   map[string][]string{"a": {"openrouter"}},
		secrets: map[string][][]byte{"a": {[]byte("older")}},
	}
	// A tenant PUT lands after the backfill reads the secret row and
	// before its compare-and-set update.
	store.onSecretRead = func() { store.secrets["a"][0] = newer }

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, testProvider{}, log)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if counts.TenantSecrets != 0 {
		t.Errorf("counts = %+v, want no secret sealed", counts)
	}
	if !bytes.Equal(store.secrets["a"][0], newer) {
		t.Errorf("concurrent value overwritten: %q", store.secrets["a"][0])
	}
}

func TestBackfillSkipsConcurrentlyUpdatedProviderProfile(t *testing.T) {
	newer, err := Seal(context.Background(), testProvider{}, []byte("newer"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants:      map[string][3][]byte{"a": {nil, nil, nil}},
		profileSlots: map[string][]string{"a": {"review"}},
		profiles:     map[string][][]byte{"a": {[]byte("older")}},
	}
	// A tenant PUT lands after the backfill reads the profile row and
	// before its compare-and-set update.
	store.onProfileRead = func() { store.profiles["a"][0] = newer }

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, testProvider{}, log)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if counts.ProviderProfile != 0 {
		t.Errorf("counts = %+v, want no profile sealed", counts)
	}
	if !bytes.Equal(store.profiles["a"][0], newer) {
		t.Errorf("concurrent value overwritten: %q", store.profiles["a"][0])
	}
}

func TestBackfillSkipsConcurrentlyUpdatedTenantColumns(t *testing.T) {
	newer, err := Seal(context.Background(), testProvider{}, []byte("newer"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{"a": {[]byte("older"), nil, nil}},
		kinds:   map[string][]string{"a": nil},
		secrets: map[string][][]byte{"a": nil},
	}
	// An onboarding write lands after the backfill read.
	store.onTenantRead = func() {
		b := store.tenants["a"]
		b[0] = newer
		store.tenants["a"] = b
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, testProvider{}, log)
	if err != nil {
		t.Fatalf("backfill: %v", err)
	}
	if counts.Tenants != 0 {
		t.Errorf("counts = %+v, want no tenant sealed", counts)
	}
	if !bytes.Equal(store.tenants["a"][0], newer) {
		t.Errorf("concurrent value overwritten: %q", store.tenants["a"][0])
	}
}

func TestBackfillIsNoopForNoopProvider(t *testing.T) {
	store := &fakeBackfillStore{
		tenants:      map[string][3][]byte{"a": {[]byte("plain"), nil, nil}},
		kinds:        map[string][]string{"a": nil},
		secrets:      map[string][][]byte{"a": nil},
		profileSlots: map[string][]string{"a": {"review"}},
		profiles:     map[string][][]byte{"a": {[]byte("provider-key")}},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	counts, err := Backfill(context.Background(), store, NewNoop(), log)
	if err != nil || counts.Tenants != 0 || counts.TenantSecrets != 0 || counts.ProviderProfile != 0 {
		t.Fatalf("noop backfill = %+v, %v", counts, err)
	}
	if store.updates != 0 {
		t.Errorf("noop backfill wrote %d rows", store.updates)
	}
}

func TestSealedRowsCountsEnvelopes(t *testing.T) {
	sealed, err := Seal(context.Background(), testProvider{}, []byte("x"))
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeBackfillStore{
		tenants: map[string][3][]byte{
			"a": {sealed, []byte("plain"), nil},
			"b": {nil, nil, nil},
		},
		kinds:        map[string][]string{"a": {"openrouter"}},
		secrets:      map[string][][]byte{"a": {sealed}},
		profileSlots: map[string][]string{"a": {"review", "classification"}},
		profiles:     map[string][][]byte{"a": {sealed, []byte("plain-provider-key")}},
	}
	n, err := SealedRows(context.Background(), store)
	if err != nil {
		t.Fatalf("sealed rows: %v", err)
	}
	// One tenant column + one tenant secret + one provider profile key.
	if n != 3 {
		t.Errorf("sealed rows = %d, want 3", n)
	}
}
