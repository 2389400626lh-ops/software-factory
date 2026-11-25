FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache git openssh-server python3 \
    && adduser -D -s /bin/sh sandbox \
    && passwd -d sandbox
USER sandbox
