#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

private_ipv4() {
  awk -v address="$1" 'BEGIN {
    n = split(address, octet, ".");
    if (n != 4) exit 1;
    for (i = 1; i <= n; i++) if (octet[i] !~ /^[0-9]+$/ || octet[i] > 255) exit 1;
    exit !(octet[1] == 10 || (octet[1] == 172 && octet[2] >= 16 && octet[2] <= 31) ||
      (octet[1] == 192 && octet[2] == 168) || (octet[1] == 100 && octet[2] >= 64 && octet[2] <= 127));
  }'
}

if [[ -z "${DASHBOARD_BIND_IP:-}" ]]; then
  command -v ip >/dev/null || { echo "自动识别需要 Linux ip 命令，也可以显式设置 DASHBOARD_BIND_IP。" >&2; exit 1; }
  default_ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i+1); exit}}' || true)
  if private_ipv4 "$default_ip"; then
    DASHBOARD_BIND_IP="$default_ip"
  else
    while read -r candidate; do
      if private_ipv4 "$candidate"; then
        DASHBOARD_BIND_IP="$candidate"
        break
      fi
    done < <(ip -o -4 addr show scope global | awk '$2 !~ /^(lo$|docker|br-|veth)/ {split($4, address, "/"); print address[1]}')
  fi
fi

if [[ -z "${DASHBOARD_BIND_IP:-}" ]]; then
  echo "没有识别到服务器内网 IPv4，请用 DASHBOARD_BIND_IP 指定网卡地址。" >&2
  exit 1
fi
export DASHBOARD_BIND_IP
export DASHBOARD_PUBLIC_PORT="${DASHBOARD_PUBLIC_PORT:-18080}"
export DASHBOARD_UID="${DASHBOARD_UID:-$(id -u)}"
export DASHBOARD_GID="${DASHBOARD_GID:-$(id -g)}"
if [[ "$DASHBOARD_UID" == 0 && "$DASHBOARD_GID" == 0 ]]; then
  DASHBOARD_UID=1000
  DASHBOARD_GID=1000
fi

if [[ ! -d dashboard-data ]]; then
  if [[ $(id -u) == 0 ]]; then
    install -d -m 0700 -o "$DASHBOARD_UID" -g "$DASHBOARD_GID" dashboard-data
  else
    install -d -m 0700 dashboard-data
  fi
fi

if [[ "$(stat -c %u dashboard-data 2>/dev/null || stat -f %u dashboard-data)" != "$DASHBOARD_UID" ]]; then
  echo "dashboard-data 的所有者需与容器 UID $DASHBOARD_UID 一致，请调整所有者或指定 DASHBOARD_UID。" >&2
  exit 1
fi

# The optional bundle file is copied outside the image and read from the mounted data directory.
if [[ -f mq-routes.deploy.json && ! -e dashboard-data/mq-routes.json ]]; then
  if [[ $(id -u) == 0 ]]; then
    install -m 0600 -o "$DASHBOARD_UID" -g "$DASHBOARD_GID" mq-routes.deploy.json dashboard-data/mq-routes.json
  else
    install -m 0600 mq-routes.deploy.json dashboard-data/mq-routes.json
  fi
fi

docker compose up -d --build
echo "看板地址：http://$DASHBOARD_BIND_IP:$DASHBOARD_PUBLIC_PORT/dashboard/"
echo "首次初始化管理员时，在服务器读取 dashboard-data/setup-token。"
