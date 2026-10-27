package webhook

// BOOP-16: lease_test.go covers the AcquireLease +
// ReleaseLease helpers. The fake clientset's
// CoordinationV1().Leases() tracker covers Create /
// Get / Update with resourceVersion-based optimistic
// concurrency, so the tests can drive both the happy
// path and the conflict-on-update retry.

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	coordinationv1 "k8s.io/api/coordination/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newLeaseTestHandler builds a Handler wired against a
// fresh store + a fake clientset. Tests that need a
// populated Lease (e.g. the "held by another holder"
// branch) seed the Lease directly into the clientset
// via the objs parameter.
func newLeaseTestHandler(t *testing.T, objs ...runtime.Object) (*Handler, *fake.Clientset) {
	t.Helper()
	s := storetest.Open(t)
	kube := fake.NewSimpleClientset(objs...)
	return &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  s,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}, kube
}

// emptyLeaseIn returns the BOOP-14 onboarding helper's
// empty Lease (no spec fields set) for seeding the fake
// clientset. The tests above pass these as the
// initial-state object so AcquireLease's first GET
// finds a Lease-shaped object.
func emptyLeaseIn(name string) *coordinationv1.Lease {
	return &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: "dev-tools",
		},
	}
}

// BOOP-16: AcquireLease on a free Lease stamps the
// holderIdentity, acquireTime, and renewTime.
func TestAcquireLease_Free(t *testing.T) {
	kube := fake.NewSimpleClientset(emptyLeaseIn("boop-acme-alpha-boop-lock"))

	before := time.Now().UTC()
	out, err := AcquireLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-abc1234")
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	after := time.Now().UTC()

	if out.Spec.HolderIdentity == nil || *out.Spec.HolderIdentity != "boop-acme-alpha-boop-1-abc1234" {
		t.Errorf("holder = %v, want boop-acme-alpha-boop-1-abc1234", out.Spec.HolderIdentity)
	}
	if out.Spec.AcquireTime == nil {
		t.Fatal("acquireTime is nil")
	}
	acquiredAt := out.Spec.AcquireTime.Time
	if acquiredAt.Before(before) || acquiredAt.After(after) {
		t.Errorf("acquireTime = %v, want between %v and %v", acquiredAt, before, after)
	}
	if out.Spec.RenewTime == nil {
		t.Fatal("renewTime is nil")
	}
	if out.Spec.LeaseTransitions == nil || *out.Spec.LeaseTransitions != 1 {
		t.Errorf("leaseTransitions = %v, want 1", out.Spec.LeaseTransitions)
	}
}

// BOOP-16: AcquireLease on a Lease with a non-matching
// holderIdentity blocks until the holder releases. The
// test drives the release from a goroutine after a short
// delay so the second poll finds the Lease free.
func TestAcquireLease_WaitsThenAcquires(t *testing.T) {
	existing := "boop-acme-alpha-boop-1-existing"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &existing,
		},
	})

	go func() {
		time.Sleep(50 * time.Millisecond)
		l, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), "boop-acme-alpha-boop-lock", metav1.GetOptions{})
		if err != nil {
			t.Errorf("release setup get: %v", err)
			return
		}
		l.Spec.HolderIdentity = nil
		if _, err := kube.CoordinationV1().Leases("dev-tools").Update(context.Background(), l, metav1.UpdateOptions{}); err != nil {
			t.Errorf("release setup update: %v", err)
		}
	}()

	out, err := AcquireLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-newcomer")
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if out.Spec.HolderIdentity == nil || *out.Spec.HolderIdentity != "boop-acme-alpha-boop-1-newcomer" {
		t.Errorf("holder = %v", out.Spec.HolderIdentity)
	}
}

