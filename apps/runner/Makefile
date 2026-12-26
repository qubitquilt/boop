IMAGE ?= ghcr.io/michaelruelas/boop-runner:latest

# QUB-136: Bun owns install, typecheck, and build. `bun x tsc` is
# materially faster cold than `npx tsc`, and the local dev loop runs
# `.ts` directly. The test suite is the exception: every test uses
# `node:test`, and Node 26 is the production runtime, so the suite
# runs under Node. CI runs the same command. Production goes through
# `tsc → dist/index.js`; the local loop bypasses the build for
# iteration speed.
.PHONY: install typecheck build build-local-cli install-local-cli tui-smoke local-run docker-build docker-push clean test test-node

# The local review CLI is a separate, unmetered command. It bundles the
# runner and the skill catalog so `boop-local` can run outside this
# checkout without Bun or the repository being present.
PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
LOCAL_CLI_BIN := bin/boop-local

install:
	bun install

typecheck:
	bun x tsc --noEmit
	bun scripts/typecheck-local-cli.ts
	bun scripts/typecheck-scripts.ts

build:
	bun x tsc

build-local-cli:
	@mkdir -p $(dir $(LOCAL_CLI_BIN))
	BOOP_VERSION=$$(git -C ../.. describe --tags --always --dirty 2>/dev/null || echo dev) bun scripts/build-local-cli.ts

install-local-cli: build-local-cli
	@mkdir -p $(BINDIR)
	install -m 0755 $(LOCAL_CLI_BIN) $(BINDIR)/boop-local
	ln -sf boop-local $(BINDIR)/boop-review
	@echo "installed $(BINDIR)/boop-local (boop-review alias)"

tui-smoke:
	bun run smoke:tui

# local-run: the macOS dev loop. Stage the skill mount + repo per
# apps/runner/.env.local.example, fill in OPENROUTER_API_KEY +
# BOOP_GITHUB_TOKEN_PATH, then `make local-run`. The
# wrapper verifies the mount + repo head SHA before invoking the
# runner so a missing piece aborts fast with a clear message
# instead of dying in the sniff stage. bun runs the .ts source
# directly — no tsx, no `npm run` indirection.
local-run:
	bun run local-run

# The three copies of this command (here, package.json "test", and
# package.json "test:coverage") must stay in step, --import included:
# the sonar config check compares everything after --no-warnings (and,
# for the coverage copy, after its last reporter flag).
test:
	node --test --experimental-strip-types --no-warnings --import ./scripts/test-env-scrub.mjs src/*.test.ts src/lib/*.test.ts src/lib/**/*.test.ts src/local-cli/*.test.ts scripts/*.test.ts

test-node:
	npm test

docker-build:
	docker buildx build --platform linux/arm64 -t $(IMAGE) .

docker-push: docker-build
	docker push $(IMAGE)

clean:
	rm -rf node_modules dist bin
