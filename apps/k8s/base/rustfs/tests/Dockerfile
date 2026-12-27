# BOOP-399: execute the actual CLI against loopback S3 stubs.
# This BuildKit stage is non-root but does not reproduce --read-only.
FROM public.ecr.aws/aws-cli/aws-cli:2.39.3@sha256:d557b3524475d70dd3104cf44d96568ee3188897b73a6ece2b37aa50e1af362f AS test
WORKDIR /work
# Manifest contracts use the same source files as the standalone build.
COPY *.yaml ./
COPY migration/copy-legacy-to-ec-job.yaml migration/copy-legacy-to-ec.sh ./migration/
COPY tests/test_*.py tests/Dockerfile ./tests/
ENV HOME=/tmp \
    PYTHONDONTWRITEBYTECODE=1 \
    AWS_EC2_METADATA_DISABLED=true \
    AWS_CONFIG_FILE=/dev/null \
    AWS_SHARED_CREDENTIALS_FILE=/dev/null
USER 1000:1000
# No external service access, host credentials, or live endpoints. A missing
# CLI or failing test exits non-zero. CI disables the test stage's RUN cache.
RUN --network=none aws --version && python3 -m unittest discover -s tests -v
