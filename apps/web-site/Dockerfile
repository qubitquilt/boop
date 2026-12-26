# BOOP-89: the syntax frontend comes from mirror.gcr.io too —
# `docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file.
# syntax=mirror.gcr.io/docker/dockerfile:1

# boop-web-site image: the booppr.com landing page.
# Build context must be the REPO ROOT — the pnpm workspace files
# (pnpm-lock.yaml, pnpm-workspace.yaml, tsconfig.base.json) live
# there, and the Next standalone output mirrors the monorepo path
# layout. Mirrors the conventions in .github/workflows/build-web-site.yaml.

FROM mirror.gcr.io/library/node:26-trixie-slim AS build
WORKDIR /repo
# Node 26 no longer distributes Corepack (removed in Node 25), so
# pin pnpm by installing it from npm at the same version.
RUN npm install -g pnpm@12.5.1

# Workspace manifests first so the install layer caches on source
# edits. Every workspace package.json must be present for pnpm to
# resolve the workspace, even with --filter.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json ./
COPY apps/web-site/package.json apps/web-site/package.json
COPY apps/web-admin/package.json apps/web-admin/package.json
COPY apps/web-tenant/package.json apps/web-tenant/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY packages/api-client/package.json packages/api-client/package.json
RUN pnpm install --frozen-lockfile --filter @boop/web-site...

# Source, then build. next/font downloads the fonts at build time —
# the build stage needs network access; the runtime image does not.
# packages/ui + packages/api-client must be present: the layout
# imports @boop/ui/tokens.css, and pnpm links workspace packages as
# relative symlinks (node_modules/@boop/ui -> ../../../packages/ui)
# that dangle unless the sources are in the context. Mirrors the
# web-tenant Dockerfile.
COPY packages/ui packages/ui
COPY packages/api-client packages/api-client
COPY apps/web-site apps/web-site
ARG NEXT_PUBLIC_BOOP_VERSION=dev
ARG NEXT_PUBLIC_BOOP_COMMIT=unknown
ENV NEXT_PUBLIC_BOOP_VERSION=${NEXT_PUBLIC_BOOP_VERSION} \
    NEXT_PUBLIC_BOOP_COMMIT=${NEXT_PUBLIC_BOOP_COMMIT}
RUN pnpm --filter @boop/web-site build

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS run
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3003 \
    HOSTNAME=0.0.0.0
# Standalone tracing preserves the monorepo layout:
# .next/standalone/apps/web-site/server.js. .next/static and
# public/ are not traced into standalone — copy them into the
# mirrored paths so asset URLs resolve.
COPY --from=build /repo/apps/web-site/.next/standalone ./
COPY --from=build /repo/apps/web-site/.next/static ./apps/web-site/.next/static
COPY --from=build /repo/apps/web-site/public ./apps/web-site/public
EXPOSE 3003
CMD ["apps/web-site/server.js"]
