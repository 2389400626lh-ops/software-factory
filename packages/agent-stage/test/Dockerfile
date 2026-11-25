# The agent stage's Docker test image: Node 24 for the fake harness, git, and the Python 3.12+
# the sandbox provider's supervisor needs. Same pinned base as the verifier's test image.
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
