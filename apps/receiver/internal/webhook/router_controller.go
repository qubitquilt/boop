package webhook

// BOOP-240: Traefik IngressRoute controller.
//
// Each tenant's GitHub App delivers webhooks to
// https://boop.example.com/webhook/<slug>. The receiver
// resolves the tenant from the slug before HMAC verify, but
// the Traefik Ingress must also know to route that prefix to
// the receiver Service. The controller watches the tenants
// table and emits (or removes) a Traefik IngressRoute CR per
// tenant, named boop-webhook-<slug> in the receiver's
// namespace.
//
// Why a controller inside the receiver instead of an
// out-of-band CRD-to-CRD reconciler:
//   - The receiver already owns the tenant lifecycle. Wiring
//     the IngressRoute to the receiver keeps the contract
//     local: "create a tenant row" implies "create the
//     route" without a second operator needing to learn a
//     second system.
//   - The receiver is one replica; a 30s poll is well below
//     the operator's "I created a tenant and the webhook
//     404s" patience threshold.
//   - The dynamic client is part of client-go already, so
//     no new dependency.
//
// The CR shape mirrors the static ingressroute.yaml in
// apps/k8s/overlays/pugquilt/ — same Host match, same
// rate-limit middleware, same backend Service. The dynamic
// client writes unstructured objects; the field layout is
// documented inline so a future reader does not have to
// round-trip through the YAML.
//
// Precedence vs the static route: Traefik picks the
// most-specific PathPrefix match, so
// PathPrefix(`/webhook/acme`) (per-tenant CR) wins over
// PathPrefix(`/webhook`) (the static `boop` CR) for any
// /webhook/<slug> URL. The static route's prefix MUST stay
// at `/webhook`; tightening it to `/webhook/` or
// `/webhook/legacy` would orphan the controller-managed
// routes. This is the load-bearing reason the two
// IngressRoutes coexist rather than being collapsed into
// one.

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// ingressRouteGVR is the GroupVersionResource the Traefik
// CRD exposes. The cluster must have the traefik.io CRDs
// installed; the controller's RBAC role (role.yaml) grants
// the verbs the controller uses.
var ingressRouteGVR = schema.GroupVersionResource{
	Group:    "traefik.io",
	Version:  "v1alpha1",
	Resource: "ingressroutes",
}

const (
	// ingressRouteManagedByLabel is the umbrella "this CR
	// belongs to the controller" marker. A future operator who
	// wants to remove all receiver-managed routes can list on
	// the label and `kubectl delete` the matches.
	ingressRouteManagedByLabel = "app.kubernetes.io/managed-by"
	ingressRouteManagedByValue = "boop-receiver"
	// ingressRouteTenantLabel carries the tenant slug. Used
	// to GC orphan CRs when a tenant row is deleted.
	ingressRouteTenantLabel = "boop.qubit/tenant"
	// ingressRouteComponentLabel scopes the controller's
	// label selector to its own CRs; the static
	// ingressroute.yaml's `boop` CR uses a different
	// component label, so the controller's GC never deletes
	// it.
	ingressRouteComponentLabel = "boop.qubit/component"
	ingressRouteComponentValue = "tenant-webhook-route"

	// ingressRouteDefaultHost is the placeholder host used
	// when PUBLIC_API_URL is unset. The placeholder makes the
	// CR syntactically valid but Traefik will not match any
	// real request against it, so the operator sees the
	// misconfiguration immediately (the receiver's first
	// webhook 404s with Host(`boop.invalid`) in the rule).
	ingressRouteDefaultHost = "boop.invalid"
)

// ingressRouteControllerOptions is the controller's input.
// Kept as a value type so the test fixture can build a
// controller without an env stub. Host is the public
// hostname the IngressRoute matches; Namespace is the
// target namespace (TargetNamespace); Interval is the
// reconcile cadence (0 → 30s default, floor 5s).
type ingressRouteControllerOptions struct {
	Store     *store.Store
	Dynamic   dynamic.Interface
	Namespace string
	Host      string
	Logger    *slog.Logger
	Interval  time.Duration
}

// StartIngressRouteController kicks off the BOOP-240c
// reconcile loop and returns a stop func. The controller
// is best-effort: every tick is independent, every failure
// is logged and skipped. The returned cancel func is safe
// to call multiple times.
//
// When the data layer is disabled (store == nil) or the
// target namespace is empty, the controller is a no-op
// (returns a no-op stop func). The dynamic client init
// failure is logged and the controller is also a no-op;
// in production the typed client would have failed at
// NewHandler so the same root cause surfaces earlier.
func (h *Handler) StartIngressRouteController(ctx context.Context, interval time.Duration) func() {
	if h.store == nil || h.kube == nil || h.cfg.TargetNamespace == "" {
		return func() {}
	}
	dyn, err := newDynamicClient()
	if err != nil {
		h.logger.Warn("ingress route controller disabled: dynamic client init failed", "err", err)
		return func() {}
	}
	if interval <= 0 {
		interval = 30 * time.Second
	}
	if interval < 5*time.Second {
		interval = 5 * time.Second
	}
	opts := ingressRouteControllerOptions{
		Store:     h.store,
		Dynamic:   dyn,
		Namespace: h.cfg.TargetNamespace,
		Host:      webhookHostFromEnv(os.Getenv),
		Logger:    h.logger,
		Interval:  interval,
	}
	ctrl := newIngressRouteReconciler(opts)
	h.logger.Info("ingress route controller starting", "interval", interval, "namespace", opts.Namespace, "host", opts.Host)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, 30*time.Second)
			if err := ctrl.reconcileOnce(tickCtx); err != nil {
				h.logger.Warn("ingress route reconcile", "err", err)
			}
			tickCancel()
			t.Reset(interval)
		}
	}()
	return cancel
}

