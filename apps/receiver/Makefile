IMAGE ?= ghcr.io/michaelruelas/boop-receiver:latest
GO ?= go

.PHONY: build test vet tidy run docker-build docker-push clean api-gen api-drift dev-db dev smoke

build:
	$(GO) build -trimpath -o bin/receiver ./cmd/receiver

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

tidy:
	$(GO) mod tidy

# BOOP-276b: regenerate the Go server types from the spec.
# The OAPI_CODEGEN version is pinned so CI and local runs
# produce byte-identical output — a bumped version that
# changes the generated file lands as a separate PR, never
# as silent drift inside an unrelated change.
SPEC      := ../api/openapi.yaml
GEN_VER   := v2.4.1
OUT       := internal/api/types.gen.go

api-gen:
	$(GO) run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@$(GEN_VER) \
		-config oapi-codegen.yaml $(SPEC)

# api-drift regenerates and fails when the committed
# types.gen.go no longer matches the spec. CI runs this on
# every PR; locally `make api-drift` is the pre-commit gate.
api-drift: api-gen
	git diff --exit-code -- $(OUT) || (echo "BOOP-276: $(OUT) drifted from $(SPEC) — run make api-gen and commit."; exit 1)

run: build
	./bin/receiver

# BOOP-290d: local development database. `make dev-db` starts
# Postgres 16 from the repo-root docker-compose.yml; `make dev`
# runs the receiver against it (migrations apply on boot).
DEV_DSN := postgres://boop:boop@localhost:5432/boop?sslmode=disable

dev-db:
	docker compose -f ../../docker-compose.yml up -d db

dev: dev-db
	@until docker compose -f ../../docker-compose.yml ps db | grep -q healthy; do sleep 1; done
	BOOP_DATABASE_URL=$(DEV_DSN) $(GO) run ./cmd/receiver

# smoke round-trips a tenant + run + feedback row against the
# dev database (290l's exit criterion). Assumes `make dev-db`.
smoke: dev-db
	BOOP_DATABASE_URL=$(DEV_DSN) $(GO) run ./cmd/receiver -smoke

docker-build:
	docker build -t $(IMAGE) .

docker-push: docker-build
	docker push $(IMAGE)

clean:
	rm -rf bin
