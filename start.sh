#!/usr/bin/env bash
set -euo pipefail
umask 077

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNTIME_DIR="$PROJECT_DIR/.dashboard-data"
PID_FILE="$RUNTIME_DIR/dashboard.pid"
LOG_FILE="$RUNTIME_DIR/dashboard.log"
PORT="${DASHBOARD_PORT:-18080}"

command -v node >/dev/null || { echo "请安装 Node.js 22 或更新版本" >&2; exit 1; }
mkdir -p "$RUNTIME_DIR"
if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "看板已启动。若需重启，请先运行 ./stop.sh"
  exit 0
fi
if [[ -f "$PROJECT_DIR/.nginx.pid" ]] && kill -0 "$(cat "$PROJECT_DIR/.nginx.pid")" 2>/dev/null; then
  "$PROJECT_DIR/stop.sh"
fi

nohup node "$PROJECT_DIR/server.js" >> "$LOG_FILE" 2>&1 </dev/null &
pid=$!
printf '%s\n' "$pid" > "$PID_FILE"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$PID_FILE"
    tail -n 8 "$LOG_FILE" >&2
    exit 1
  fi
  if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/session" >/dev/null 2>&1; then
    echo "看板已启动：http://localhost:$PORT/dashboard/"
    exit 0
  fi
  sleep 0.2
done
echo "看板未通过启动检查，请查看 $LOG_FILE" >&2
exit 1
