FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS node
FROM python:3.13-slim@sha256:7249d5587b78209a006dc4a3b5340678f84ea729239193aa559962cd8c1fce50
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN /usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js install --prefix /opt/verifier --ignore-scripts vitest@4.1.0 && \
    pip install --no-cache-dir pytest==8.4.2
ENV PATH="/opt/verifier/node_modules/.bin:${PATH}"
USER 65534:65534
