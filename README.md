# nacos-ops-dashboard

本地 Nacos 实例管理面板。单文件 HTML + 自带 nginx,跑在 18080 端口。

## 干什么的

- 浏览本机 Nacos (`127.0.0.1:8848`) 的服务和实例
- 按 namespace / group / IP / 健康状态 / 上线状态筛选
- 批量上下线实例
- 在「MQ 消费管理」查看消费状态，按实例单独或批量暂停、恢复
- 浏览器里**弹窗配置 Nacos 地址**,自动写入 nginx 并 reload,无需重启

不是 Nacos 官方控制台的替代品,只是平时手动操作实例时省得在原版控制台里翻页面。

## 支持的平台

| OS | 架构 | nginx 来源 |
| --- | --- | --- |
| macOS | arm64 (Apple Silicon) | homebrew nginx(已 commit 到 bin/)|
| macOS | x86_64 (Intel) | homebrew nginx |
| Linux | x86_64 | apt / yum / dnf / apk nginx |
| Linux | arm64 / aarch64 | apt / yum nginx |
| Linux | armv7 | apt / yum nginx |
| Linux | x86 (32 位) | apt / yum nginx |
| Linux | Alpine | apk add nginx |
| FreeBSD / OpenBSD / NetBSD | 通用 | pkg / ports nginx |
| Windows | x86_64 | nginx.org 官方 nginx/Windows(已 commit 到 bin/)|

**所有平台 nginx 二进制都在 `bin/` 里,clone 后 0 安装**,直接 `./start.sh` 或 `start.bat` 即可。

## 启动

**macOS / Linux / BSD:**
```bash
./start.sh
# 浏览器打开 http://localhost:18080/dashboard/
# 第一次打开会弹窗让你设置 Nacos 地址 → 输入 → 自动 reload
./stop.sh
```

**Windows (cmd):**
```cmd
start.bat
:: 浏览器打开 http://localhost:18080/dashboard/
:: 第一次打开会弹窗让你设置 Nacos 地址 → 输入 → 自动 reload
stop.bat
```

## 运行时依赖

| 组件 | macOS / Linux / BSD | Windows |
| --- | --- | --- |
| bash / cmd | bash(系统自带)| cmd / PowerShell(系统自带)|
| `envsubst` | gettext 包(`brew install gettext` / `apt install gettext-base`)| PowerShell 替代 |
| `kill -0` 等 coreutils | 系统自带 | PowerShell `tasklist` 替代 |
| reload-server | bash + BSD nc(Mac) / GNU nc(Linux)| PowerShell 5+ |

**不需要任何额外安装**。如果某个工具真没装,`start.sh` / `start.bat` 会给出明确报错指引。

## Nacos 地址配置

单上游部署打开看板时会弹出 Nacos 地址设置。可用 `http(s)://host:port/nacos/`，默认 `http://127.0.0.1:8848/nacos/`。这个模式会修改看板服务器的共享 Nginx 配置。

多人或多环境共用看板时，在 `.mq-routes/` 配置允许访问的 Nacos 环境。看板会显示「环境」下拉框。浏览器记住默认选择，地址栏中的 `target` 固定当前标签页，登录状态按环境保存。

```nginx
location = /__admin__/api/nacos-profiles {
    default_type application/json;
    return 200 '{"profiles":[{"id":"qa","label":"测试","url":"http://nacos.example.test:8848/nacos/","namespace":"public"}]}';
}
location ^~ /nacos-targets/qa/ {
    proxy_pass http://nacos.example.test:8848/nacos/;
    proxy_set_header Host $proxy_host;
    proxy_hide_header X-Nacos-Upstream;
    add_header X-Nacos-Upstream $proxy_host always;
}
location = /__admin__/api/nacos-url {
    return 405;
}
```

为每个环境配置一条固定代理。只对本机开放的环境需要同时限制列表和代理入口。环境的 `namespace` 用于默认选择，MQ 仍按实际 Nacos 上游和命名空间匹配。

