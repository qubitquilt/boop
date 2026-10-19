IMAGE ?= ghcr.io/michaelruelas/boop-runner:latest

# QUB-136: Bun owns install, typecheck, and build. `bun x tsc` is
# materially faster cold than `npx tsc`, and the local dev loop runs
# `.ts` directly. The test suite is the exception: every test uses
# `node:test`, and Node 26 is the production runtime, so the suite
# runs under Node. CI runs the same command. Production goes through
# `tsc → dist/index.js`; the local loop bypasses the build for
# iteration speed.
.PHONY: install typecheck build local-run docker-build docker-push clean test test-node

install:
	bun install

typecheck:
	bun x tsc --noEmit

build:
	bun x tsc

# local-run: the macOS dev loop. Stage the skill mount + repo per
# apps/runner/.env.local.example, fill in OPENROUTER_API_KEY +
# BOOP_GITHUB_APP_PRIVATE_KEY_PATH, then `make local-run`. The
# wrapper verifies the mount + repo head SHA before invoking the
# runner so a missing piece aborts fast with a clear message
# instead of dying in the sniff stage. bun runs the .ts source
# directly — no tsx, no `npm run` indirection.
local-run:
	bun run local-run

test:
	node --test --experimental-strip-types --no-warnings src/*.test.ts src/lib/*.test.ts src/lib/**/*.test.ts scripts/*.test.ts

test-node:
	npm test

docker-build:
	docker buildx build --platform linux/arm64 -t $(IMAGE) .

docker-push: docker-build
	docker push $(IMAGE)

clean:
	rm -rf node_modules dist
