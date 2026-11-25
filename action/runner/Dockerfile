# The factory-ci verifier image (examples/runners/factory-ci.yaml): Bun 1.4.5 and Node 24 on the
# verifier's Python 3.13 base (the sandbox's process wrapper needs Python 3.12+), with this
# workspace's dependencies installed at build time. The verifier sandbox has no network, so
# packages are fetched here, outside it, from the lockfile in the build context.
#
#   docker build -f action/runner/Dockerfile -t agentrail-factory-ci:bun1.4.5-node24 .
#
# Build it from the base revision's checkout. Only package manifests and bun.lock are read from
# the context; the sandbox gets the sources from the verifier's own checkout. Every base image is
# pinned by its multi-platform index digest (amd64 and arm64).
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS node

FROM python:3.13-slim@sha256:7249d5587b78209a006dc4a3b5340678f84ea729239193aa559962cd8c1fce50
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends git && \
    rm -rf /var/lib/apt/lists/*
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && mkdir -p /opt/factory-ci
WORKDIR /opt/factory-ci
# Every package.json (root and workspaces) and bun.lock, then a frozen install with no scripts.
RUN --mount=type=bind,source=.,target=/context \
    cd /context && \
    find . -name package.json -not -path '*/node_modules/*' -not -path './.git/*' -print > /tmp/manifests && \
    echo ./bun.lock >> /tmp/manifests && \
    tar -cf - -T /tmp/manifests | tar -xf - -C /opt/factory-ci && \
    cd /opt/factory-ci && \
    HOME=/tmp bun install --frozen-lockfile --ignore-scripts && \
    rm -rf /tmp/manifests /tmp/.bun
ENV HOME=/tmp
USER 65534:65534
