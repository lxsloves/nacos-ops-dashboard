#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
for file in "$PROJECT_DIR/.dashboard-data/dashboard.pid" "$PROJECT_DIR/.reload-server.pid" "$PROJECT_DIR/.nginx.pid"; do
  [[ -f "$file" ]] || continue
  read -r pid < "$file"
  if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    command_line="$(ps -p "$pid" -o command=)"
    case "$command_line" in
      *"$PROJECT_DIR/server.js"*|*"$PROJECT_DIR/bin/reload-server"*|*"WEBrick"*|*"nginx: master process"*"$PROJECT_DIR/.nginx.rendered.conf"*)
        kill "$pid"
        ;;
      *)
        echo "PID $pid 的进程与看板不匹配，保留 PID 文件" >&2
        continue
        ;;
    esac
  fi
  rm -f "$file"
done
echo "看板已停止"
