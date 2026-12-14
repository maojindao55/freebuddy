# Remote Relay M4 部署前置运维手册（正式微信鉴权与 Relay 出站网络）

本手册覆盖 M4「小程序只读接入」在 Go Relay 部署层的前置准备工作，专门解决 M2 到 M4 的网络出站差异、正式配置校验与环境隔离。

> **当前文档边界：** 本手册只涵盖 M4 部署前置配置与离线/无秘密校验，不执行实际云端部署，不接触真实线上秘密，也不涉及 M5（无界面写入与 Agent 运行）。既有 M2 公网 DEV 流程仍见 [DEPLOYMENT.md](./DEPLOYMENT.md)。

## 为什么 M4 需要独立 Compose Override

在 M2 阶段（[`deploy/compose.yaml`](./deploy/compose.yaml)），`relay` 容器仅加入 `relay_internal`（`internal: true`），在 Docker 层阻断一切公网出站流量。这一设计在 `DEV_AUTH_MODE=true` 时有效，但进入 M4 启用真实微信登录（`DEV_AUTH_MODE=false`）后会产生阻塞：

- `POST /v1/auth/wechat` 必须由服务端 `internal/auth/wechat.go` 发起超时受控的 HTTPS 请求，调用微信官方 `code2Session` 接口（`https://api.weixin.qq.com/sns/jscode2session`）。
- 若 `relay` 仅处于 `internal: true` 网络中，容器无法解析或建立到 `api.weixin.qq.com:443` 的出站 TLS 连接。

为此新增最小 M4 Compose override [`deploy/compose.m4.yaml`](./deploy/compose.m4.yaml)，叠加在 `compose.yaml` 之上使用：

| 组件 / 网络 | M2 (`compose.yaml`) | M4 (`compose.yaml` + `compose.m4.yaml`) | 安全与不变式 |
| --- | --- | --- | --- |
| `relay` 网络 | 仅 `relay_internal` | `relay_internal` + `relay_outbound` | 保留 `relay_internal` 承接 Caddy 反代；仅 `relay` 接入 `relay_outbound` (`driver: bridge`) |
| `relay` 端口 | 仅内部 `expose: 8080` | 仅内部 `expose: 8080` | **绝不**向宿主机发布 `8080` |
| `caddy` | `edge` + `relay_internal`，发布 `80/443` | 复用入口配置，使用 M4 独立状态目录 | `relay_outbound` 和 Relay 凭据仅供 Relay 使用 |
| 宿主机/防火墙 | 既有业务端口（如 `3000`/`8791`）与防火墙不动 | 保持不变 | 不改动既有业务容器、iptables 或入站安全组 |

`Dockerfile` 已在运行镜像（`alpine:3.22`）安装 `ca-certificates`，可供 Relay 验证 `https://api.weixin.qq.com` 服务端证书。

## M4 环境变量与秘密要求（`DEV_AUTH_MODE=false`）

仓库中的 [`deploy/remote-relay.m4.env.example`](./deploy/remote-relay.m4.env.example) 仅用于样例结构演示与离线校验（包含 `REPLACE_ME` 与 `relay.invalid` 占位符），`TOKEN_HASH_PEPPER=REPLACE_ME` 长度不足 16 字节，会被 Relay 启动校验 fail-closed 拒绝，不可直接部署。

实际部署时（由云端运维在隔离环境中操作，不得进入仓库、镜像或命令行参数），环境文件应放置于 root-only 路径 `/etc/freebuddy/remote-relay-m4.env`（属主 `root:root`，权限 `0600`）：

使用支持 `!override` 的 Docker Compose，本地已验证 v2.31.0。命令通过 `RELAY_ENV_FILE` 指定容器环境文件。M4 覆盖配置要求显式传入该路径，并固定容器的 `DEV_AUTH_MODE=false`。

- **`DEV_AUTH_MODE=false`**：必须显式设为 `false`。同时**必须删除** `DEV_AUTH_ADMIN_TOKEN` 与 `DEV_AUTH_HOST_TOKEN`（`internal/config/config.go` 在 `DEV_AUTH_MODE=false` 时若检测到任一 dev token 存在，会拒绝启动）。
- **`WECHAT_APP_ID`**：微信小程序 AppID（必填，非空）。
- **`WECHAT_APP_SECRET`**：微信小程序 AppSecret（必填，非空）。仅存在于 Relay 环境变量中，绝不写入小程序代码包、Git 仓库、镜像层、日志或 API 响应。
- **`ADMIN_OPENID`**：唯一管理员的微信 OpenID（必填，非空）。Relay 调用 `code2Session` 后仅在服务端比对 `openid == ADMIN_OPENID`，并立即丢弃 `session_key`。
- **`TOKEN_HASH_PEPPER`**：服务端 opaque access/refresh token 哈希盐值（`config.go` 强制至少 16 字符；必须使用独立高熵随机值，如 `openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n'` 生成，不写入 shell 历史）。
- **`WECHAT_API_BASE_URL`**：保持默认 `https://api.weixin.qq.com` 即可。`DEV_AUTH_MODE=false` 时 `config.go` 禁止将其覆盖为其他地址。

