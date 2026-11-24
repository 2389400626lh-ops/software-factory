FROM node:24-alpine
RUN apk add --no-cache git openssh-server python3 \
    && adduser -D -s /bin/sh sandbox \
    && passwd -d sandbox
USER sandbox
