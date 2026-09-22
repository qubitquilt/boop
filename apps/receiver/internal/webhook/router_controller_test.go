package webhook

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-240: ingressRouteHost normalises a PUBLIC_API_URL
// into the bare hostname an IngressRoute's Host() matcher
// expects. Empty input falls back to a placeholder; URL
// inputs lose the scheme and path.
func TestIngressRouteHost(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", "boop.invalid"},
		{"https://boop.qubitquilt.dev", "boop.qubitquilt.dev"},
		{"http://boop.example.com", "boop.example.com"},
		{"https://boop.example.com/", "boop.example.com"},
		{"https://boop.example.com/some/path", "boop.example.com"},
		{"boop.example.com", "boop.example.com"},
	}
	for _, c := range cases {
		if got := ingressRouteHost(c.in); got != c.want {
			t.Errorf("ingressRouteHost(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// BOOP-240: the webhook host is where per-tenant IngressRoutes are
// stamped. BOOP_WEBHOOK_HOST splits the webhook surface onto its own
// subdomain; without it the controller falls back to PUBLIC_API_URL.
func TestWebhookHostFromEnv(t *testing.T) {
	cases := []struct {
		name          string
		webhookHost   string
		publicAPIURL  string
		want          string
	}{
		{"dedicated wins", "https://hooks.booppr.com", "https://api.booppr.com", "hooks.booppr.com"},
		{"falls back to public api", "", "https://api.booppr.com", "api.booppr.com"},
		{"empty webhook host falls back", "  ", "https://api.booppr.com", "api.booppr.com"},
		{"neither set", "", "", "boop.invalid"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			getenv := func(key string) string {
				switch key {
				case "BOOP_WEBHOOK_HOST":
					return c.webhookHost
				case "PUBLIC_API_URL":
					return c.publicAPIURL
				}
				return ""
			}
			if got := ingressRouteHost(webhookHostFromEnv(getenv)); got != c.want {
				t.Errorf("webhookHostFromEnv() = %q, want %q", got, c.want)
			}
		})
	}
}

// BOOP-240: the IngressRoute CR the controller emits
// matches the static ingressroute.yaml shape. Lock the
// host, path, service, and middleware fields so a refactor
// does not silently break the routing contract.
func TestIngressRouteResource_Shape(t *testing.T) {
	opts := ingressRouteControllerOptions{
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
	}
	r := newIngressRouteReconciler(opts)
	obj := r.ingressRouteResource("acme")

	if got, want := obj.GetAPIVersion(), "traefik.io/v1alpha1"; got != want {
		t.Errorf("apiVersion = %q, want %q", got, want)
	}
	if got, want := obj.GetKind(), "IngressRoute"; got != want {
		t.Errorf("kind = %q, want %q", got, want)
	}
	if got, want := obj.GetName(), "boop-webhook-acme"; got != want {
		t.Errorf("name = %q, want %q", got, want)
	}
	if got, want := obj.GetNamespace(), "dev-tools"; got != want {
		t.Errorf("namespace = %q, want %q", got, want)
	}

	labels := obj.GetLabels()
	if labels[ingressRouteManagedByLabel] != ingressRouteManagedByValue {
		t.Errorf("missing managed-by label: %v", labels)
	}
	if labels[ingressRouteTenantLabel] != "acme" {
		t.Errorf("missing tenant label: %v", labels)
	}
	if labels[ingressRouteComponentLabel] != ingressRouteComponentValue {
		t.Errorf("missing component label: %v", labels)
	}

	spec, ok := obj.Object["spec"].(map[string]any)
	if !ok {
		t.Fatalf("spec is not a map: %T", obj.Object["spec"])
	}
	entryPoints, _ := spec["entryPoints"].([]any)
	if len(entryPoints) != 1 || entryPoints[0] != "websecure" {
		t.Errorf("entryPoints = %v, want [websecure]", entryPoints)
	}
	routes, ok := spec["routes"].([]any)
	if !ok || len(routes) != 1 {
		t.Fatalf("routes = %v, want exactly one", spec["routes"])
	}
	route := routes[0].(map[string]any)
	if match, _ := route["match"].(string); !strings.Contains(match, "Host(`boop.example.com`)") {
		t.Errorf("match missing host: %q", match)
	}
	if match, _ := route["match"].(string); !strings.Contains(match, "PathPrefix(`/webhook/acme`)") {
		t.Errorf("match missing path: %q", match)
	}
	services, _ := route["services"].([]any)
	if len(services) != 1 {
		t.Fatalf("services = %v, want one", services)
	}
	svc := services[0].(map[string]any)
	if svc["name"] != "boop-receiver" || svc["namespace"] != "dev-tools" || svc["port"] != "http" {
		t.Errorf("service = %v", svc)
	}
	middlewares, _ := route["middlewares"].([]any)
	if len(middlewares) != 1 {
		t.Fatalf("middlewares = %v, want one", middlewares)
	}
	mw := middlewares[0].(map[string]any)
	if mw["name"] != "rate-limit-webhook" {
		t.Errorf("middleware = %v", mw)
	}
}

// BOOP-240: reconcileOnce applies an IngressRoute for every
// tenant in the store. Empty store → no CRs created.
func TestReconcileOnce_AppliesPerTenant(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := st.UpsertTenant(ctx, sampleTenant("acme", "Acme", store.PlanTeam)); err != nil {
		t.Fatalf("upsert acme: %v", err)
	}
	if _, err := st.UpsertTenant(ctx, sampleTenant("qubitquilt", "QubitQuilt", store.PlanPowerSolo)); err != nil {
		t.Fatalf("upsert qubitquilt: %v", err)
	}

	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
	)
	r := newIngressRouteReconciler(ingressRouteControllerOptions{
		Store:     st,
		Dynamic:   dyn,
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
		Logger:    discardLogger(),
	})
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}

	got := listIngressRouteNames(t, dyn, "dev-tools")
	if len(got) != 2 {
		t.Fatalf("ingress routes = %d, want 2: %v", len(got), got)
	}
	want := map[string]bool{"boop-webhook-acme": true, "boop-webhook-qubitquilt": true}
	for _, n := range got {
		if !want[n] {
			t.Errorf("unexpected route %q", n)
		}
	}
}