## TLS 与微信小程序 `request` / `socket` 域名要求

1. **Relay 与 Caddy 域名一致**：
   - `RELAY_DOMAIN`（Caddy 自动申请/续期可信 CA 证书的站点域名）与 `PUBLIC_BASE_URL`（必须为 `https://<domain>`，不得包含路径、查询参数、片段或 userinfo）必须指向同一已解析、按中国大陆法规完成备案（如适用）的专用域名。
   - 真机微信小程序仅信任由受信任 CA 签发的 HTTPS/WSS 证书，不接受自签名证书或裸 IP。
2. **微信小程序后台「服务器域名」配置**：
   - 在微信公众平台「开发管理 -> 开发设置 -> 服务器域名」中，必须同时配置以下两类合法域名：
     - **`request` 合法域名**：`https://<domain>`（用于 `/v1/auth/wechat`、`/v1/auth/refresh`、`/v1/sessions/logout`、`/v1/pairings/claim`、`/v1/hosts/revoke`、`/v1/profile`）。
     - **`socket` 合法域名**：`wss://<domain>`（用于 `/v1/ws/admin`）。
3. **桌面端连接域名**：
   - Electron Host 主动出站连接 `wss://<domain>/v1/ws/host` 以及 `https://<domain>/v1/pairings/start`、`https://<domain>/v1/pairings/cancel`、`https://<domain>/v1/hosts/owner-profile`。
4. **普通链接二维码与头像昵称审核（如启用）**：
   - **扫普通链接二维码打开小程序**：在微信公众平台「开发设置 -> 扫普通链接二维码打开小程序」添加规则前缀 `https://<domain>/pair/v1` → 小程序页面 `pages/pairing/pairing`，并在 Relay 环境文件中配置 `WECHAT_QR_VERIFY_FILENAME` 与 `WECHAT_QR_VERIFY_CONTENT`（Relay 自动在 `/pair/v1/<filename>` 与 `/<filename>` 提供校验文件内容）。
   - **消息推送回调（头像异步内容安全审核）**：在微信公众平台「开发设置 -> 消息推送」配置 URL `https://<domain>/v1/wechat/callback`（明文模式，JSON 或 XML 均可），Token 与 Relay 环境变量 `WECHAT_MSG_PUSH_TOKEN` 一致。
   - **用户隐私保护指引**：在微信公众平台补充声明收集「选中的照片（头像）、昵称」。

## 如何与运行中的 M2 分离

为防止 M4 真实管理员会话/主机配对数据与 M2 DEV 环境相互污染，并保留快速回退 M2 的能力，M4 采用独立隔离维度：

1. **独立 Compose Project Name**：
   - `compose.m4.yaml` 声明项目名 `freebuddy-remote-relay-m4`，与 M2 的容器和网络分离。云端命令显式传入 `--project-name freebuddy-remote-relay-m4`。
2. **独立环境文件与镜像标签**：
   - M4 使用 `/etc/freebuddy/remote-relay-m4.env` 与 `RELAY_IMAGE=freebuddy/remote-relay:m4-YYYYMMDD`，完全不改动 M2 的 `/etc/freebuddy/remote-relay.env` 和 `:m2` 镜像。
3. **独立持久化目录**：
   - Relay SQLite 目录：`/var/lib/freebuddy/remote-relay-m4`（属主 `10001:10001`，`0700`），与 M2 的 `/var/lib/freebuddy/remote-relay` 分离。
   - Caddy 状态目录：`/var/lib/freebuddy/caddy-data-m4` 与 `/var/lib/freebuddy/caddy-config-m4`（属主 `10000:10000`，`0700`），避免 M2/M4 证书缓存与状态混用。
4. **单公网 IP 主机的 `80/443` 端口互斥处理**：
   - `compose.yaml` 中 Caddy 绑定宿主机 `80:80/tcp`、`443:443/tcp`、`443:443/udp`，因此在同一台单公网 IP 云主机上，**M2 Caddy 与 M4 Caddy 不能同时启动监听同一组 `80/443` 端口**。
   - **隔离模式 A（并行运行）**：为 M4 分配独立云主机和域名，与运行中的 M2 并行。当前 Compose 发布端口时绑定宿主机所有地址，同一宿主机增加一个公网 IP 无法解除端口冲突。
   - **隔离模式 B（同机无损切换）**：先按 [DEPLOYMENT.md](./DEPLOYMENT.md) 对 M2 `relay.db` 执行一致性在线备份，再停止 M2 栈（`sudo docker compose --env-file /etc/freebuddy/remote-relay.env -f services/remote-relay/deploy/compose.yaml stop`，保留 M2 容器定义、env 文件与 SQLite 数据不动），确认 `80/443` 释放且既有业务端口（`3000`/`8791`）未受影响后再启动 M4；若需回退 M2，仅需停止 M4 栈并重启 M2。

