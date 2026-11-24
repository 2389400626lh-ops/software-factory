#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
case "${1:-}" in
  start) exec docker compose up -d --wait ;;
  stop) exec docker compose down -v ;;
  *) echo "usage: $0 start|stop" >&2; exit 2 ;;
esac
