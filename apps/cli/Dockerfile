# BOOP-89: `mirror.gcr.io/library/*` is Google's pull-through
# cache of the Docker Official Images. Same digest as the
# docker.io manifest, no anonymous pull cap — GitHub-hosted
# runners share an egress IP and hit Docker Hub's 100-per-6h
# limit (HTTP 429) often enough to fail CI. Prefer these tags
# over the bare names.
FROM mirror.gcr.io/library/golang:1.26-alpine AS builder
WORKDIR /src
ARG VERSION=dev
COPY go.mod ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath \
    -ldflags "-s -w -X main.version=${VERSION}" \
    -o /out/boop ./cmd/boop

FROM gcr.io/distroless/static-debian12:nonroot
ENV HOME=/home/nonroot
USER 65532:65532
COPY --from=builder /out/boop /usr/local/bin/boop
ENTRYPOINT ["boop"]
