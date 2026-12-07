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
# Data (evelane.db), snapshots/ and evelane.log live in the data folder:
# ~/.local/share/evelane, or $EVELANE_DATA_DIR (`./evelane data-dir` prints
# it). The server writes its pid to evelane.pid there; this script acts on
# that process only. PORT, HOST and the EVELANE_* settings are passed through
# (default 4747 / 127.0.0.1).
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

build() {
  # stderr: data_dir's callers read its stdout.
  echo "building ./evelane" >&2
  bun run bundle >/dev/null
}

data_dir() {
  [ -x ./evelane ] || build
  ./evelane data-dir
}

# The server's pid, if evelane.pid names a live evelane process.
server_pid() {
  local file pid
  file="$(data_dir)/evelane.pid"
  [ -f "$file" ] || return 1
  pid="$(tr -dc '0-9' <"$file")"
  [ -n "$pid" ] || return 1
  # A pid left by a crash may since belong to another program.
  [ "$(ps -p "$pid" -o comm= 2>/dev/null)" = "evelane" ] || return 1
  echo "$pid"
}

running() { server_pid >/dev/null; }
healthy() { curl -fs -o /dev/null --max-time 2 -H "X-Evelane-Agent: $AGENT" "$URL"; }

start() {
  if running; then
    echo "already running (pid $(server_pid))"
    return 0
  fi
  [ -x ./evelane ] || build
  local out
  out="$(mktemp)"
  # Its stderr, to say why if it exits at once; stdout (a line per request) is dropped.
  EVELANE_NO_OPEN=1 nohup ./evelane >/dev/null 2>"$out" &
  local pid=$!
  for _ in $(seq 1 20); do
    if running && healthy; then
      echo "started (pid $(server_pid)) on port ${PORT}"
      rm -f "$out"
      return 0
    fi
    # It exited at once (another server holds the data folder or the port): say why.
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "server did not start:" >&2
      cat "$out" >&2
      rm -f "$out"
      return 1
    fi
    sleep 0.25
  done
  rm -f "$out"
  echo "server did not answer on ${URL}; see $(data_dir)/evelane.log" >&2
  return 1
}

stop() {
  local pid
  if ! pid="$(server_pid)"; then
    echo "not running"
    return 0
  fi
  kill "$pid"
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || { echo "stopped"; return 0; }
    sleep 0.25
  done
  echo "still running after SIGTERM; sending SIGKILL" >&2
  kill -9 "$pid" 2>/dev/null || true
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
    if running && healthy; then echo "running (pid $(server_pid)) on port ${PORT}"
    elif running; then echo "process running (pid $(server_pid)) but not answering on ${URL}"; exit 1
    else echo "not running"; exit 1
    fi ;;
  *) echo "usage: $0 {start|stop|restart|status|restore <snapshot>}" >&2; exit 2 ;;
esac
