# BOOP-276c: generate the TS client types from the spec.
# The CI drift check runs the same command twice and fails
# on any diff between the committed output and a
# regeneration (see .github/workflows/api-drift.yaml).

SPEC := ../../apps/api/openapi.yaml
OUT  := src/types.gen.ts

.PHONY: api-gen api-drift lint
api-gen:
	bun x openapi-typescript $(SPEC) -o $(OUT)

# api-drift is the same gate the Go target runs: regenerate
# and fail on diff. The tool version rides package.json
# (openapi-typescript), so both are pinned by the lockfile.
api-drift: api-gen
	git diff --exit-code -- $(OUT) || (echo "BOOP-276: $(OUT) drifted from $(SPEC) — run make api-gen and commit."; exit 1)

# lint runs redocly against the spec (BOOP-276d).
lint:
	bun x @redocly/cli lint --config ../../apps/api/redocly.yaml $(SPEC)
