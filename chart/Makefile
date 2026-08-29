# boop Helm chart — operator cheatsheet
#
# This file complements the README and is the operator's
# quick-reference for everyday tasks. For end-to-end design
# notes see chart/README.md; for value-level docs see
# values.yaml.
#
# Helm version: 3.14+
# K8s version:  1.27+
# kustomize:     5.x (only required if you keep using
#               apps/k8s/overlays/<cluster>/ on a different
#               cluster).
#
# The chart's templates render every resource from scratch
# (Deployment / Service / ConfigMap / PVC / SA / Role /
# NetworkPolicy / Ingress). Kustomize manifests under
# apps/k8s/overlays/ are unchanged — operators on the home
# cluster keep using `kubectl apply -k`.

CHART_DIR      := chart/boop
VALUES_FILE    ?= values-prod.yaml

# Lint the chart against the bundled values.
.PHONY: lint
lint:
	helm lint $(CHART_DIR)

# Template-render and colorize the output. Useful to inspect
# what would be applied without touching the cluster.
.PHONY: render
render:
	helm template boop $(CHART_DIR) -f $(VALUES_FILE) | less

# Diff a fresh render against the live cluster. Use during
# upgrades to see what's about to change.
.PHONY: diff
diff:
	helm template boop $(CHART_DIR) -f $(VALUES_FILE) \
	  | kubectl diff -f -

# Install / upgrade / uninstall.
.PHONY: install upgrade uninstall
install:
	helm install boop $(CHART_DIR) -f $(VALUES_FILE) --create-namespace

upgrade:
	helm upgrade boop $(CHART_DIR) -f $(VALUES_FILE)

uninstall:
	helm uninstall boop

# Validate the chart against the real cluster before any
# rollout: render, then let kubeval flag schema errors.
.PHONY: validate
validate:
	helm template boop $(CHART_DIR) -f $(VALUES_FILE) \
	  | kubectl apply --dry-run=server -f -
