# Nacos 实例运维看板

集中查看多个 Nacos 2 / 3 环境的 Namespace、服务、实例和 MQ 消费状态。添加环境时，按实际部署填写 `http://host:port/` 或 `http://host:port/nacos/`，两种地址分别请求各自的 API 路径。勾选服务与 IP 后，可以对匹配的实例批量上下线、暂停或恢复消费。服务区可以全选当前 Namespace 的服务，实例列表可以全选当前筛选结果或逐项勾选。

## 启动

直接运行需要 Node.js 22 或更新版本。首次运行或依赖更新后先执行 `npm ci --ignore-scripts` 安装 YAML 解析器。Docker 构建会自动安装。

- macOS / Linux 执行 `./start.sh`，停止执行 `./stop.sh`。
- Windows 运行 `start.bat`，在启动窗口按 Ctrl+C 停止。
- Docker 服务器部署执行 `./deploy.sh`，停止执行 `docker compose down`。

打开 [本地看板](http://localhost:18080/dashboard/)。看板登录会话随访问自动续期，重启后保留。连续 400 天未访问、清除浏览器 Cookie 或主动退出后需重新登录。共享电脑用完请退出。首次访问时创建管理员，密码至少 12 个字符。直接运行 Node 时，默认仅在本机可访问。直接以 Node 运行时可以使用 `DASHBOARD_HOST`、`DASHBOARD_PORT` 配置监听地址和端口。如果通过 HTTPS 反向代理提供访问，设置 `DASHBOARD_SECURE_COOKIES=1` 并保留原始 Host。

## Docker 服务器部署

在已安装 Docker Compose 和 `ip` 命令的 Linux 服务器上，进入仓库目录执行：

```bash
./deploy.sh
```

脚本优先选用默认出口的内网 IPv4，必要时从其他内网网卡选取。启动后会打印访问地址。多网卡环境可指定实际用于访问的网卡地址，例如：

```bash
DASHBOARD_BIND_IP=192.168.1.20 DASHBOARD_PUBLIC_PORT=18080 ./deploy.sh
```

账号、环境、授权及已加密保存的连接凭据保存在项目目录的 `dashboard-data/`。首次打开页面创建管理员时，需要读取服务器上的 `dashboard-data/setup-token`。管理员创建成功后初始化码失效。

使用旧版 Nginx 镜像的部署切换版本时，请用 `./deploy.sh` 初始化数据目录。环境和 MQ 路由按下节重新录入。Windows 上先用旧版的 `stop.bat` 停止 Nginx，再启动新版。

原版本使用 Docker 命名卷时，已有数据仍在原卷中。切换到目录映射前，需要把原卷里的数据库和凭据密钥一起迁移到新目录。

## 账号与环境授权

1. 管理员登录后，在右上角点击「添加环境」，填写 Nacos 地址、环境类型及 Nacos 认证信息。生产环境为新建环境的默认类型。
2. 在「角色管理」创建普通账号，然后为该账号设置每个环境的权限。未授权的环境不会出现在普通用户的环境列表中。
3. 普通用户用自己的看板账号登录。管理员已配置 Nacos 连接时，普通用户可以直接选择获授权的环境。

每个标签页通过 URL 中的 `target` 固定当前环境，刷新后恢复。新标签页没有指定 `target` 时，使用该看板账号在此浏览器上次选择的环境。分享链接不会授予访问权限。管理员可以为环境配置默认 Namespace ID。

| 角色或授权 | 环境范围 | 允许的操作 |
| --- | --- | --- |
| 管理员 | 全部 | 管理环境、创建账号、配置授权、读写实例和 MQ |
| 普通用户 · 无权限 | 无 | 无 |
| 普通用户 · 只读 | 已授权环境 | 查看服务、实例和 MQ 状态 |
| 普通用户 · 读写 | 已授权的非生产环境 | 查看、上下线实例、暂停或恢复 MQ 消费 |
| 普通用户 · 生产环境 | 已授权生产环境 | 只读，服务端拒绝所有实例与 MQ 写入 |

看板密码只保存加盐哈希。环境信息和授权保存在 Git 忽略的 `.dashboard-data/dashboard.json` 或 Docker 部署的 `dashboard-data/dashboard.json`。默认只在服务内存中使用 Nacos 凭据。管理员可以在「连接设置」勾选「在此看板加密保存 Nacos 凭据」，使该环境在重启后仍可连接。密文存入看板数据文件，密钥单独保存为同目录下的 `dashboard.json.key`，仅运行看板的账号可读。迁移时两份文件需要一起保留。未勾选的凭据在重启后需要重新填写。无需认证的环境会保留连接配置。原版保存在浏览器中的环境需要由管理员重新添加并明确标记类型，再按账号授权。

## MQ 路由

需要随部署固定路由时，可把 `mq-routes.deploy.json` 随部署包上传。`./deploy.sh` 会在目标文件不存在时将其复制到 `dashboard-data/mq-routes.json`。应用启动时读取该文件，并按 Nacos 地址、环境类型和 Namespace 匹配。匹配的路由优先于页面保存的值，无需在界面填写。更新现有部署配置文件后重启看板即可生效。

部署文件使用以下格式，`nacosUrl` 和 `production` 要与看板里的环境配置一致。

```json
[
  {
    "nacosUrl": "http://nacos.example.test:8848/nacos/",
    "production": false,
    "namespace": "dev",
    "gateway": "http://gateway:10403/ops/mq/"
  }
]
```

连接环境并选中 Namespace 后，管理员可以在「诊断信息」点击「设置当前 Namespace 的 MQ Gateway」。点击「测试连接」会从看板容器读取并验证当前 Namespace 的 MQ 实例列表，测试不会改动已保存的路由。旧版 Nginx 配置可直接复用同一环境、同一 Namespace 对应的 `proxy_pass` 地址。也可以在「连接设置」中批量填写 Namespace 到 MQ Gateway 的 JSON 对象，例如：

```json
{
  "dev": "http://gateway:10403/ops/mq/"
}
```

如果 MQ 由同一个 Nacos 端口转发，路由可写为相对路径，例如 `{"tools-pre":"/tools-pre/"}`。看板以当前环境的 Nacos 主机和端口为准，从根路径拼接为 `/tools-pre/instances`，不继承 `/nacos/` 前缀。完整 Gateway URL 仍可独立配置。Gateway 地址须能从看板服务访问。配置保存在对应环境，普通用户对 MQ 的读写权限与该环境一致。原有 `.mq-routes/` 中的 Nginx 路由可以按上面的格式重新录入。使用 Docker 宿主机转发 Nacos 时，可设置 `NACOS_FORWARD_FROM` 和 `NACOS_FORWARD_TO` 为原始和转发后的 `host:port`。

将看板部署到另一台服务器时，要单独配置该服务器能访问的 Gateway 地址。仅复制代码不会迁移看板数据、MQ 路由或宿主机的端口转发。若原路由使用 `host.docker.internal`，请确认新主机已提供对应的转发并能从容器访问。在新看板选择对应环境和 Namespace，用「测试连接」核对实例列表后再保存。

## 灵境 System 分镜视频转存

在配置了 MQ Gateway 的环境选择 Namespace，刷新实例。看板从 `GET /ops/mq/instances` 读取 `yueyi-system` 的 `status.storyboardTransfer`。System 与 Gateway 均需支持该字段。实例列表区分容器接受的目标 `configuredConcurrency`、实际消费者数 `consumerCount`（含空闲）和正在处理的任务数 `status.activeCount`。未启用的实例不提供消费操作。旧版缺失指标时显示未知，保留已有的暂停、排空和恢复流程。

### 调整共享配置

仅看板管理员可点「调整转存并发」。确认框显示环境、Namespace 和所有登记的 System HTTP 节点，包括当前筛选隐藏的节点。操作作用于共享配置，后续接入该配置的节点也会收到更新。手输正整数，范围由 System 的 Java int 决定（1 至 2147483647），按实际资源容量设置。看板不会重启服务或恢复已暂停的消费者。

服务端沿用当前环境的 Nacos 连接。只修改 `DEFAULT_GROUP / yueyi-system.yml` 中的 `ai.storyboard.transfer.concurrency`，缺项默认 20。当前写入支持验证过的 Nacos 2.5.1 普通配置，要求账号有配置读写、服务目录和灰度查询权限。提交前核对节点、版本、配置摘要及灰度，使用 `casMd5` 条件写入，随后回读原文和元数据。多文档、别名或不明确的 YAML 不会写入。已存在 IP 灰度时整份配置只读，显示灰度名单和目标。Nacos 的普通配置 CAS 不覆盖灰度名单或元数据，不能跨接口锁定灰度发布，请错开其他配置发布窗口。这里按默认配置和 IP 灰度区分节点，不推断标签路由。

「已配置」表示 Nacos 回读成功。实际生效需要运行中的每个容器上报对应目标和消费者数，看板最多自动跟踪一分钟，之后可手动刷新。失败或超时先核对当前配置和实例，系统不会自动重试写入。

### 队列积压

可选配置文件为数据目录下的 `transfer-queues.json`（Docker 默认 `dashboard-data/transfer-queues.json`）。仅在部署主机配置，让看板进程可读，权限建议 0600，重启看板加载。按 Nacos 根地址、环境类型、Namespace 和主队列名各配置一条。使用受信的 RabbitMQ Management 地址和只读监控账号，服务端需要能访问该端点。示例中的账号字段留空，在部署时填写，勿提交凭据。

```json
[
  {
    "nacosUrl": "http://nacos.example.test:8848/nacos/",
    "production": false,
    "namespace": "dev",
    "queueName": "system.storyboard-transfer.dev.v1",
    "url": "https://broker.example.test",
    "vhost": "/",
    "username": "",
    "password": ""
  }
]
```

`queueName` 取实例上报的实际主队列名。同环境共享队列只显示一次，不受实例筛选影响。服务端分别查询主队列、`.retry` 和 `.dead` 的管理 API，主队列显示 Ready 和未确认，重试和死信显示各自的消息总数。RabbitMQ 需启用管理统计，缺少权限、统计或队列时显示未知。浏览器仅接收队列名和数字。

## 灵境 Agent 单台排空

### 接入

使用标准 MQ Gateway 路由的环境无需新增配置或密钥。Gateway 和 Agent 更新到支持排空的版本后，登录看板，选择对应环境和 Namespace，刷新实例。在 `yueyi-agent` HTTP 实例的「附加信息」查看状态和计数，在同一行操作。Dubbo 实例不提供接单控制。

看板按当前环境和 Namespace 选择已有的 MQ Gateway 路由，部署侧路由优先。相对路径沿用 Nacos 主机转发。看板保留协议、主机、端口和代理前缀，只将路径末尾的 `/ops/mq/` 替换为 `/ops/agent/`。

| 已有 MQ 路由 | Agent 状态查询路径 |
| --- | --- |
| `/ops/mq/` | `/ops/agent/instances` |
| `/prod-api/ops/mq/` | `/prod-api/ops/agent/instances` |
| `/tools-pre/` 等自定义别名 | 无法推导，页面提示不支持，原 MQ 功能不变 |

- `GET /ops/agent/instances` 获取实例状态。看板核对 Namespace，并将返回的分组和 Nacos 实例分组比对。
- `POST /ops/agent/instances/action` 停止或恢复单个进程接单。看板在提交前和回读时都核对注册标识、版本、进程 UUID 和分组。

本地联调可用隔离的测试 Nacos 和标准路由 `http://gateway:10403/ops/mq/`。若 MQ 可用但 Agent 返回 404，请检查 Gateway 版本和反向代理是否也转发 `/ops/agent/`。Agent 操作不会发出 MQ 消费控制请求。

有环境读取权限即可查看状态。**生产环境和 `tools-pre` 的 Agent 操作仅限看板管理员**，即使该环境在看板中标记为非生产也适用。其他非生产环境沿用读写授权。原有 Nacos 上下线和 MQ 消费操作的权限不变。看板在当前标签页保留操作记录，服务端日志记录账号 ID、目标、动作及核验结果。Gateway 接口不验证看板账号，部署时应限制上游运维接口的直接访问。

### 排空和恢复

- 点击「排空并停止接单」并确认单台目标。看板对在线实例执行一次 Nacos 下线，每 3 秒核对一次注册信息和进程，最多等待 10 分钟。整轮 `accepted` 包含排队、执行和收尾，不能仅凭 `queued` 或 `active` 清零判断完成。
- 确认同一注册实例、版本和进程仍健康就绪，Nacos 已下线、进程报告 `DOWN`、路由版本一致且三项计数全为零，才发出 `SEAL`。回读仍满足这些条件且 `sealed=true` 才显示「已停止接单」。
- 等待时可以中止。超时、换进程、冲突、撤权或回读失败时，刷新并重新核对实际状态。已经提交的请求可能已经生效，看板不会重试写操作或自动上线。
- 「恢复接单」仅发送 `RESUME` 并回读同一进程的 `sealed=false`。需要重新引流时，再使用现有的「上线」按钮。

## 本地测试

运行 `node --test` 验证授权、MQ 路由复用、单台操作和回读。测试使用临时数据目录和本机模拟的 Nacos、MQ 与 Agent Gateway。

使用 Playwright 自带的独立无头 Chromium 验证 Agent 和转存操作的完整点击流程。也可临时安装测试依赖，运行时无需真实服务或密钥。

```bash
deps=$(mktemp -d)
npm install --prefix "$deps" playwright
"$deps/node_modules/.bin/playwright" install chromium
PLAYWRIGHT_BUNDLED_CHROMIUM=1 NODE_PATH="$deps/node_modules" node --test e2e/*.browser.js
```

## 发布工具 API Token

管理员使用已有看板会话，从同源调用 `POST /api/admin/tokens`。请求为
`{"userId":"账号 ID","environmentId":"环境 ID","namespace":"tools-test","scopes":["nacos:read","mq:read"],"ttlSeconds":3600}`。
响应中的 `token` 仅返回一次。有限期最长 90 天。显式传入 `"ttlSeconds": null` 可签发永久 Token，响应和列表中的 `expiresAt` 为 `null`。永久 Token 仍受当前账号授权约束，可手动撤销。使用 `GET /api/admin/tokens`
查看元数据，使用 `DELETE /api/admin/tokens/<id>` 撤销。通过受信 HTTPS 入口传输并在发布工具中使用凭据存储。

调用时发送 `Authorization: Bearer <token>` 和 `X-Dashboard-Environment: <环境 ID>`。
Nacos 请求必须传唯一的 `namespaceId`，空值对应 `public`。

| 权限 | 现有接口 |
| --- | --- |
| `nacos:read` | GET `/nacos/v3/admin/ns/instance/list`、`/nacos/v3/admin/ns/service/list` 或 v2 `/nacos/v1/ns/catalog/{services,instances}` |
| `nacos:write` | PUT `/nacos/v3/admin/ns/instance/partial` 或 `/nacos/v1/ns/instance`，每个实例单独传完整定位参数和 `enabled`，批量时逐项确认结果 |
| `mq:read` | GET `/mq-api/<namespace>/instances` |
| `mq:write` | POST `/mq-api/<namespace>/instances/action`，请求包含 namespace、group、service、instanceId、version 和 PAUSE 或 RESUME |
| `agent:read` | GET `/agent-api/<namespace>/instances` |
| `agent:write` | POST `/agent-api/<namespace>/instances/action`；排空期间的 GET 可发送 `X-Dashboard-Require-Write: 1` |

Agent 发布流程先确认实例身份并通过 Nacos 摘流，轮询到进程排空后提交
SEAL，随后回读确认。RESUME 独立恢复接单，需另行上线。Agent 操作体包含 namespace、group、service（yueyi-agent）、instanceId、version、processId 和 action（SEAL 或 RESUME）。权限按当前账户授权重新核对，普通账号无法借 Token 写入生产或
`tools-pre`，Token 无法管理账户、环境或签发其他 Token。审计仅记录令牌 ID、
账户 ID、权限范围和响应状态等元数据。
