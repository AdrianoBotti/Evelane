#!/usr/bin/env bash
# Control the local Evelane server (the compiled ./evelane binary).
#
#   scripts/server.sh start     # start if not running (builds the binary if missing)
#   scripts/server.sh stop
#   scripts/server.sh restart   # rebuild the binary from source, then restart
#   scripts/server.sh status
#   scripts/server.sh restore <snapshot id or file>
#                               # stop, replace the whole database, start again
#
# Data (evelane.db) and logs (evelane.log) live in the repo root, next to the
# binary, snapshots in snapshots/. PORT and HOST are passed through (default
# 4747 / 127.0.0.1).
set -euo pipefail

# A restore file is given relative to where the command was run.
SOURCE="${2:-}"
if [ -n "$SOURCE" ] && [ -e "$SOURCE" ]; then SOURCE="$(readlink -f "$SOURCE")"; fi

ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
PORT="${PORT:-4747}"
URL="http://127.0.0.1:${PORT}/api/boards"
# Labels the health checks in the request stats (GET /api/stats/summary?agent=server-script).
AGENT="server-script"
cd "$ROOT"

running() { pgrep -x evelane >/dev/null; }
healthy() { curl -fs -o /dev/null --max-time 2 -H "X-Evelane-Agent: $AGENT" "$URL"; }

build() {
  echo "building ./evelane"
  bun run bundle >/dev/null
}

start() {
  if running; then
    echo "already running (pid $(pgrep -x evelane | tr '\n' ' '))"
    return 0
  fi
  [ -x ./evelane ] || build
  EVELANE_NO_OPEN=1 nohup ./evelane >/dev/null 2>&1 &
  for _ in $(seq 1 20); do
    if healthy; then
      echo "started (pid $(pgrep -x evelane | tr '\n' ' ')) on port ${PORT}"
      return 0
    fi
    sleep 0.25
  done
  echo "server did not answer on ${URL}; see evelane.log" >&2
  return 1
}

stop() {
  if ! running; then
    echo "not running"
    return 0
  fi
  pkill -x evelane
  for _ in $(seq 1 20); do
    running || { echo "stopped"; return 0; }
    sleep 0.25
  done
  echo "still running after SIGTERM; sending SIGKILL" >&2
  pkill -9 -x evelane || true
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) build && stop && start ;;
  restore)
    [ -n "$SOURCE" ] || { echo "usage: $0 restore <snapshot id or file>" >&2; exit 2; }
    [ -x ./evelane ] || build
    stop
    ./evelane restore "$SOURCE" || { start; exit 1; }
    start ;;
  status)
    if running && healthy; then echo "running (pid $(pgrep -x evelane | tr '\n' ' ')) on port ${PORT}"
    elif running; then echo "process running but not answering on ${URL}"; exit 1
    else echo "not running"; exit 1
    fi ;;
  *) echo "usage: $0 {start|stop|restart|status|restore <snapshot>}" >&2; exit 2 ;;
esac