// newDynamicClient builds a dynamic.Interface from the
// in-cluster rest.Config. The fake dynamic client is used
// in router_controller_test.go; the real one only needs
// the rest config.
func newDynamicClient() (dynamic.Interface, error) {
	config, err := newRestConfig()
	if err != nil {
		return nil, fmt.Errorf("router controller: rest config: %w", err)
	}
	dyn, err := dynamic.NewForConfig(config)
	if err != nil {
		return nil, fmt.Errorf("router controller: dynamic client: %w", err)
	}
	return dyn, nil
}

// ingressRouteReconciler is the load-bearing reconcile
// loop extracted as its own type so the test fixture can
// drive a single pass without spawning the goroutine.
type ingressRouteReconciler struct {
	store     *store.Store
	dyn       dynamic.Interface
	namespace string
	host      string
	logger    *slog.Logger
}

func newIngressRouteReconciler(opts ingressRouteControllerOptions) *ingressRouteReconciler {
	return &ingressRouteReconciler{
		store:     opts.Store,
		dyn:       opts.Dynamic,
		namespace: opts.Namespace,
		host:      ingressRouteHost(opts.Host),
		logger:    opts.Logger,
	}
}

// ingressRouteHost normalises a public URL into the bare
// hostname an IngressRoute's Host() matcher expects.
// Empty input is replaced with ingressRouteDefaultHost
// ("boop.invalid") so the CR stays syntactically valid
// while Traefik still does not match any real request
// against it; the operator sees the misconfiguration the
// moment the first webhook 404s. A wildcard host (`*`) is
// intentionally not used: catching every vhost in a
// multi-tenant system would route unrelated traffic to the
// receiver.
// webhookHostFromEnv resolves the host the ingress route
// controller stamps into per-tenant IngressRoutes. Per-tenant
// GitHub App webhook URLs point here
// (https://<host>/webhook/<slug>). BOOP_WEBHOOK_HOST wins so a
// deployment can split the webhook surface onto its own subdomain
// while the API stays on PUBLIC_API_URL; without it the controller
// falls back to PUBLIC_API_URL (single-host deployments).
func webhookHostFromEnv(getenv func(string) string) string {
	if host := strings.TrimSpace(getenv("BOOP_WEBHOOK_HOST")); host != "" {
		return host
	}
	return getenv("PUBLIC_API_URL")
}

func ingressRouteHost(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" {
		return ingressRouteDefaultHost
	}
	for _, prefix := range []string{"https://", "http://"} {
		if strings.HasPrefix(v, prefix) {
			v = strings.TrimPrefix(v, prefix)
			break
		}
	}
	if i := strings.Index(v, "/"); i >= 0 {
		v = v[:i]
	}
	if v == "" {
		return ingressRouteDefaultHost
	}
	return v
}

// ingressRouteName derives the CR name from the tenant
// slug. Convention: boop-webhook-<slug>. Centralised so
// the create and the GC paths reference the same string
// (a mismatch would orphan CRs on tenant delete).
func ingressRouteName(slug string) string {
	return "boop-webhook-" + slug
}

// ingressRouteResource builds the IngressRoute CR for a
// tenant. The CR is unstructured (the typed Traefik types
// are not imported to avoid pulling a new dependency);
// the field layout matches the static
// apps/k8s/overlays/pugquilt/ingressroute.yaml shape and
// is documented inline so a reader does not have to
// round-trip through the YAML.
//
// The route forwards Host(<public>) &&
// PathPrefix(/webhook/<slug>) to the boop-receiver
// Service. Rate-limit middleware matches the static
// webhook route (300/min outer bound); a future ticket
// can override the rate per tenant if a Power Solo
// customer needs a higher cap.
func (r *ingressRouteReconciler) ingressRouteResource(slug string) *unstructured.Unstructured {
	match := fmt.Sprintf("Host(`%s`) && PathPrefix(`/webhook/%s`)", r.host, slug)
	return &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "traefik.io/v1alpha1",
			"kind":       "IngressRoute",
			"metadata": map[string]any{
				"name":      ingressRouteName(slug),
				"namespace": r.namespace,
				"labels": map[string]any{
					ingressRouteManagedByLabel: ingressRouteManagedByValue,
					ingressRouteTenantLabel:    slug,
					ingressRouteComponentLabel: ingressRouteComponentValue,
				},
			},
			"spec": map[string]any{
				"entryPoints": []any{"websecure"},
				"routes": []any{
					map[string]any{
						"kind":  "Rule",
						"match": match,
						"middlewares": []any{
							map[string]any{
								"name":      "rate-limit-webhook",
								"namespace": r.namespace,
							},
						},
						"services": []any{
							map[string]any{
								"name":      "boop-receiver",
								"namespace": r.namespace,
								"port":      "http",
							},
						},
					},
				},
				"tls": map[string]any{},
			},
		},
	}
}