// BOOP-240: reconcileOnce is idempotent — running it twice
// does not duplicate CRs (already-exists is treated as
// success on the second pass).
func TestReconcileOnce_Idempotent(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := st.UpsertTenant(ctx, sampleTenant("acme", "Acme", store.PlanTeam)); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
	)
	r := newIngressRouteReconciler(ingressRouteControllerOptions{
		Store:     st,
		Dynamic:   dyn,
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
		Logger:    discardLogger(),
	})
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("first reconcile: %v", err)
	}
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("second reconcile: %v", err)
	}
	if got := listIngressRouteNames(t, dyn, "dev-tools"); len(got) != 1 {
		t.Errorf("after two reconciles: %d routes, want 1", len(got))
	}
}

// BOOP-240: garbageCollect removes the CR whose tenant no
// longer exists. A static (un-managed) IngressRoute is left
// alone — the controller's label selector filters it out.
func TestReconcileOnce_GarbageCollectsDeletedTenant(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	// Seed acme and create its route.
	if _, err := st.UpsertTenant(ctx, sampleTenant("acme", "Acme", store.PlanTeam)); err != nil {
		t.Fatalf("upsert acme: %v", err)
	}
	// Seed a stale route for "ghost" that has no matching tenant.
	ghost := &unstructured.Unstructured{}
	ghost.SetAPIVersion("traefik.io/v1alpha1")
	ghost.SetKind("IngressRoute")
	ghost.SetName("boop-webhook-ghost")
	ghost.SetNamespace("dev-tools")
	ghost.SetLabels(map[string]string{
		ingressRouteManagedByLabel: ingressRouteManagedByValue,
		ingressRouteTenantLabel:    "ghost",
		ingressRouteComponentLabel: ingressRouteComponentValue,
	})
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
		ghost,
	)
	r := newIngressRouteReconciler(ingressRouteControllerOptions{
		Store:     st,
		Dynamic:   dyn,
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
		Logger:    discardLogger(),
	})
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	got := listIngressRouteNames(t, dyn, "dev-tools")
	if len(got) != 1 || got[0] != "boop-webhook-acme" {
		t.Errorf("after gc: %v, want [boop-webhook-acme]", got)
	}
}

// BOOP-240: the controller's label selector is scoped to
// its own CRs. A static IngressRoute the cluster operator
// owns (no managed-by=boop-receiver label) is never
// listed, so the GC pass never deletes it.
func TestReconcileOnce_DoesNotTouchUnmanagedRoute(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	staticRoute := &unstructured.Unstructured{}
	staticRoute.SetAPIVersion("traefik.io/v1alpha1")
	staticRoute.SetKind("IngressRoute")
	staticRoute.SetName("boop")
	staticRoute.SetNamespace("dev-tools")
	// Note: no managed-by label — this is the static
	// ingressroute.yaml's CR. The controller must not touch it.
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
		staticRoute,
	)
	r := newIngressRouteReconciler(ingressRouteControllerOptions{
		Store:     st,
		Dynamic:   dyn,
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
		Logger:    discardLogger(),
	})
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	// Static CR survives.
	res := dyn.Resource(ingressRouteGVR).Namespace("dev-tools")
	if _, err := res.Get(ctx, "boop", metav1.GetOptions{}); err != nil {
		t.Errorf("static route deleted by controller: %v", err)
	}
}

