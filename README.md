# Nacos 实例运维看板

集中查看多个 Nacos 2 / 3 环境的 Namespace、服务、实例和 MQ 消费状态。添加环境时，按实际部署填写 `http://host:port/` 或 `http://host:port/nacos/`，两种地址分别请求各自的 API 路径。勾选服务与 IP 后，可以对匹配的实例批量上下线、暂停或恢复消费。服务区可以全选当前 Namespace 的服务，实例列表可以全选当前筛选结果或逐项勾选。

## 启动

需要 Node.js 22 或更新版本，无需安装 npm 依赖。

- macOS / Linux 执行 `./start.sh`，停止执行 `./stop.sh`。
- Windows 运行 `start.bat`，在启动窗口按 Ctrl+C 停止。
- Docker 服务器部署执行 `./deploy.sh`，停止执行 `docker compose down`。

打开 [本地看板](http://localhost:18080/dashboard/)。首次访问时创建管理员，密码至少 12 个字符。直接运行 Node 时，默认仅在本机可访问。直接以 Node 运行时可以使用 `DASHBOARD_HOST`、`DASHBOARD_PORT` 配置监听地址和端口。如果通过 HTTPS 反向代理提供访问，设置 `DASHBOARD_SECURE_COOKIES=1` 并保留原始 Host。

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

## 本地测试

运行 `node --test test/server.test.js`。测试使用临时数据目录以及本机模拟的 Nacos 和 MQ 接口。
