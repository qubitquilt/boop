# BOOP-89: the syntax frontend comes from mirror.gcr.io too —
# `docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file.
# syntax=mirror.gcr.io/docker/dockerfile:1

# boop-web-tenant image: app.booppr.com (apps/web-tenant).
# Build context must be the REPO ROOT — the pnpm workspace files
# live there, and the Next standalone output mirrors the monorepo
# path layout. Unlike web-site, this app transpiles @boop/ui and
# @boop/api-client, so those package sources must ship in the
# build stage.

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
RUN pnpm install --frozen-lockfile --filter @boop/web-tenant...

# Workspace sources this app transpiles.
COPY packages/ui packages/ui
COPY packages/api-client packages/api-client
COPY apps/web-tenant apps/web-tenant

# The /api/* + /auth/* rewrites are baked into the standalone
# output at build time (required-server-files.json) — point them
# at the in-cluster receiver Service. The middleware's JWT secret
# is runtime env (boop-secrets), never baked.
ENV BOOP_RECEIVER_URL=http://boop-receiver:8080
ARG NEXT_PUBLIC_BOOP_VERSION=dev
ARG NEXT_PUBLIC_BOOP_COMMIT=unknown
ENV NEXT_PUBLIC_BOOP_VERSION=${NEXT_PUBLIC_BOOP_VERSION} \
    NEXT_PUBLIC_BOOP_COMMIT=${NEXT_PUBLIC_BOOP_COMMIT}
RUN pnpm --filter @boop/web-tenant build

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS run
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3002 \
    HOSTNAME=0.0.0.0
COPY --from=build /repo/apps/web-tenant/.next/standalone ./
COPY --from=build /repo/apps/web-tenant/.next/static ./apps/web-tenant/.next/static
COPY --from=build /repo/apps/web-tenant/public ./apps/web-tenant/public
EXPOSE 3002
CMD ["apps/web-tenant/server.js"]