// newIngressRouteScheme returns a scheme that recognises
// the IngressRoute GVK. The dynamic fake client uses it to
// List and Get the CRs.
func newIngressRouteScheme() *runtime.Scheme {
	s := runtime.NewScheme()
	s.AddKnownTypeWithName(ingressRouteGVR.GroupVersion().WithKind("IngressRoute"), &unstructured.Unstructured{})
	s.AddKnownTypeWithName(ingressRouteGVR.GroupVersion().WithKind("IngressRouteList"), &unstructured.UnstructuredList{})
	return s
}

// listIngressRouteNames lists every IngressRoute in the
// given namespace and returns their names. Used by the
// controller tests to assert the CR set.
func listIngressRouteNames(t *testing.T, dyn dynamic.Interface, namespace string) []string {
	t.Helper()
	list, err := dyn.Resource(ingressRouteGVR).Namespace(namespace).List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list ingressroutes: %v", err)
	}
	names := make([]string, 0, len(list.Items))
	for i := range list.Items {
		names = append(names, list.Items[i].GetName())
	}
	return names
}

// discardLogger returns a slog.Logger that swallows every
// record. The controller logs at Info and Warn; the tests
// do not assert on log output and would otherwise spam the
// `go test -v` stream.
func discardLogger() *slog.Logger {
	return slog.New(slog.NewJSONHandler(io.Discard, nil))
}

// sampleTenant builds a Tenant with the shape the
// controller tests need (id + display name + plan; the
// other fields fall back to type defaults). The store
// package's tests have their own sampleTenant in a
// different package; the controller test mirrors the
// shape here so the controller file stands alone.
func sampleTenant(id, displayName string, plan store.TenantPlan) store.Tenant {
	return store.Tenant{
		ID:          id,
		DisplayName: displayName,
		Plan:        plan,
	}
}

// BOOP-286 (review fix): an OFFBOARDED tenant's route is
// deleted by the offboard endpoint; the reconciler must not
// re-apply it on the next tick, and the GC pass must remove
// a CR that still exists (e.g. the offboard endpoint's own
// delete failed, or the tenant was offboarded between
// passes). Offboarded tenants are excluded from `want`, so
// the GC treats their CRs as orphans.
func TestReconcileOnce_OffboardedTenantNotReapplied(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := st.UpsertTenant(ctx, sampleTenant("acme", "Acme", store.PlanTeam)); err != nil {
		t.Fatalf("upsert acme: %v", err)
	}
	if _, err := st.UpsertTenant(ctx, sampleTenant("live", "Live", store.PlanTeam)); err != nil {
		t.Fatalf("upsert live: %v", err)
	}

	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		newIngressRouteScheme(),
		map[schema.GroupVersionResource]string{ingressRouteGVR: "IngressRouteList"},
	)
	r := newIngressRouteReconciler(ingressRouteControllerOptions{
		Store:     st,
		Dynamic:   dyn,
		Namespace: "dev-tools",
		Host:      "https://boop.example.com",
		Logger:    discardLogger(),
	})

	// Pass 1: both tenants live — both CRs applied.
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile 1: %v", err)
	}
	if got := listIngressRouteNames(t, dyn, "dev-tools"); len(got) != 2 {
		t.Fatalf("routes after pass 1 = %v, want 2", got)
	}

	// Offboard acme (the endpoint's stamp, not a row delete).
	if err := st.OffboardTenant(ctx, "acme", "oidc:review-test"); err != nil {
		t.Fatalf("offboard: %v", err)
	}

	// Pass 2: acme's CR is garbage-collected and NOT
	// re-applied; live's CR survives.
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile 2: %v", err)
	}
	got := listIngressRouteNames(t, dyn, "dev-tools")
	if len(got) != 1 || got[0] != "boop-webhook-live" {
		t.Fatalf("routes after offboard = %v, want [boop-webhook-live]", got)
	}

	// Pass 3 (idempotence of the exclusion): acme stays gone.
	if err := r.reconcileOnce(ctx); err != nil {
		t.Fatalf("reconcile 3: %v", err)
	}
	if got := listIngressRouteNames(t, dyn, "dev-tools"); len(got) != 1 {
		t.Fatalf("routes after pass 3 = %v, want 1", got)
	}
}
