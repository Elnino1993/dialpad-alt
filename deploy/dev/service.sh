#!/usr/bin/env bash
# Stops, starts or restarts only the call service of the test stand.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"; RUN=$HOME/stand; P=$RUN/pid/service
if [ "$1" != start ] && [ -s "$P" ]; then kill "$(cat "$P")" 2>/dev/null; for _ in $(seq 40); do kill -0 "$(cat "$P")" 2>/dev/null || break; sleep 0.2; done; : > "$P"; fi
if [ "$1" != stop ]; then cd "$REPO/core" || exit 1; set -a; . "$RUN/env"; set +a; setsid nohup /opt/node/bin/node src/main.ts >> "$RUN/log/service.log" 2>&1 < /dev/null & echo $! > "$P"; fi