## MQ 消费管理

看板连接时自动区分 Nacos 2 和 3。Docker 建立独立看板时，可用 `NACOS_STARTUP_URL` 指定默认 Nacos 地址，格式为 `http(s)://host:port/nacos/`。地址须从容器可达。首次打开看板会带出该地址，账号仍由操作者输入。

在 Dashboard 的实例列表查看 MQ 消费状态，可按服务、MQ 版本和消费状态筛选。MQ 数据按命名空间、分组、服务、集群及 IP 和端口匹配到 Nacos 实例行，覆盖 AI 异步轮询、画布重拍拼接、积分及返佣/存储扩容。暂停后等到该行显示「已暂停」，再进行实例下线或发布。

看板按实例列表所用的 Nacos 上游地址和 Namespace 选择 MQ Gateway。每个要管理的环境在 `.mq-routes/` 放一个 Nginx 配置，路径为 `/mq-api/<Nacos 上游 host:port>/<Namespace>/`，转到该环境已开放 MQ 运维的 Gateway。Nacos 经宿主机转发时，以 Nacos 接口响应的 `X-Nacos-Upstream` 为准。当前环境未配路由时，诊断区会提示原因。

例如，将本机 Nacos 的 `tools-local` 命名空间接到本机 Gateway，可创建 `.mq-routes/local.conf`：

```nginx
location ^~ /mq-api/127.0.0.1:8848/tools-local/ {
    proxy_pass http://127.0.0.1:10403/ops/mq/;
    proxy_set_header Cookie "";
    proxy_connect_timeout 3s;
    proxy_read_timeout 30s;
    proxy_next_upstream off;
}
```

Docker 会只读挂载这个目录。Gateway 地址须从容器可达，例如通过宿主机已建立的私有转发。MQ 请求无需填写后台登录令牌，Nacos 登录继续用于加载实例列表和管理实例上下线。

Gateway 通过内网直连三个消费者的 MQ 运维接口。先更新 Gateway，确认常规路由已隔离消费者内部接口，再更新消费者。修改 Dashboard 代理后，用现有启动方式重新加载配置。

## 升级 nginx

仓库维护者跑 `bin/install-nginx.sh`(macOS/Linux)或 `install-nginx.bat`(Windows),从 nginx.org 下载最新版替换 `bin/nginx-<os>-<arch>`,然后 commit。

## 端口冲突

默认 18080,要换就改 `nginx-local.conf` 第 2 行 `listen`,然后重启。

## 已知限制:Docker Desktop for Mac 访问不到内网 Nacos

如果你在 Mac 上用 `docker compose up -d` 跑,dashboard 反代到 **Mac 主机的内网 Nacos** 会失败(返回 504/502)。

**根因**:Docker Desktop 的 Docker 引擎是跑在一个 Linux 虚机里的(QEMU/HyperKit),这个 VM 跟 Mac 主机的网络栈是隔开的,容器无论走 bridge 还是 host 模式都到不了 Mac 的内网段(比如 `172.x` / `10.x` / `192.168.x` 等)。

**绕法**:
- **本机用 `./start.sh` 启动**(最简单),不走 Docker,直接走 Mac 自己的网络栈,内网/公网都通
- **Nacos 换成公网地址**,容器反代到公网 Nacos 是通的
- **在 Linux 机器上跑 Docker**(物理机/VM/云),没这限制

普通 Linux 上跑 Docker 没这个问题。

## 安全

- 仅监听本机 (`allow 127.0.0.1`, `deny all`)
- 管理接口 `/__admin__/` 只允许 127.0.0.1 访问,前端弹窗走它
- 凭据走浏览器 `sessionStorage`,**关闭浏览器标签页就清掉**
- 不要把 `nginx-local.conf` 部署到公网或者去掉访问限制
