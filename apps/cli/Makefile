IMAGE ?= ghcr.io/qubitquilt/boop-cli:latest
GO ?= go

.PHONY: build test vet tidy install docker-build docker-push clean api-gen api-drift

build:
	$(GO) build -trimpath -ldflags "-X main.version=$$(git -C ../.. describe --tags --always --dirty 2>/dev/null || echo dev)" -o bin/boop ./cmd/boop

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

tidy:
	$(GO) mod tidy

install: build
	cp bin/boop $$(go env GOPATH)/bin/

# BOOP-289 (D5): regenerate the CLI's typed models from the
# same spec the receiver + web UIs consume. The version pin
# matches apps/receiver/Makefile so all three targets produce
# byte-identical output for a given spec.
SPEC     := ../api/openapi.yaml
GEN_VER  := v2.4.1
OUT      := internal/api/types.gen.go

api-gen:
	$(GO) run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@$(GEN_VER) \
		-config oapi-codegen.yaml $(SPEC)

api-drift: api-gen
	git diff --exit-code -- $(OUT) || (echo "BOOP-289: $(OUT) drifted from $(SPEC) — run make api-gen and commit."; exit 1)

docker-build:
	docker build -t $(IMAGE) .

docker-push: docker-build
	docker push $(IMAGE)

clean:
	rm -rf bin
