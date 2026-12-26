# BOOP-89: the syntax frontend comes from mirror.gcr.io too —
# `docker/dockerfile` is itself a Docker Hub image, and BuildKit
# fetches it before it reads anything else in this file.
# syntax=mirror.gcr.io/docker/dockerfile:1.7
# BOOP-47: the base moves from distroless/static to
# distroless/base-debian12 — the pgx driver is pure Go
# (CGO_ENABLED=0 still), but the backup loop shells out to
# pg_dump, which needs libc + libpq + CA certs the static
# image does not carry. The pg_dump binary and its shared
# libraries are lifted out of the Debian postgresql-client
# package below; image size grows ~10 MB.
FROM mirror.gcr.io/library/golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
ARG COMMIT=unknown
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w -X main.version=${VERSION} -X main.commit=${COMMIT}" -o /out/receiver ./cmd/receiver

# pg_dump + shared libraries from the Debian client package
# (glibc-compatible with distroless/base-debian12).
FROM mirror.gcr.io/library/debian:bookworm-slim AS pgclient
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Copy the binary and every non-vdso library it links.
RUN mkdir -p /out/libs && \
    cp /usr/lib/postgresql/*/bin/pg_dump /out/pg_dump && \
    ldd /out/pg_dump | awk '{for (i = 1; i <= NF; i++) if ($i ~ /^\//) print $i}' | sort -u | xargs -I{} cp {} /out/libs/

FROM gcr.io/distroless/base-debian12:nonroot
COPY --from=build /out/receiver /usr/local/bin/receiver
COPY --from=pgclient /out/pg_dump /usr/local/bin/pg_dump
COPY --from=pgclient /out/libs/ /usr/local/lib/
COPY --from=pgclient /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# BOOP-436: distroless ships no /etc/ld.so.conf and no ld.so.cache,
# so /usr/local/lib is not on the dynamic loader's search path and
# pg_dump exited 127 on every backup tick (libpq.so.5 unresolved).
# The loader searches LD_LIBRARY_PATH before the cache and the
# default dirs (ld.so(8)); the copied libraries live nowhere else.
ENV LD_LIBRARY_PATH=/usr/local/lib
ENV PATH="/usr/local/bin:${PATH}"
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
USER nonroot:nonroot
# Build-time smoke test (BOOP-436): exec-form RUN needs no shell, so
# it runs even in this shell-less base — as the nonroot runtime user,
# in the same exec context as the backup tick. The bare command is
# deliberate (BOOP-436 O1): the runtime resolves pg_dump through PATH
# (exec.CommandContext), and ENV PATH above prepends /usr/local/bin —
# the lookup here is the lookup the backup tick performs. If the
# libraries do not resolve, the loader exits 127 and the build fails
# here instead of at the first backup tick in production.
RUN ["pg_dump", "--version"]
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/receiver"]
