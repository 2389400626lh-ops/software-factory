# The red-team suite's runner image (P1-34): what an agent box and a verifier box run in.
# Node 24 runs the fake harness, git is the agent's tool, and Python 3.12+ is what the sandbox
# provider's supervisor and egress relay need (ADR-0011). Same pinned base as the agent stage's
# and the verifier's test images. The agent is not root.
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