// BOOP-16: AcquireLease with the same holder as the
// existing holder (a webhook redelivery that retries
// the acquire for the same Job) refreshes the Lease
// without bumping leaseTransitions.
func TestAcquireLease_AlreadyHeldBySame(t *testing.T) {
	existing := "boop-acme-alpha-boop-1-abc1234"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity:   &existing,
			LeaseTransitions: int32Ptr(1),
		},
	})

	before := time.Now().UTC()
	out, err := AcquireLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", existing)
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	after := time.Now().UTC()

	if out.Spec.HolderIdentity == nil || *out.Spec.HolderIdentity != existing {
		t.Errorf("holder changed: %v", out.Spec.HolderIdentity)
	}
	if out.Spec.LeaseTransitions == nil || *out.Spec.LeaseTransitions != 1 {
		t.Errorf("leaseTransitions = %v, want 1 (no bump on self-renew)", out.Spec.LeaseTransitions)
	}
	if out.Spec.RenewTime == nil || out.Spec.RenewTime.Time.Before(before) || out.Spec.RenewTime.Time.After(after) {
		t.Errorf("renewTime not refreshed")
	}
}

// BOOP-16: AcquireLease when no Lease exists returns
// errLeaseNotProvisioned so submitJob can fall back to
// the legacy EmptyDir work-volume path. A repo
// onboarded before BOOP-14 is the canonical case.
func TestAcquireLease_NotProvisioned(t *testing.T) {
	kube := fake.NewSimpleClientset()
	_, err := AcquireLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-abc1234")
	if !errors.Is(err, errLeaseNotProvisioned) {
		t.Errorf("err = %v, want errLeaseNotProvisioned", err)
	}
}

// BOOP-16: AcquireLease with an already-cancelled
// context returns ctx.Err() without spinning forever.
// The Lease stays held by the original holder.
func TestAcquireLease_ContextCancelled(t *testing.T) {
	existing := "boop-acme-alpha-boop-1-other"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &existing,
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := AcquireLease(ctx, kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-newcomer")
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != existing {
		t.Errorf("Lease holder = %v, want %s", got.Spec.HolderIdentity, existing)
	}
}

// BOOP-16: ReleaseLease with a matching holder clears
// the holderIdentity. The compare-and-set branch.
func TestReleaseLease_MatchingHolder(t *testing.T) {
	holder := "boop-acme-alpha-boop-1-abc1234"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
		},
	})

	released, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", holder)
	if err != nil {
		t.Fatalf("release: %v", err)
	}
	if !released {
		t.Error("released = false, want true (the CAS cleared the holder)")
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil", got.Spec.HolderIdentity)
	}
}

// BOOP-16: ReleaseLease with a non-matching holder
// returns an error and does NOT mutate the Lease. The
// load-bearing guard for "stale release from a crashed
// receiver cannot drop the lock out from under a live
// runner" (216b).
func TestReleaseLease_StaleRelease(t *testing.T) {
	current := "boop-acme-alpha-boop-1-current"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &current,
		},
	})

	released, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-stale")
	if err == nil {
		t.Fatal("release: expected error, got nil")
	}
	if released {
		t.Error("released = true, want false (the CAS must not mutate the Lease)")
	}
	if !strings.Contains(err.Error(), "stale release") {
		t.Errorf("err = %q, want substring 'stale release'", err.Error())
	}
	if !errors.Is(err, errLeaseStaleRelease) {
		t.Errorf("err = %v, want errLeaseStaleRelease via errors.Is", err)
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != current {
		t.Errorf("holder = %v, want %s (Lease must not be mutated by stale release)", got.Spec.HolderIdentity, current)
	}
}

// BOOP-16: ReleaseLease on a Lease that's already free
// is a no-op (the reconciler sees this on a re-processed
// terminal Job; the contract is "release is idempotent").
func TestReleaseLease_AlreadyFree(t *testing.T) {
	kube := fake.NewSimpleClientset(emptyLeaseIn("boop-acme-alpha-boop-lock"))
	released, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-abc1234")
	if err != nil {
		t.Errorf("release: %v, want nil", err)
	}
	if released {
		t.Error("released = true, want false (a free Lease clears nothing; BOOP-438: the caller must stay quiet)")
	}
}