## 部署前检查（严禁打印真实配置或秘密）

### 1. 仓库样例配置检查（无需 Docker daemon，不含秘密）

以下命令使用仓库样例文件验证 Compose 合并语法、服务列表与网络隔离边界（可在本地或 CI 直接运行）：

```bash
docker compose \
  --env-file services/remote-relay/deploy/remote-relay.m4.env.example \
  -f services/remote-relay/deploy/compose.yaml \
  -f services/remote-relay/deploy/compose.m4.yaml \
  config --quiet

docker compose \
  --env-file services/remote-relay/deploy/remote-relay.m4.env.example \
  -f services/remote-relay/deploy/compose.yaml \
  -f services/remote-relay/deploy/compose.m4.yaml \
  config --services

./services/remote-relay/deploy/validate-m4-artifacts.sh
```

预期 `--services` 输出仅包含：

```text
relay
caddy
```

### 2. 云主机真实环境文件检查（禁止裸执行 `compose config`）

在目标云主机上指向 `/etc/freebuddy/remote-relay-m4.env` 检查时，**严禁执行不带 `--quiet` / `--services` 的 `docker compose config`**，以免向终端或日志输出真实 `WECHAT_APP_SECRET`、`TOKEN_HASH_PEPPER` 等敏感变量：

```bash
sudo env RELAY_ENV_FILE=/etc/freebuddy/remote-relay-m4.env docker compose \
  --project-name freebuddy-remote-relay-m4 \
  --env-file /etc/freebuddy/remote-relay-m4.env \
  -f services/remote-relay/deploy/compose.yaml \
  -f services/remote-relay/deploy/compose.m4.yaml \
  config --quiet

sudo env RELAY_ENV_FILE=/etc/freebuddy/remote-relay-m4.env docker compose \
  --project-name freebuddy-remote-relay-m4 \
  --env-file /etc/freebuddy/remote-relay-m4.env \
  -f services/remote-relay/deploy/compose.yaml \
  -f services/remote-relay/deploy/compose.m4.yaml \
  config --services
```

`validate-m4-artifacts.sh` 在隔离的进程环境中读取仓库样例，使用内存中的渲染结果验证网络和端口。真实环境文件只用于上面的 `config --quiet` 与 `config --services` 检查。样例脚本和部署测试验证以下约束。

- 未发布任何 `8080` 宿主端口；
- `relay` 同时连接 `relay_internal` 与 `relay_outbound`；
- `caddy` 仅连接 `edge` 与 `relay_internal`（绝不接入 `relay_outbound`），且不接收 Relay 认证秘密；
- `relay_internal` 仍保持 `internal: true`，`relay_outbound` 为非 internal 的 `bridge` 网络。

### 3. 部署前就绪清单

- [ ] `/etc/freebuddy/remote-relay-m4.env` 权限为 `0600`、属主为 `root:root`，未包含 `DEV_AUTH_ADMIN_TOKEN` / `DEV_AUTH_HOST_TOKEN`，`DEV_AUTH_MODE=false`。
- [ ] M4 独立数据目录已按正确 UID/GID 创建（`/var/lib/freebuddy/remote-relay-m4` 为 `10001:10001`；Caddy 目录为 `10000:10000`；权限均为 `0700`）。
- [ ] 域名 DNS、备案及云侧安全组（入站 `80/TCP`、`443/TCP`，可选 `443/UDP`；出站放行至 `api.weixin.qq.com:443`；禁止公网开放 `8080`）已确认。
- [ ] 微信小程序后台已配置 `request`（`https://<domain>`）与 `socket`（`wss://<domain>`）合法域名。
- [ ] 若与 M2 共用宿主机，`sudo ss -lntup` 已确认无 `80/443` 端口冲突（M2 已先停止），且 M2 `relay.db` 已备份；既有业务端口保持不动。
- [ ] 以上 `--quiet`、`--services` 与 `validate-m4-artifacts.sh` 检查全部退出码为 `0`。

## 自动化发布

生产环境的镜像构建、人工批准和主机一次性准备见 [DEPLOYMENT.md 的「自动化发布」](./DEPLOYMENT.md#自动化发布)。工作流只重建 `relay` 服务，不覆盖主机上的 `Caddyfile`。