// reconcileOnce runs one pass. The pass is two queries
// (list tenants, list managed CRs) plus per-tenant
// create-or-update and a single garbage-collection sweep.
// Best-effort: a failure on any one tenant logs and
// continues so a single misbehaving tenant does not
// stall every other tenant's route.
func (r *ingressRouteReconciler) reconcileOnce(ctx context.Context) error {
	tenants, err := r.store.ListTenants(ctx)
	if err != nil {
		return fmt.Errorf("list tenants: %w", err)
	}
	// Track the slugs we expect to see so the GC
	// pass can detect orphans (CRs we manage but
	// whose tenant no longer exists).
	want := make(map[string]struct{}, len(tenants))
	for i := range tenants {
		t := tenants[i]
		if t.ID == "" {
			continue
		}
		// BOOP-286 (review fix): an offboarded tenant's
		// route is DELETED by the offboard endpoint — the
		// reconciler must not re-apply it one tick later.
		// Offboarded tenants are left out of `want`, so
		// the GC sweep below removes their CR (and keeps
		// it gone on every subsequent pass) exactly like
		// a tenant whose row is gone.
		if t.OffboardedAt != nil {
			continue
		}
		want[t.ID] = struct{}{}
		if err := r.applyForTenant(ctx, t.ID); err != nil {
			r.logger.Warn("ingress route apply", "tenant", t.ID, "err", err)
		}
	}
	if err := r.garbageCollect(ctx, want); err != nil {
		r.logger.Warn("ingress route gc", "err", err)
	}
	return nil
}

// applyForTenant creates the IngressRoute CR for a
// tenant. Already-exists is treated as success (the CR
// matches what we want to apply, otherwise the GC sweep
// on the next tick will catch drift). We deliberately do
// not patch on every reconcile (that would update the
// resourceVersion on every CR every tick); the
// create-or-noop path is enough because the only fields
// that change are Host (rare) and the tenant slug (immutable
// — a tenant row's id is the immutable key).
func (r *ingressRouteReconciler) applyForTenant(ctx context.Context, slug string) error {
	obj := r.ingressRouteResource(slug)
	res := r.dyn.Resource(ingressRouteGVR).Namespace(r.namespace)
	_, err := res.Create(ctx, obj, metav1.CreateOptions{})
	if err == nil {
		r.logger.Info("ingress route created", "tenant", slug, "name", obj.GetName())
		return nil
	}
	if apierrors.IsAlreadyExists(err) {
		return nil
	}
	return fmt.Errorf("create %s: %w", obj.GetName(), err)
}

// garbageCollect removes IngressRoute CRs the controller
// manages but whose tenant is no longer in the store. The
// label selector restricts the list to CRs we own; the
// static ingressroute.yaml's `boop` CR is filtered out by
// the boop.qubit/component=tenant-webhook-route label,
// so the controller never deletes it.
func (r *ingressRouteReconciler) garbageCollect(ctx context.Context, want map[string]struct{}) error {
	res := r.dyn.Resource(ingressRouteGVR).Namespace(r.namespace)
	list, err := res.List(ctx, metav1.ListOptions{
		LabelSelector: managedRouteLabelSelector(),
	})
	if err != nil {
		return fmt.Errorf("list ingressroutes: %w", err)
	}
	for i := range list.Items {
		item := &list.Items[i]
		tenant := item.GetLabels()[ingressRouteTenantLabel]
		if tenant == "" {
			// A managed CR without a tenant label
			// is a self-inflicted bug; skip
			// rather than delete (defensive: the
			// reconcile can self-heal on the
			// next tick if it was a stale read).
			continue
		}
		if _, ok := want[tenant]; ok {
			continue
		}
		if err := res.Delete(ctx, item.GetName(), metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
			r.logger.Warn("ingress route delete", "name", item.GetName(), "err", err)
			continue
		}
		r.logger.Info("ingress route deleted", "tenant", tenant, "name", item.GetName())
	}
	return nil
}

// managedRouteLabelSelector is the label selector the
// controller uses to enumerate the CRs it owns. Built
// once at package scope to avoid a string-format on
// every reconcile tick.
func managedRouteLabelSelector() string {
	return ingressRouteManagedByLabel + "=" + ingressRouteManagedByValue +
		"," + ingressRouteComponentLabel + "=" + ingressRouteComponentValue
}