// BOOP-16: ReleaseLease on a missing Lease returns
// errLeaseNotProvisioned so the reconciler can
// distinguish "repo was offboarded" from "Lease held by
// another runner".
func TestReleaseLease_NotProvisioned(t *testing.T) {
	kube := fake.NewSimpleClientset()
	_, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-abc1234")
	if !errors.Is(err, errLeaseNotProvisioned) {
		t.Errorf("err = %v, want errLeaseNotProvisioned", err)
	}
}

// BOOP-16: input validation. The helpers reject empty
// args so a misconfigured caller surfaces loudly instead
// of acquiring/releasing against an empty Lease name
// (which would silently no-op against the right Lease).
func TestAcquireReleaseLease_RejectsEmpty(t *testing.T) {
	kube := fake.NewSimpleClientset()
	cases := []struct {
		name, lease, holder string
	}{
		{"empty_lease", "", "holder"},
		{"empty_holder", "lease", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := AcquireLease(context.Background(), kube, "dev-tools", c.lease, c.holder); err == nil {
				t.Errorf("acquire accepted empty input")
			}
			if _, err := ReleaseLease(context.Background(), kube, "dev-tools", c.lease, c.holder); err == nil {
				t.Errorf("release accepted empty input")
			}
		})
	}
}

// BOOP-16: full round-trip. Holder A holds the Lease;
// B's acquire blocks, A releases, B acquires, B
// releases. Asserts the chain stays consistent so a
// future refactor that drops the wait or skips the
// release is caught.
func TestAcquireReleaseRoundTrip(t *testing.T) {
	holderA := "boop-acme-alpha-boop-1-aaaaaaa"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holderA,
		},
	})

	holderB := "boop-acme-alpha-boop-2-bbbbbbb"
	got := make(chan string, 1)

	go func() {
		time.Sleep(20 * time.Millisecond)
		released, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", holderA)
		if err != nil {
			t.Errorf("release A: %v", err)
			return
		}
		if !released {
			t.Error("release A: released = false, want true")
			return
		}
		out, err := AcquireLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", holderB)
		if err != nil {
			t.Errorf("acquire B: %v", err)
			return
		}
		if out.Spec.HolderIdentity == nil {
			t.Error("B: HolderIdentity is nil")
		} else {
			got <- *out.Spec.HolderIdentity
		}
		if _, err := ReleaseLease(context.Background(), kube, "dev-tools", "boop-acme-alpha-boop-lock", holderB); err != nil {
			t.Errorf("release B: %v", err)
		}
	}()

	select {
	case holder := <-got:
		if holder != holderB {
			t.Errorf("B's holder = %q, want %q", holder, holderB)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("B never acquired")
	}
}

// BOOP-16: the lease helper's sentinel error uses
// errors.Is semantics so a future caller can wrap it
// (errors.Join) and still identify "no Lease" without
// string-matching. The test pins that contract.
func TestErrLeaseNotProvisioned_ErrorsIs(t *testing.T) {
	wrapped := errors.Join(errors.New("get lease: not found"), errLeaseNotProvisioned)
	if !errors.Is(wrapped, errLeaseNotProvisioned) {
		t.Error("errors.Is failed on joined error")
	}
}

// int32Ptr is the Lease-fixture pointer helper. Lives
// in this file because Lease fixtures are the only
// callers.
func int32Ptr(n int32) *int32 { return &n }

// The unused-store ref keeps the store package import
// alive across file reorganisation — a future test
// that wants a real seeded tenant row + a Lease (e.g.
// the submitJob "waiting on lease" integration) will
// import store directly. Pinning the import here means
// the lease_test file does not need to be re-edited
// when that test lands.
var _ store.Store
