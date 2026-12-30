# FreeBuddy 远程管理员 · 微信小程序

原生 TypeScript 微信小程序，属于总控方案
[`docs/plans/2026-09-01-001-remote-admin-control-master-plan.md`](../../../docs/plans/2026-09-01-001-remote-admin-control-master-plan.md)
的 M4/M5 方向（[小程序实施方案](../../../docs/plans/2026-09-01-005-remote-admin-wechat-miniprogram-plan.md)
的 W1–W5 纯 TS 基础层、配对与会话控制页面）。

**当前已实现 M5（W1–W5）及后续交互完善**：消费已冻结的 `protocol/remote/v1`，支持微信管理员登录
（`wx.login` → `POST /v1/auth/wechat` → access/refresh 轮换）、微信通用链接与小程序扫码一次性配对、
多电脑切换/管理/解除绑定（`pages/computers` 与 `services/hostControl.ts`）、主机快照与会话浏览、
新建会话、发送消息、实时流式输出、停止运行、权限与认证审批、未知结果确认、
Codex / Antigravity 用量查询（`usage.summary`，含凭据待刷新时的上次缓存展示）、独立「我的」设置页（`pages/settings`）与交互式演示沙箱。
小程序工程已配置已审核的生产 Relay 域名；任务、工作流和委托控制属于 W6。**远程终端（W7）已取消**。
本地与跨端集成链路均已通过自动化验证；真机弱网回归与发布加固属于 W8。

## 当前范围（W1–W5：连接/恢复/配对/会话写与流式控制）

W1 已实现（脚手架与环境）：

- 微信开发者工具可识别的工程配置：`project.config.json`（`miniprogramRoot`、`useCompilerPlugins: typescript`、`urlCheck: true`）、`app.json`、`app.wxss`、`app.ts`。
- 环境配置与安全约束：`local` / `dev` / `prod` 三套命名环境，按 `wx.getAccountInfoSync().miniProgram.envVersion` 选择。
- 可注入的微信 API adapter：`login` / 存储 / `request` / `connectSocket` / 网络状态 / 客户端信息的薄层封装。
- App 级错误边界：统一处理 `onError`、`onUnhandledRejection`、`onPageNotFound`，输出前强制脱敏与截断。
- 登录视图：连接页按 `AuthState` 渲染微信登录状态（未登录 / 登录中 / 非管理员被拒 / 网络失败 /
  已过期 / 已登录），DEV 会话单独标注为不是微信登录（`services/loginView.ts`）。
- Node 单测环境：`typecheck` / `test` / `emit:check` / `prepare:devtools` 脚本，覆盖配置约束、
  adapter、错误边界、占位页和协议 fixture。

W2 纯 TS transport 已实现并单测覆盖（**没有新增 page**）：

- `utils/scheduler.ts`：定时器 seam，使重连/心跳在单测中确定性可观测。
- `services/relaySocket.ts`：App 级**单例** socket，状态机
  `signedOut → connecting → authenticating → online`，另有 `backoff / offline / forbidden /
  incompatible`；generation guard 忽略旧 socket 回调、单重连定时器、指数退避 + jitter、
  认证失败停止自动重试、一次性 ping nonce 心跳、前后台与网络变化的边界处理。
- `protocol/frameRules.ts`：入站准入管道（帧上限 → JSON → schema → 方向 → 是否 pre-auth →
  主机身份），任何「不是发给 admin」的帧、错 host 的帧、未知方法都在进入 store 前被丢弃计数。
- `services/rpcClient.ts`：有界 pending map、`requestId` 关联（不用 seq）、按方法规格的超时、
  晚到响应记为 late 且不再应用、写方法与未注册方法在生成帧之前被拒绝。
- `services/adminConnection.ts`：App 级组合层——transport 掉线时立即以 `unknownOutcome`
  结束所有 pending 请求，并持有仅内存的操作令牌与显式 `hostId`。
- `config/devAccess.ts` + `services/adminSession.ts`：本地 DEV 直连闸门（仅 `local` 环境、
  仅字面 loopback 端点、仅 `develop`/`trial`、需显式开启），令牌只在内存，不写 WeChat 存储、
  不进 UI、不进日志。

W2 明确未做：

- 没有 host 发现：Relay 没有 `/v1/hosts`，`hostId` 由 W4 的 claim 结果或 DEV 操作员显式填写。
- 微信管理员登录的**服务端联调与真机验证**尚未进行（客户端已实现，见下节）。

W3 第一单元（resume + stores 接线，**仍然没有新增 page**）：

- `services/resumeManager.ts`：按 host 记录「最后完整应用」的 `lastSeq` 与快照基线 `baseSeq`。
  重复 seq 幂等忽略且不移动游标；缺口（seq > lastSeq + 1）立即停流并请求快照；
  seq 落到快照基线之前视为主机序号回退，同样请求快照；快照原子替换 `baseSeq`。
- **游标必须与可重建状态一致**：只有实体缓存还在（`materialized`）时 `resumeFrom` 才返回游标，
  因此冷启动、缓存被丢弃、切换主机之后都走完整 `sync.snapshot`，不会出现「只有游标没有实体
  却跳过初始快照」。持久化只写 `{hostId → {baseSeq, lastSeq}}`（`services/resumeCursorStorage.ts`），
  读入时按白名单清洗，不存任何实体、内容或令牌。
- `services/adminState.ts`：唯一的「线上数据意味着什么」决策点——`auth.ok` 后 resume 或取快照、
  事件按 seq 闸门放行、快照（帧与 RPC 两条入口）走同一条替换路径、有界分页读取。
  接受快照、切换主机与注销都会推进一个 generation 计数，因此「新快照帧 vs 在途
  `sync.snapshot`」「快照 vs 在途分页」「注销 vs 在途快照/分页」三类竞态里，被取代的一方
  一律丢弃，不会把已经作废的实体或游标写回缓存。
- `stores/*`（connection/host/conversation/message）接入并单测：快照整体替换、事件按
  `updatedAt`/`createdAt` 合并、分页 `fetchSeq` 与主机切换的双重丢弃、
  实体字段白名单（`stores/entityFields.ts`）不缓存未知字段与 token 形字段。
- `adminConnection` 只做接线：`auth.ok` / 事件 / 快照交给 `adminState`，`setHostId` 触发换主机
  清缓存与重建基线，前后台与关闭时 flush 游标，注销清空缓存、游标与持久化。

W3 第二单元（home / conversations / chat 只读页面 + App 单例接线）：

- `platform/pageRuntime.ts`：页面/导航 seam（`navigateTo` / `navigateBack` / `reLaunch` /
  标题 / toast / confirm / 停止下拉）。页面控制器因此可在 Node 里用记录型 double 单测，
  且**没有**「打开任意 URL」这类方法。
- `services/appSession.ts`：App 级单例——**唯一** `AdminConnection`（一个 socket、一个 RPC
  client、一个 resume manager）+ **唯一**网络状态监听（`start()` 幂等，`dispose()` 释放）。
  `app.ts` 在 `onLaunch` 注册监听、`onShow` 触发前台重连、`onHide` 先落游标再挂起。
- `services/devConnect.ts`：本地 DEV 直连的唯一入口与闸门。端点只来自环境表（local =
  `ws://127.0.0.1:8080`）并复用 `config/devAccess.ts` 的字面回路断言；令牌只进内存、
  不写存储、不进日志、不进页面数据（页面只见到固定掩码）；`signOut()` 同时清空令牌、
  主机标识、实体缓存与持久化游标。接口里**没有** `setEndpoint`，也没有任何主机发现调用。
- `services/pageViews.ts`：纯视图构建器——连接横幅（online/connecting/authenticating/backoff/
  offline/signedOut/forbidden/incompatible）、home/conversations/chat 三种视图、以及
  `renderMessageText`（纯文本：去控制字符、保留换行、限长 4000；不解析 HTML/Markdown/scheme）。
  W3 阶段 `ChatView.canSend` 曾固定为 `false`（W5 起按写门控受控开放）。
- `pages/index`（连接页）、`pages/home`、`pages/conversations`、`pages/chat`：每页一个
  controller（`pages/*/controller.ts`，纯逻辑、可单测）+ 一个极薄 `.ts` 适配 `Page({...})` 与
  `setData`。`onShow` 订阅、`onHide`/`onUnload` 退订；退订后任何晚到响应都不会写页面
  （缓存仍由 App 更新，因此重新进入代价很低）。
- 分页有界：会话 50/页、消息 50/页，store 上限 200（会话）与 200/线程 × 12 线程；离线、
  在途、`hasMore=false` 时 `loadMore` 直接拒绝。
- `adminConnection` 增加一处接线：把 socket 状态镜像进 `stores.connection`，页面只订阅一个
  连接状态源（状态/原因/limits + resync/诊断）。

W3 阶段保留的边界（已由 W4/W5 接替或仍待后续单元）：

- W3 当时未开放写方法与 `RunStore`；W5 已落地 `conversation.send` / `run.stop` /
  `permission.respond` / `authentication.respond` 与 `stores/runStore.ts`。
- 微信登录已接入客户端与本机跨端联调，真机合法域名/TLS/弱网回归仍属 W8 验收。
- `workflow.*` / `delegation.*` 写动作（W6）仍未开放。

W4 配对（扫码 / 手动输入 + one-time claim）已实现：

- 新页面 `pages/pairing/pairing`（`app.json` 第二个路由，连接页仍是启动页）。入口只在**微信管理员
  登录后**出现（`canPair`）；DEV 操作令牌不是微信凭证，不显示配对入口，也不能用于 claim。
- **扫码**走 `platform/wechatApi.ts` 新增的 `scanCode()` seam（`scanType: ["qrCode"]`），页面不直接
  调用 `wx.scanCode`。扫码文本只经生成绑定的 `parsePairingQrPayload` 准入：必须是
  `freebuddy-remote://pair/v1?pairingId=…&secret=…`，scheme/version/参数顺序/长度（`pairingId` ≤128、
  secret 43–86）全部由协议绑定决定；另加 512 字符上限，超长内容在正则前拒绝。附加 `relay=`、
  `http(s)://`、错误版本或短 secret 一律失败，因此二维码无法把请求指向别的 Relay。
- **手动输入**是「配对 ID + 高熵 secret」，提交前用 `parsePairingClaimRequest` 校验；协议明确
  `displayCode` 只是 caption、不是 claim 字段（invalid fixture `pairing-claim-code-only.json` 已冻结），
  页面文案也说明短码只能人工核对，不能代替 pairingId + secret。
- `services/pairingClient.ts` 固定在 **环境表决定的 `<httpBaseUrl>/v1/pairings/claim`** 上 POST，
  没有 endpoint setter；body 恰为 `{pairingId, secret}`，access token 只进 `Authorization: Bearer`。
  响应经 `parseHttpBody("PairingClaimResponse")` 校验；错误分为 `expired / already_claimed / not_found /
  non_admin / unauthorized / invalid_request / missing_credential / network / invalid_response /
  rate_limited / server_error`，每种都有独立、固定、脱敏的提示。
- secret 只存在于页面控制器的闭包中：**不进入页面 state、WXML 文本、存储或日志**；页面输入框是
  `password`，被接受后立即清空。成功、过期/已领取/不存在/非管理员等终态、reset 与 `onUnload`
  都会丢弃它；只有网络类可重试失败会保留到重试（仍然不回显）。
- claim 是单飞：按钮双击只发一次请求。成功后立即通过 `setHostId(hostId)` 保存 claim 返回的主机 ID，
  小程序重新打开时会恢复该选择。点「进入只读主控台」后连接并跳转到主机首页，快照沿用现有的 `adminState` 恢复逻辑。
- `tests/pairing-client.test.ts` 与 `tests/pairing.test.ts` 覆盖：只提交到配置 Relay、body 精确、
  QR 非法 scheme/version/长度/夹带 `relay=`、短 secret、display code 拒绝、错误分类、单飞、
  secret 不出现在页面数据、成功选主机后真实 `AdminConnection` 发出 `sync.snapshot`。

W4 管理员紧急撤销（`POST /v1/hosts/revoke`）已实现（后续已整合至 `pages/computers/` 与共享服务 `services/hostControl.ts`）：

- 仅在微信管理员登录（`credentialSource === "wechat_code"`）且存在目标主机 `hostId` 时可用，
  支持在「我的电脑」页切换、重连或解除绑定。DEV 操作令牌不是管理员身份，既不显示撤销入口，
  调用控制器也会拒绝；没有目标主机时不发请求。
- `services/hostRevokeClient.ts` 固定在 **环境表决定的 `<httpBaseUrl>/v1/hosts/revoke`** 上 POST，
  没有 endpoint setter；body 恰为生成绑定校验过的 `{hostId}`（`parseHostRevokeRequest`），access
  token 只进 `Authorization: Bearer`，**不进入 URL、body、页面 state、确认弹窗文本或日志**。
  响应经 `parseHostRevokeResponse` 校验，且必须回显同一个 `hostId`，否则按 `invalid_response`
  拒绝，避免代理或漂移让客户端清错主机。
- **危险动作必须确认**：每次点击都先 `showConfirm`，说明“解除绑定 + 立即断开 + 只有重新扫码
  配对才能恢复”；取消或弹窗失败不发请求。请求单飞，双击只发一次。
- 成功后按顺序 `setHostId(null)`（清空主机选择与该主机的缓存/游标）与 `close()`（断开 socket），
  home 立即变为“尚未获取主机状态 + 未连接”，不会继续显示在线；失败则保留原选择与连接。
- 失败提示区分 **401（登录失效）/ 404（主机不存在或已解除绑定）/ 网络不可用**，以及 403
  非管理员、400 非法主机标识、429 限流、500 服务端错误；消息固定、脱敏，不含 token。
- `tests/host-revoke-client.test.ts` 与 `tests/home-revoke.test.ts` 覆盖：固定端点与精确 body、
  token 只在 Authorization 头、非法 hostId 不发请求、401/404/网络/403/429/500 分类、响应回显
  另一个 host 被拒、确认取消不发请求、成功后清空选择/断开/不再 online、失败保留绑定、单飞、
  token 不出现在页面数据或确认文本。

W4 明确未做 / 已知协议与跨组件缺口（未改协议、未越权改 Relay）：

- **确认页无法显示「主机名称 + 配对到期时间」**：`expiresAt` 只在主机侧
  `PairingStartResponse` 中返回，而小程序收到的是只有 `pairingId` + `secret` 的二维码；
  `PairingClaimResponse` 只有 `hostId/keyId/displayName`，没有 `expiresAt`。因此页面只能显示
  「默认 5 分钟有效」的固定提示，主机名称在 claim 成功后才出现；没有新增协议字段。
- **`displayCode` 不能用于 claim**：协议要求 `pairingId` + `secret`，claim body 出现 `code` /
  `displayCode` 是非法请求。手动路径因此要求配对 ID，而不是 8–12 位短码。
- **本轮没有真实跨端 claim/revoke 验收**：客户端合同由 fake HTTP 单测验证；Relay 端 handler 由
  协调者并行实现，真实 Relay 上的 pair/revoke 端到端验收待统一记录，本文不把 fake HTTP 结果
  当作跨端通过。
- 本轮小程序测试使用模拟微信上游与本地 Relay。真机登录、扫码、非管理员拒绝和只读浏览仍是 M4 的验收条件。发布前的弱网回归和隐私检查属于 W8。

W5（M5 会话写入、实时流、停止运行与决策审批）已实现：

- **白名单 typed write seam（`services/writeRpc.ts`）**：`services/rpcClient.ts` 由组合根显式
  配置 `CONVERSATION_WRITE_ALLOWLIST`。它包含 `conversation.create`、`conversation.send`、
  `run.stop`、`permission.respond` 和 `authentication.respond`。每次用户确认动作必须从
  `wx.getRandomValues`（`SecureEntropy`）生成 128-bit base64url 幂等键并附带 `expiresAt`；
  缺少安全随机源、写门控关闭或未选定主机时在构帧前本地拒绝。
- **App 级写入与未知结果恢复（`services/sendFlow.ts`、`services/actionFlow.ts`）**：状态挂在
  App 会话上，切页/卸载不丢在途状态与幂等键；发送或停止/审批期间双击锁定；断线或超时进入
  `unknown` 态并保留原凭据（`retryReceipt`），显式确认遵循「先刷新消息/快照确认主机真值 →
  仅在主机仍未落账时用同一幂等键重放，绝不重造新键」；切换主机或注销立即丢弃全部在途状态。
- **实时运行与流式存储（`stores/runStore.ts`、`stores/remoteStateApplier.ts`、`stores/hostStore.ts`）**：
  消费 `sync.snapshot` 的 `activeRuns`/`pendingDecisions` 与增量事件 `run.started` / `run.stream` /
  `run.finished` / `run.failed` / `run.stopped` / `permission.{requested,resolved}` /
  `authentication.{requested,resolved}` / `task.updated`。流式项按窗口有界保留（每运行 80 项、
  单项 16000 字符），按 `index` 幂等合并文本增量与 `tool-call` 就地更新。
  桌面持续保存回复并推送增量，正文持续增长时最多每秒同步一次已保存的正文，供中途接入的客户端补齐。运行结束后会立即同步最终消息。
- **页面控制（`pages/chat` 与 `pages/home`）**：仅当 `canWrite`（微信管理员已登录、本机 DEV
  直连会话或开启写开关的 `local-send` fixture，且 socket 在线 + 已选主机）为真时展示纯文本
  输入发送区、停止运行/确认结果按钮与权限/认证审批按钮。实时回复把助手正文合并为一条消息气泡，
  用一行显示运行状态。运行结束时自动回读 `message.list`，将实时气泡交接给持久化消息（`services/pageViews.ts`、
  `miniprogram/services/adminState.ts`、`miniprogram/stores/messageStore.ts`）；首页展示运行中
  会话跳转入口与待处理决策卡片。
- **Agent 名称和图标**沿用桌面端配置。历史回复优先使用记录中的作者，旧记录可回退到会话 Agent。常用品牌图标随包提供，LobeHub 自定义图标沿用桌面端的 CDN，加载失败时显示通用图标。[图标来源](https://github.com/lobehub/lobe-icons/tree/master/packages/static-avatar/avatars)
- **测试覆盖**：`tests/w5-run-controls.test.ts`（单测 + 组合层 + Chat/Home 控制器）与
  `tests/m5-three-end.integration.test.ts`（小程序生产会话 ⇄ 真实 Go Relay ⇄ 真实隐藏窗口
  Electron 主机三端 M5 验收，覆盖发消息、ACP 认证/权限审批、隐藏窗口+中途断网完成持久化与
  重连恢复、双击 `run.stop` 单飞及 Relay 零泄露断言）。

**新建会话**在会话列表中选择桌面端项目和已启用的 Agent，会话名称选填。桌面端在选中项目的主目录创建会话，成功后小程序进入聊天页。连接中断或请求超时时，可在同一小程序会话内用原请求确认结果。

**管家工作台**顶部的「管家 Agent」与当前电脑的「官方 Agent」设置同步。请选择电脑上已安装并配置好的 Agent。切换后保留 ButlerBuddy 的身份、记忆和已有对话。离线或只读时无法修改。
发布时先更新 Relay，再更新桌面端和小程序。电脑端通过 `butler.overview.runtime` 提供选项，小程序用 `butler.settings.set.runtimeKey` 保存选择。旧版电脑端未提供选项时，工作台会显示升级提示。

明确未实现（后续单元）：

- 任务/工作流/委托控制页面与写动作（W6）。
- 合法域名、TLS、隐私说明、真机与弱网回归、发布加固（W8）。

## 聊天图片预览

点图片可全屏预览，左右滑动可查看同一条消息内已加载的图片。点全屏底部的「原图」可下载当前图片的原图，下载完成后直接在原位置显示。也可以在聊天列表点图片右下角的「原图」，下载完成后会自动打开。长按图片可选择保存到相册。再次预览时会优先使用本机的原图。手机刚上传的常见图片格式会直接复用本地文件。

长会话会优先加载最近的 120 张预览图，更早的图片可按需点开。切换电脑或退出登录时会清除当前连接的图片缓存引用。

## 这一年，AI 眼里的你

从小程序欢迎页、概览、「我的」或桌面端个人菜单里的小程序码打开年度回顾。页面只有「年度数据长图」和「AI 来信」两项，支持选择本年或上一年。1 月默认回顾上一年。菜单转发使用通用标题和年份，接收者只能查看自己授权的记录。

### 查看上次的回顾

小程序按电脑和年份分别记住上次生成的长图和收到的来信。点「查看上次长图」直接打开原来的统计、题字和短句。点「AI 来信 → 重读上次来信」会从已连接的电脑读取原会话中的同一次回复。回看不会新建会话或发送 AI 请求。要更新内容，点「重新生成，请 AI 题字」或「请 AI 重新写信」。新题字或来信没收到时，仍可回看上次完成的版本。

微信登录后，本机最多保留最近 12 组电脑和年份的记录。记录包含汇总数字、公开的 Agent 和模型统计、原始题字与短句，以及定位来信的会话、任务和 Agent 标识。信件正文、手动摘句、修改过的短句和署名不写入回顾缓存。退出登录会清除全部记录，删除电脑会清除该电脑的记录。开发版局域网直连只在本次直连期间记住结果。旧版本未记录的来信仍可在原 AI 会话里查看。

### 开发版真机局域网联调

1. 手机和电脑连接同一个可信 Wi-Fi。在仓库根目录运行 `npm run dev -- --lan`，保持终端和桌面端开启。终端二维码含临时令牌，请勿转发。
2. 在 `apps/wechat-miniprogram` 运行 `npm run prepare:devtools` 和 `npm run devtools`。用微信开发者工具的「预览」在手机打开开发版，点右上角「… → 打开调试」并重启小程序。
3. 在连接页展开「开发者调试连接 → 扫码直连本机（--lan）」，扫描终端二维码。进入「概览」或「我的 → 这一年，AI 眼里的你」，确认顶部显示「局域网直连」。
4. 选择你在桌面开发版未归档会话中发过消息的年份，点「生成长图，请 AI 题字」，或进入「AI 来信」点「请 AI 写信」。两种 AI 请求均会新建并保留会话，需要配置可用的管家 Agent。本机 Relay 没有微信应用凭据，海报用微信搜索提示代替正式小程序码。

只有开发版通过此入口连接私有局域网地址时，才能用临时令牌生成年度回顾。回环直连、普通 DEV 令牌和演示模式不开放该权限。体验版和正式版仍需微信登录。

### 年度数据长图

用户点「生成长图，请 AI 题字」后，电脑通过只读接口 `conversation.yearSummary` 直接汇总当前可访问的所有未归档会话。以手机时区和消息发送时间为准，从所选年份 1 月 1 日统计至当年结束或点击生成的时刻，不受会话列表和消息分页限制。手机接收汇总数字、公开 Agent 类型和识别出的常用模型名。电脑端和中继服务都需要支持该接口，旧版本无法完成统计时提示重试，不用最近记录替代。共用电脑可能包含其他人的输入。没有当年的用户消息时，不会请求 AI。

生成时会显示「统计数据」「绘制长图」「AI 题字」三项进度。统计完成后，绘图和题字同时进行，页面显示等待题字的秒数。两项都完成后自动展示带题字和短句的长图。如果长图先画好，可以点「先看数据长图」提前预览或保存。留在预览页，收到题字后会自动更新长图。

至少有 1 条用户消息即可预览长图。手机把统计数字发给新的 AI 会话，请 AI 像写年度来信一样，只读回顾用户已授权的历史会话和记忆，对比所选年份不同月份的经历，选一个汉字并写一句呼应它的短句。缺少可用记忆时，请 AI 依据统计数字描述协作节奏。手机发出的请求不附带会话原文、项目名或自填署名。请求和回复会留在 AI 会话里。

题字和短句须来自本次会话的同一个任务。短句含标点最多 18 字，印在年份下方，保存前可修改或清空。需要授权时，打开 AI 会话处理，回来点「继续收取题字」。等待约 2 分钟仍未收到回复时，也可以继续收取原请求。题字未到、回复不符合要求或电脑只读时，仍可保存无题字的长图。

长图可选填署名，保存为 1080 × 2100 的 PNG。活跃日期按本地日历去重，月度柱状图按 31 天满格，金色标出活跃天数最多的月份。柱上头像标记当月完成轮次最多的 Agent。两位并列时显示两个头像，三位及以上显示并列人数。预览中展开阵容可看完整名单、轮次、主力月份和最常用的 Agent 与模型搭配。称号只在预览页展示。

- 统计当年有用户消息的未归档会话。按已完成回复的任务 ID 去重，使用该轮记录的外部 Agent，同一品牌的不同配置合并。两个及以上外部 Agent 完成过任务的会话计入「多 AI 协作」，每个会话只算一次。没有多 Agent 协作记录时，改为显示完成轮次或活跃月份。
- 模型和搭配仅按当轮记录中可识别的模型配置排名，跳过自动选择、缺失和未知值。长图标明可识别轮次，不回填会话当前配置。没有可识别模型时展示完成轮次，搭配并列时不指定唯一组合。
- 旧版电脑已支持全年统计但未返回阵容，或所选年份没有可归属任务时，长图仍使用原有活跃数据。Agent、模型和头像不加入题字请求。

### AI 来信

点「请 AI 写信」后新建会话，请 AI 回顾已授权的会话和记忆，并在正文里标出两三句原话。

写信时可以边写边读，点「暂停跟随」可停在当前阅读位置。页面仅展示本次会话、本次写信任务的 AI 回复。若需要授权，可打开写信会话处理，返回后点「继续收信」，不会重复发送。信写完后，点选「信中金句」或全文里的句子，按原文顺序生成最多 500 字的信笺海报，长文会自动加高。默认不选中任何句子。手动摘句可用于以前的信件。

信件开头和结尾由 AI 自由发挥，可以不落款。自动收取的信件会从 AI 设置和本次会话读取执笔 Agent 与当前模型的显示名称。信笺底部将头像、Agent 名和模型名与 FreeBuddy 排在同一行。头像来自小程序内置图标，缺少关联信息时使用 AI 资料，未返回的模型名留空。海报预览中可修改或清空署名，修改 Agent 名会隐藏原头像。

页面隐藏时清空本页展示的内容和海报草稿。还在等待回复时，可返回原页面继续收取题字或来信。退出页面、切换电脑或登出后，未完成的请求仍可到原 AI 会话中查看。保存到相册的海报会保留。

发布时同步更新桌面端的会话分页和 Relay 的公开接口 `GET /v1/wechat/year-review-code`，并在微信公众平台配置 `https://fb.okrd.cn` 为 `downloadFile` 合法域名。Relay 使用现有微信应用配置，只生成指向正式版 `pages/year-review/year-review` 的固定小程序码。页面尚未发布或无法取得图片时，桌面端和海报提供微信搜索提示。发布后用未登录的微信扫码验证年度回顾入口，再用绑定电脑的账号验证长图题字和 AI 来信。

## 目录结构

```text
apps/wechat-miniprogram/
├── miniprogram/                 # miniprogramRoot，开发者工具只识别这里
│   ├── app.ts / app.json / app.wxss
│   ├── config/                  # 环境表与环境解析
│   ├── platform/                # wx adapter / 页面导航 seam 与注入点
│   ├── protocol/                # 协议消费入口（生成文件在此目录）
│   ├── services/                # transport / RPC / 写流(writeRpc/sendFlow/actionFlow) / 视图 / 配对
│   ├── stores/                  # 可重建缓存（connection / host / conversation / message / runStore）
│   ├── utils/                   # 错误边界、脱敏、定时器 seam、展示 helper
│   └── pages/                   # index（连接页）/ pairing（W4）/ home / conversations / chat / settings / computers
│       └── <page>/              # <page>.ts 只是适配层，逻辑在同目录 controller.ts
├── tests/                       # Node 单测与跨端集成测试（永不进入小程序包）
│   └── helpers/                 # fake wx api / fake wx host / fake page runtime / 假 socket
├── scripts/                     # 协议同步、测试运行、emit 校验与开发者工具入口
├── project.config.json
├── tsconfig.json / tsconfig.test.json / tsconfig.emit.json
└── README.md
```

## 脚本与「构建」的确切含义

```bash
cd apps/wechat-miniprogram
npm install               # typescript / miniprogram-api-typings / @types/node；自动执行 prepare
npm run sync:protocol     # 由 packages/protocol/src/remote.ts 生成协议绑定
npm run typecheck         # tsc -p tsconfig.json --noEmit
npm test                  # 编译到 .tmp-test/ 后 node --test
npm run emit:check        # 真正把 miniprogram/** 输出成 JS 到 .tmp-js/，校验后删除
npm run prepare:devtools  # sync:protocol + 校验 app.json 声明的页面文件齐全 + typecheck
npm run devtools          # 用微信开发者工具 CLI 打开本目录
npm run build             # sync:protocol + typecheck + emit:check + test
```

**`npm run build` 不是小程序产物。** 它保证协议一致性、类型、JS 可输出性与单测；
真正被打包/预览/上传的 JS 由微信开发者工具的 `typescript` 编译插件生成。
`emit:check` 是两者之间的桥：它把同一批 `miniprogram/**` 源码 emit 到 `.tmp-js/`，
断言 `app.js` 注册了 `App(`、七个页面各自注册了 `Page(`，并断言 emit 出的每个相对 `require` 都指向
**显式文件**（按微信加载器只追加 `.js`、不做目录 `index` 回退的规则严格解析，因此
`import ... from "./protocol"` 这类目录导入会在这里失败），然后**删除**输出。
因此 `miniprogramRoot` 内永远不会出现手工构建的陈旧 JS。

首次克隆必须先 `npm run prepare:devtools`（或 `npm install`）：协议绑定
`miniprogram/protocol/remote.generated.ts` 是 git-ignored 的生成文件，缺失时开发者工具无法编译。

### 在微信开发者工具中打开

```bash
npm run prepare:devtools
npm run devtools          # 等价于 cli open --project <本目录>
```

`scripts/open-devtools.mjs` 依次寻找 `WECHAT_DEVTOOLS_CLI` 环境变量、macOS 的
`/Applications/wechatwebdevtools.app/Contents/MacOS/cli`、以及 Windows 的两个常见路径；
找不到时**不会**伪造成功，而是打印手动导入路径后以非 0 退出。

已知前置条件（未满足时命令行不会成功）：

1. 开发者工具需开启「设置 → 安全设置 → 服务端口」。CLI 会提示 `Enable IDE Service (y/N)`，
   是否开启由操作者决定，本仓库不会代为修改该安全设置。
2. `project.config.json` 的 `appid` 已由协调者填入用户授权的真实小程序 AppID
   `wx8bef453ebd05bdd5`（AppSecret 只在 Relay，永远不进小程序），因此工程可导入、可编译。
   `preview` / `upload` 属于 W8 的范围（合法域名、登录、发布加固），本轮不做。


## 协议消费方式

`protocol/remote/v1` 是唯一的跨端 wire 权威，`packages/protocol/src/remote.ts` 是它的 TS 绑定。
小程序**不复制、不发明任何 wire 字段**，也不自建第二套 schema。

1. `scripts/sync-protocol.mjs` 把 `packages/protocol/src/remote.ts` 复制为
   `miniprogram/protocol/remote.generated.ts`。微信开发者工具解析不了 `miniprogramRoot` 之外的
   包，因此「生成副本」就是协议负责人确认的官方消费方式，不会再有小程序专用入口。
2. 生成文件头部是**冻结的四行模板**（authority 与 regenerate 必须分行），sha256 始终针对
   `packages/protocol/src/remote.ts` 的 UTF-8 字节，而不是生成文件本身：

   ```text
   // GENERATED FILE - DO NOT EDIT.
   // Source: packages/protocol/src/remote.ts (sha256 <hex>)
   // Wire authority: protocol/remote/v1
   // Regenerate with: npm run sync:protocol
   ```

3. 生成文件被 `.gitignore` 忽略，只能通过脚本重新生成；脚本会拒绝带 import / require 的源文件，
   保证副本自包含，并断言头部恰为四行。
4. 业务代码只从 `miniprogram/protocol/index.ts` 导入，且**必须写成 `./protocol/index`，不能写成
   `./protocol`**：微信加载器只给相对路径追加 `.js`，不会像 Node 那样把目录回退到 `index.js`；
   写成 `./protocol` 会 emit 出 `require("./protocol")`，启动即报
   `module 'protocol.js' is not defined`。`npm run emit:check` 会拦住这类目录导入。
   该模块只做两件事：`export *` 转发绑定，
   以及 `assertProtocolBinding()`（版本 + 禁用方法校验，App 启动时调用）。
5. 升级协议时：协议负责人改 `protocol/remote/v1` 与 `packages/protocol`，小程序只重跑
   `npm run sync:protocol` 并修类型错误，不手工改生成文件。

**字节上限由传输层负责**（`parseRemoteFrame` 接收的是已解析对象，不检查大小）。绑定已导出官方助手，
直接消费，不要自己实现：

- `exceedsFrameLimit(rawFrame)`：W2 在 `JSON.parse` 之前校验原始 WebSocket 文本帧
  （`MAX_FRAME_BYTES` = 256 KiB）。
- `exceedsChunkLimit(text)` / `utf8ByteLength(text)`：约束 `ChunkText` 的 UTF-8 字节
  （`MAX_CHUNK_BYTES` = 32 KiB），适用于 `run.stream` 的 text / thinking / tool-result /
  command-output 的 `content`、`file-edit.patch`、`terminal.{output,input,snapshot}` 的
  data / output，以及 `MessageSummary.content`、`TaskLogItem.text`。
- 更短上限：`inputPreview` 4096、`command` 4096、`path` 1024、`error.message` 512。
- `conversation.send.content`、`delegation.start.prompt` 同为 32768，但属于一次性 RPC：超限应返回
  `invalid_request`，**不要**当流分片处理。

**W2 typed RPC 约定**（协议负责人确认）：

- 白名单与方法元数据：`REMOTE_METHODS`、`isRemoteMethod`、`isForbiddenMethod`、`getMethodSpec`、
  `REMOTE_METHOD_SPECS`（含读写 / 超时 / 幂等要求）。
- 类型：`RemoteMethodParamsMap`、`RemoteMethodResultMap`。
- 页面不得暴露 `call(method, any)`；主机执行前按 `protocol/remote/v1` 的 JSON Schema 校验 params。
- v1 不会导出 `parseRemoteMethodParams` / `parseRemoteMethodResult`（Ajv 不能进无 import 的绑定），
  因此小程序不自造运行时 params 校验。

**一次性配对 HTTP 约定**（协议负责人新增，W4 实现时消费）：

- 绑定已导出 `HTTP_BODY_KINDS`、`HttpBodyMap`、`parseHttpBody(kind, body)`、
  `PairingStartRequest/Response`、`PairingClaimRequest/Response` 类型和四个 `parsePairing*`
  快捷函数；小程序不自建 HTTP 请求/响应类型，也不自选正则校验 secret。
- 高熵 secret 规则由绑定决定：`PAIRING_SECRET_MIN_BYTES` = 32（base64url 至少 43 字符），
  展示用的 `displayCode` 永远不能当凭证提交（fixture `pairing-claim-code-only.json` 已冻结）。
- 二维码只承载 `freebuddy-remote://pair/v1?pairingId=…&secret=…`：`buildPairingQrPayload` /
  `parsePairingQrPayload` 是唯一入口，正则锚定，附加 `relay=` 或换成 http(s) scheme 一律解析
  失败，因此二维码无法覆盖生产 Relay 地址（与下面的环境覆盖白名单互为双保险）。
- `PairingStartRequest` 属于桌面端→Relay 的主机侧请求；小程序只消费 `PairingClaim*` 与
  `PairingStartResponse`（确认页展示主机与到期时间）。
- `buildPairingStartCanonicalPayload` 与签名 canonical 属于桌面端和 Relay，小程序不调用。
- 管理员紧急撤销消费冻结的 `HostRevokeRequest` / `HostRevokeResponse` 与
  `parseHostRevokeRequest` / `parseHostRevokeResponse`；`/v1/hosts/revoke` 只接受
  `adminBearer`，body 只能是 `hostId`，不存在路径/查询参数替代形式。

`tests/protocol-fixtures.test.ts` 直接用 `protocol/remote/v1/fixtures` 验证绑定与冻结 fixture
一致；`oversized-chunk.json` 这类字节上限 fixture 由传输层（W2）用
`MAX_FRAME_BYTES` / `MAX_CHUNK_BYTES` 在解析前拦截。

## 环境与安全约束

| 环境 | 选择方式 | HTTP | WS | 调试日志 |
| --- | --- | --- | --- | --- |
| `prod` | `release` 版本固定 | `https` | `wss` | 关闭 |
| `dev` | `develop` / `trial` 默认 | `https` | `wss` | 开启 |
| `local` | 仅 `develop` / `trial` 下显式覆盖 | `http` | `ws` | 开启 |

强制约束（由 `config/runtimeConfig.ts` 在启动时断言，并有单测覆盖）：

- 发布版本永远解析为 `prod`，且**忽略一切覆盖**；覆盖只能在 `develop` / `trial` 下生效。
- 覆盖只能在三套命名环境间切换，不接受任意 URL，因此二维码、深链、存储值都无法把发布包
  指向别的主机。
- `prod` 必须为 `https` / `wss`、禁止 `allowInsecureTransport`、禁止调试日志。
- 端点必须是 `<scheme>://<host>`，禁止用户信息、路径、查询串和 fragment。
- 环境表禁止出现 secret / token / password / session_key 一类字段；AppSecret 只在 Relay。
- `local` 的明文传输只在 `develop` / `trial` 可达。

存储覆盖键：`freebuddy.environment.override`（仅用于本地与 dev 调试）。

## 微信管理员登录（客户端已实现，本机正式认证跨端联调已通过）

按 `protocol/remote/v1/http.schema.json` 的伴随 HTTP 契约实现（路径与请求体都不在本仓库内另行发明）：

- `services/authClient.ts`：`POST /v1/auth/wechat`（`code` + `clientVersion` [+ 可选非敏感
  `deviceLabel`]）、`POST /v1/auth/refresh`、`POST /v1/sessions/logout`。基地址**只能**来自环境表
  （无 setter，`<scheme>://<host>` 无路径/查询/用户信息），`prod` 拒绝明文 http；响应用生成绑定
  的 `parseHttpBody` 校验，未知字段/越界 TTL/非法令牌一律拒绝，失败按
  `non_admin / unauthorized / network / invalid_response / server_error` 分类，错误文案全部脱敏。
- `services/authSession.ts`：唯一凭证权威。`wx.login` → 交换 → 持久化 → 轮换 → 撤销；
  刷新**单飞**（一次性刷新令牌不会被并发花两次）、到期前 `60s` 提前轮换、前台回来自动先轮换再重连；
  `forbidden` 终止并清理、`unauthorized` 尝试轮换、**网络失败保留会话**；`logout` 先尽力撤销服务端，
  再**无条件**清理本地。
- `services/tokenStore.ts`：`freebuddy.remote.authSession.v1` 下只存 access/refresh 与绝对过期时间（原子写入，
  写失败即视为无会话），不存 `session_key`/OpenID/code；令牌语法直接复用协议绑定的 `OpaqueToken` 规则。
- AppSecret 只存在 Relay；客户端从不上报 OpenID，也无法自证管理员身份。
- 传输层通过 `AdminCredential` seam 取凭证（`services/adminConnection.ts`），页面不接触任何令牌。

**本机正式认证跨端联调已通过**（`tests/auth-e2e.integration.test.ts`，见文末「真实 Go Relay 联调」）：
真实 Relay 的正式 `/v1/auth/wechat`、`/v1/auth/refresh`、`/v1/sessions/logout` handler 与
`/v1/ws/admin` 正式 token 路径、真实 SQLite 会话存储，客户端是生产 `createAuthSession` /
`createAuthClient` / `tokenStore` 与生产 transport。**仍未验证（不计入通过）**：部署到 CVM 后的
Relay、微信公众平台 request/socket 合法域名、真实 TLS 证书链、真机登录与非管理员拒绝、
前后台/弱网真机回归。本次验证范围不含这些外部环境项。

## 用现有桌面会话测试发消息

1. 退出当前的 `npm run dev`，在仓库根目录运行 `npm run dev -- --mini-program`。这会启动普通开发版及随它退出的本机 Relay，需要本机安装 Go。
2. 在微信开发者工具打开小程序，点首页的「连接本机开发版」，粘贴桌面启动时生成的临时令牌并连接。macOS 会自动把令牌复制到剪贴板，其他环境可从终端提示的私有文件复制。
3. 打开已有会话，发一条消息并查看回复。消息会写入开发版现有会话，使用该会话已配置的 Agent 和工作区。

本测试只供同一台机器上的开发者工具使用，Relay 监听 `127.0.0.1:29082`。

## 本地 DEV 直连入口（本地联调用凭证）

微信管理员登录需要部署后的 Relay 与合法域名；在本机只读联调时，实际可用的是 Relay 自己的 DEV
操作令牌。为了不让它被误当成登录，入口被限制得很窄（`config/devAccess.ts` +
`services/devConnect.ts`，两层都断言，逐条有单测）：

- 只在 `local` 命名环境 + `develop` / `trial` 构建出现；`release` 构建既不渲染入口，也不接受令牌，
  更不会建连。
- 端点不是输入项：取自环境表（`local` = `ws://127.0.0.1:8080`），并再次断言是**字面回路地址**
  （`127.0.0.1` / `[::1]`）。接口里没有 `setEndpoint`，页面也无法把连接指向别处。
- DEV 令牌只进内存（`services/adminSession.ts`），不写 `wx.setStorageSync`、不进日志、不进页面数据；
  页面只渲染固定掩码 `••••••••`。输入框是 `password`，提交后立即清空。
  （微信会话是另一条路径：它是服务端签发的，持久化在 `services/tokenStore.ts`，两者互斥。）
- `hostId` 由操作员显式填写，因为 Relay 没有主机发现接口；`config/hostTarget.ts` 明确列出缺口，
  不臆造 `/v1/hosts`，也不发任何 HTTP 发现请求（有单测断言 fake `wx` 的 `request` 零调用）。
- 断开/退出会清空令牌、主机标识、实体缓存与持久化游标，并回到需要重新 `arm` 的状态。

生产构建排除 DEV 入口这一点是**构建期**属性：`devConnect` 的 `available` 对 `release` 恒为
`false`，`setToken` 直接拒绝，`connect()` 不触碰 transport。

## 微信开发者工具

1. 推荐用 CLI 打开（可复现）：`npm run prepare:devtools && npm run devtools`；
   也可手动「导入项目」打开 `apps/wechat-miniprogram`（即 `project.config.json` 所在目录）。
2. CLI 需要开发者工具开启「设置 → 安全设置 → 服务端口」；未开启时 CLI 会交互式询问是否开启，
   本仓库不代为修改该设置，会在 README/交付说明中如实记录。
3. `appid` 已是用户授权的真实小程序 AppID `wx8bef453ebd05bdd5`（由协调者写入 `project.config.json`）；
   AppSecret 只在 Relay 环境变量中，永不进小程序包。
4. `setting.urlCheck` 保持 `true`，不要依赖「不校验合法域名」。
5. `project.private.config.json` 属于个人配置，已在 `.gitignore` 中忽略。
6. 发布前在微信公众平台确认 `request` 合法域名为 `https://fb.okrd.cn`，`socket` 合法域名为 `wss://fb.okrd.cn`。


## 本机运行与联调现状（2026-09-16 实测）

本节只记录**当场跑过**的事实与仍然阻塞的项；没有跑过的不会写成功。

**Relay（本机可用，已启动）**

```bash
sh services/remote-relay/scripts/local-dev.sh start    # 后台启动，绑定 127.0.0.1:8080
sh services/remote-relay/scripts/local-dev.sh status   # PID + /readyz 探针
sh services/remote-relay/scripts/local-dev.sh smoke    # 真实 WSS/RPC/1000 事件自检
sh services/remote-relay/scripts/local-dev.sh stop     # SIGTERM 优雅停止（校验 PID 身份后才发信号）
```

- 进程/文件归属：二进制 `services/remote-relay/.local/relay`，PID 文件 `.local/relay.pid`，
  日志 `.local/relay.log`，SQLite `.local/relay.db`（均在 git-ignored 的 `.local/`，权限 600/700）。
- 实测结果：`/healthz` 与 `/readyz` 返回 Relay 自身 JSON（`database: ok`），
  `smoke` 输出 `relay smoke passed: health=ok ready=ready rpc=1 events=1000`。
- **8080 端口共存**：本机另一个 nginx 以 `*:8080` 监听，但 Relay 绑定的是更具体的
  `127.0.0.1:8080`，loobpack 流量由 Relay 接管（实测 `/readyz` 返回 Relay JSON 而不是 nginx 404），
  因此**不需要**停掉 nginx，也不需要改 `config/environments.ts` 里的 local 端口。
- `stop` 只按 PID 文件里的 (PID, LSTART, BIN) 身份校验后发 SIGTERM，不会误杀 nginx 等无关进程。

**Desktop（隔离入口已由 Host 补齐；读数据仍被 Desktop 侧缺口挡住）**

Host 已新增 `npm run dev:readonly-remote`（`scripts/dev-readonly-remote-electron.mjs`）作为**产品形态**的
只读远程主机入口，不再需要手工拼环境变量。它从 `services/remote-relay/.local/dev.env` 读取
`DEV_AUTH_HOST_ID` / `DEV_AUTH_HOST_TOKEN` 与 `LISTEN_ADDR`（令牌只进子进程 env，不打印），
校验 Relay PID 身份后启动 Electron，并把 `userData` 隔离到
`.local/readonly-remote-desktop-user-data`（`electron/main.ts` 只在 `FB_REMOTE_READONLY_DEV=1` 且非打包时启用），
因此不会与另一工作副本（`/Users/hongbin9/www/freebuddy-main`）共用户数据或单实例锁，也不需要占用 5173。

2026-09-16 21:00–21:12 实测（本机）：

- 该入口启动成功（Electron PID 1647，`build/electron-dev/FreeBuddy.app` + `dist-electron/main.js`），
  Relay 审计日志出现 `host_connect` / `auth_success`（`host_dev`）。
- **Relay 的 ping-误判-spoofing 修复在真实进程上得到验证**：Relay 重启（PID 93608，20:55:27）之后
  `host attempted to send frame with spoofed hostId` 计数为 **0**，主机连续在线 11 分钟以上无重连。
  修复前同一主机每 **30.0 秒**被判 spoofing 断连一次（`duration≈30007xxxxx ns`），这正是心跳周期。
- 隔离 DB（`.local/readonly-remote-desktop-user-data/freebuddy/freebuddy.db`）确为空工作区：
  `conversations`/`conversation_messages`/`projects`/`cli_tasks`/`workflow_runs`/`delegation_events` 均为 0 行
  （只有内置 `skills` 6 行），符合「不含用户另一副本会话」。

**仍然阻塞（Desktop 侧，已回报 Host，小程序不越权修改）**

小程序用生产 `createAppSession` 连上后，所有读 RPC 都被 Desktop 拒绝：

```text
host.status → internal_error: "Local owner administrator is unavailable"
conversation.list → rpc_error（页面显示「主机内部错误」）
resume 基线 sync.snapshot 未 materialize
```

根因：`electron/remote/adminDispatcher.ts:22` 在每次请求前调用 `getOwnerUser()`
（`electron/cli/users.ts:85`，`SELECT ... FROM remote_users WHERE is_owner = 1`），
而隔离 DB 的 `remote_users` 为 0 行且 `app_settings['remote.password']` 不存在，
因此 `bootstrapOwnerFromLegacyPassword()` 也不会创建 owner → 请求在到达 `SnapshotService` 之前就被拒。
即：**传输层通了，数据层因为「本地 owner 管理员不存在」整体不可用**。
需要 Desktop 负责人在隔离只读实例下提供/引导 owner（或让 dispatcher 对空 DB 有明确降级），
这属于 `electron/remote/` 范围。

**小程序**

- `npm run prepare:devtools`：实测通过（协议绑定生成 + 页面文件齐全 + typecheck，
  4 个页面 `pages/index|home|conversations|chat`，当时 W4 尚未实现）。
- 生产 `createAppSession` 对真实 Relay 实测（2026-09-16 21:09–21:11，探针在 `/tmp`，不落仓库）：
  `setHostId`/`setToken`/`connect` 均受理，状态 `online`、`violations=0`、
  limits `maxFrameBytes=262144`；**持续 75 030 ms（≥2 个 30 s 心跳周期，15 次采样）状态恒为 `online`**，
  `heartbeatMissed` 最大 0，无重连；报告序列化后不含令牌原文（`containedToken=false`）。
  也就是说 transport / 心跳 / 关联 / 准入在这条链路上是好的，**失败点不在小程序**。
- 由于上面的 Desktop owner 缺口，本次 snapshot 未 materialize，因此页面呈现的是
  「连接在线 + 无主机卡 / 无会话」，属于**诚实的空/错误态**，没有伪造任何历史数据。
- （2026-09-16 当天）开发者工具 GUI 未能完成导入：当时开发者工具数据目录内检索不到
  `freebuddy` 或本工程路径。两条独立阻塞（均为操作者环境，本仓库不代为更改）：
  1. **屏幕处于锁定状态**（`ioreg` 实测 `CGSSessionScreenIsLocked=True`、`IOConsoleLocked=True`，
     锁定于 20:51:42），`screencapture` 只能得到全黑图，因此无法进行任何 GUI 点击；
  2. **工具「服务端口」处于关闭**：`cli open --project` 输出
     `IDE service port disabled ... ? Enable IDE Service (y/N)` 并等待输入。
     该开关属工具安全设置，本仓库不代为开启（`npm run devtools` 仍会如实失败）。
- （2026-09-16 当天）未跑：开发者工具内的导入/编译/页面操作。另注：本机 `osascript` 的
  `UI elements enabled = false`（无辅助功能授权），但 `screencapture` 本身可用——**当时 GUI 受阻的
  直接原因是屏幕锁定与服务端口关闭，不是「所有 UI 工具都不可用」**。

### 2026-09-23：真实开发者工具已导入，暴露并修复一个模块解析缺陷

两条 09-16 阻塞均已解除：服务端口已开启，`project.config.json` 的 `appid` 已由协调者填入用户授权的
真实 AppID `wx8bef453ebd05bdd5`。`npm run prepare:devtools` 实测通过（协议绑定生成 + 4 个页面文件齐全 +
typecheck），`npm run devtools`（`cli open --project`）返回成功，开发者工具里出现真实工程窗口
`freebuddy-remote-admin`。

该窗口的控制台报出**真实运行期失败**——这正是 Node 端 `npm test` / `emit:check` 过去没能发现的部分：

```text
module 'protocol.js' is not defined, require args is './protocol'
app.js 加载失败
Page pages/index/index has not been registered yet
```

**根因：** `miniprogram/app.ts` 原本写 `import ... from "./protocol"`（`protocol` 是含 `index.ts` 的
目录）。tsc 按 `moduleResolution: node` 把它 emit 成 `require("./protocol")`；Node 会把该目录解析到
`protocol/index.js`，**但微信加载器只追加 `.js`、不做目录→`index.js` 回退**，于是只找 `protocol.js`
并失败，`app.js` 停止执行、所有页面都未注册。这是小程序自身的缺陷：README 之前把「Node 侧测试通过」
当成了「开发者工具可编译」，属于过度断言。

**修复（只改 `apps/wechat-miniprogram/`，协议 binding 未动）：**

1. `miniprogram/app.ts`：`"./protocol"` → `"./protocol/index"`。这是生产目录导入的最小修根因；
   全量扫描确认这是生产代码里**唯一**一处目录导入，其余相对 require 都指向显式文件。
2. `scripts/check-ts-emit.mjs`：新增构建回归——用 TypeScript parser 读取 emit 出的每个 `.js`，
   对所有相对 `require` / import specifier 按「`<dir>/<spec>.js` 必须存在」**严格解析（不使用 Node
   的隐式 index 解析）**，出现目录导入即失败并给出 `./protocol/index` 式提示。
   回归验证：把 `app.ts` 改回 `./protocol` 时 `emit:check` 退出码 1 并精确指向
   `app.js requires "./protocol" but protocol.js does not exist`；改回 `./protocol/index` 后通过
   （回归经 AST 分析，不受注释/字符串里出现的 `require(...)` 文本干扰）。

**仍未做的诚实边界：** 本轮没有点过开发者工具 GUI、没有 preview/upload、没有真机验证，也未改真实
认证 / TLS / 合法域名设置。上面的证据仅是 Node/脚本侧的 typecheck / emit / 单测结论；
**真实 GUI 复验由协调者随后进行——不能把 Node 通过当成 GUI 通过**。

## 测试

`npm test` 覆盖所有纯 TS 单元、页面控制器、静态安全扫描与本机跨端集成测试（具体总数以每次实跑
输出为准）。主要覆盖内容：

- 协议帧：21 个 valid fixture 全部解析通过；12 个 invalid fixture 按 `schema` / `parse` /
  `runtime` 分类断言（10 个被 `parseRemoteFrame` 拒绝、1 个由主机在运行时拒绝、
  1 个字节上限由 `exceedsChunkLimit` / `exceedsFrameLimit` 覆盖）；禁用方法不可路由。
- 一次性配对 HTTP：4 个 valid / 8 个 invalid fixture 由 `parseHttpBody` 按 `def` 驱动校验，
  另外覆盖 PairingStart/Claim 类型与运行时解析一致、32 字节高熵 secret 下限、
  二维码往返与「二维码不能夹带 Relay 端点」。
- W4 配对（`tests/pairing-client.test.ts`、`tests/pairing.test.ts`）：请求只到环境表 Relay 的
  `/v1/pairings/claim`、body 恰为 `pairingId + secret`、display code 与短 secret 在本地被拒；
  401/403/404/408/409/426/429/500 与网络失败各自映射；QR 错误 scheme/version/长度/`relay=`
  全部拒绝；claim 单飞；secret 永远不出现在页面数据；网络失败可重试且不泄漏、终态清理；
  成功 claim 后只选返回的 host，并由真实 `AdminConnection` 走 `auth.ok` → `sync.snapshot`。
- W4 紧急撤销（`tests/host-revoke-client.test.ts`、`tests/home-revoke.test.ts`）：固定端点
  `/v1/hosts/revoke`、body 恰为 `{hostId}`、token 只在 Authorization 头；401/404/网络/403/429/500
  分类与明确文案；响应回显另一个 host 被拒；确认取消不发请求；成功后清空选择、断开 socket、
  不再 online；失败保留绑定；双击只发一次；token 不出现在页面数据或确认文本。
- 生成绑定：头部四行模板与源文件 sha256 契约、生成文件等于「头部 + 未改动源文件」
  （篡改生成文件会直接失败）、绑定版本与冻结 README 一致。
- 环境：发布包固定 prod 且忽略覆盖、覆盖白名单、prod 传输与调试约束、端点注入防护、
  环境表无 secret 字段、`getActiveEnvironment` 记忆化与覆盖读取范围。
- transport（`tests/relay-socket.test.ts`、`tests/rpc-client.test.ts`、`tests/frame-rules.test.ts`、
  `tests/admin-connection.test.ts`）： DEV 握手与 `admin.auth` 字段、role=admin 校验、
  认证失败/版本不兼容停止重试、单例 socket、一次性 nonce 心跳与心跳超时、前后台切换不叠加定时器、
  单重连定时器与退避上限、`server.draining`、非法入站与错 host 丢弃、pending 关联/超时/晚到响应、
  有界 pending、掉线后 `unknownOutcome` 清理、Relay `error` 帧按 `requestId` 结算（`host_offline`
  立即返回，而不是等到本地 15s 超时；Relay 的 `rpc_timeout` 才算 unknown）。
- DEV 闸门与令牌（`tests/dev-access.test.ts`）：release / 非 local / 非字面 loopback / 未开启
  全部拒绝；令牌只进内存（exploding fake wx api 零调用）、setToken 结果不含原值、注销后不可复用。
- adapter：login / scanCode（仅 qrCode、失败脱敏）/ 存储 / request / connectSocket / 网络监听的成败路径、脱敏错误、
  注入与重置、无 `wx` 时显式报错。
- 错误边界：绝不二次抛出、脱敏、截断、丢弃堆栈、sink 异常不影响调用方。
- 登录占位：按钮禁用、视图无凭据、构造过程完全不触碰微信 API（注入即抛的 fake）。
- resume 序列闸门（`tests/resume-manager.test.ts`）：连续应用、重复幂等且不移动游标、
  缺口后停流直到快照、基线之前的 stale、无基线 unprimed、非法 seq、dematerialize 后不得 resume、
  持久化与清洗、按 host 隔离、reset 与注销清理。
- resume/stores 接线（`tests/admin-state.test.ts`，fake transport + 真实帧/准入/关联）：
  冷启动取快照且不发 resume、快照原子替换并点亮游标、缺口→`sync.snapshot`、
  序号回退与「未来游标」以主机快照为准、快照清理已删除会话的消息线程、重连发 `resume`
  （携带 `lastSeq`）、前后台 flush、注销清空、分页合并与游标、
  晚分页不覆盖 live 事件（会话按 `updatedAt`、消息按 `createdAt`）、过期分页与换主机后分页丢弃、
  白名单不缓存 token 形字段。
  竞态回归：快照帧取代在途 `sync.snapshot`（游标不回退）、快照取代在途分页（结果丢弃）、
  注销后到达的快照不得重建缓存与游标。
- W5 运行控制与流式交互（`tests/w5-run-controls.test.ts`）：`writeRpc` 门控/熵校验/ACK 校验/同键
  `retryReceipt` 恢复、`runStore` 合并与去重窗口、`actionFlow` 单飞/未知态锁定/先快照再重放、
  生产 `AdminConnection` 上的 `run.stop`/`permission.respond` 组合流程，以及 Chat/Home 控制器
  的按钮锁定、伪造 `kind`/ID 拒绝与运行结束回读交接。
- 只读页面视图模型（`tests/page-views.test.ts`）：连接横幅八种状态各自的 tone/是否可重连/
  是否需要凭证/是否终态；home 的主机卡与计数、无快照时不臆造主机、DEV 会话必须标注为非微信登录；
  会话列表的 loading/empty/offline/truncated/error 与 `loadMoreEnabled` 门控（离线、在途、
  无游标三种拒绝）；chat 的角色标签、空态文案随连接变化、
  `renderMessageText` 去控制字符/保留换行/限长 4000/HTML 与 scheme 保持惰性纯文本；
  路由常量与 `chatRoute`/`readConversationId` 的编码与越界拒绝。
- 页面控制器（`tests/page-controllers.test.ts`，production connection + fake page runtime）：
  连接页微信按钮永久禁用且无副作用、release 构建隐藏 DEV 入口并拒绝令牌、arm→hostId→token
  后才可连接且页面数据与 toast 都不含令牌原文、`openHome`/`openConversations`/`openConversation`
  导航到固定路由（会话语义用编码 id）、`signOut` 先确认再清凭证（取消确认不清）；
  home 在线后刷新 `host.status`、`reconnect` 发起新连接、`logout` 清凭证并 `reLaunch` 回连接页；
  会话页首屏 50/页并保留游标、`loadMore` 按游标取第二页并合并、离线时拒绝分页、
  `refresh` 收下拉动画、断线重连后重新读取；chat 首屏纯文本渲染、`loadOlder` 按游标追加；
  **卸载后晚到响应不写页面但 App 缓存仍更新**、**换主机后旧主机分页被丢弃**、
  **实时事件只驱动挂载中的页面**、只读控制器不提供任何写方法。
- App 单例与生命周期（`tests/app-session.test.ts`，production adapter + 记录型 fake `wx`）：
  admin socket URL 由环境表决定、无凭证不建连、网络监听只注册一次且 `dispose` 释放、
  `onShow` 不并发建连、`onHide` 挂起、断网→退避、网络恢复→重新建连、
  DEV 会话不写 token 到存储、不调用 `wx.request`、不调用 `wx.login`、注销后不复用旧凭证、
  `getAppSession` 单例与 `resetAppSession` 重建。
- 静态边界扫描（`tests/page-template-safety.test.ts`）：`app.json` 声明的页面文件齐全、
  启动页是连接页；模板不含 `rich-text`/`web-view`/`href=`/`srcdoc` 等 HTML 或跳转逃逸；
  chat 模板只保留受 `canSend` 门控的单行纯文本输入与固定 M5 控制按钮（不含 `<textarea`/终端/HTML）；
  整个 `miniprogram/`（除生成绑定）不出现 `wx.login(` / `wx.request(` / `wx.connectSocket(`；
  页面面上不出现写方法名、不直接 import `rpcClient`/`readRpc`、不出现 `ipc`。

## 真实 Go Relay 联调（`W2`）

`tests/relay-integration.test.ts` 用**真实** `services/remote-relay` 校验上面所有 transport 断言，
而不是用 fake transport 自证（需要本机可用的 `go`）：

- 临时目录里 `go build ./cmd/relay`，随机 loopback 端口、临时 SQLite 文件、
  `crypto.randomBytes` 生成的 DEV admin/host 令牌；令牌只存在于测试进程内存与子进程 env，
  不落盘、不进 fixture、不进仓库。测试结束删除二进制、SQLite 与临时目录。
- 客户端是生产 `createAdminConnection`；只把 `WechatApi.connectSocket` 这条缝从
  `wx.connectSocket` 换成真实 WebSocket（`tests/helpers/realSocket.ts`），
  transport / admission / correlation 一行未改。
- 模拟主机（`tests/helpers/fakeRelayHost.ts`）只做协议最小动作：走真实 `/v1/ws/host` 用
  DEV 令牌认证，按 `requestId` 回 `rpc.response`，并可发出自己编号的 `event` / `snapshot` 帧、
  接收转发过来的 `resume` 帧；业务数据仍然全部经由真实 Relay。

已确认的真实语义（不修改 Go 与协议）：

- admin 的 `auth.ok` 是 `role=admin` 且**不带** `hostId`（`AuthOkPayload.hostId` 为 `omitempty`），
  因此客户端不得要求 admin 的 `hostId`；主机身份只能由操作员显式配置 / W4 配对获得。
- `ping` → `pong` 原样回声 `nonce`，并带 `serverTime`。
- 主机不在线时 Relay 用 `error` 帧回答请求（envelope `id` 即 `requestId`，
  `hostId` 为目标主机，`payload.code=host_offline`），不是 `rpc.response`。

覆盖场景：认证上线、`ping/pong`、只读 RPC 经模拟主机应答（乱序应答仍按 `requestId`/`hostId`
关联）、主机离线 `host_offline`、无效令牌 `forbidden` 且不再自动重试、Relay 进程被 SIGKILL 后
pending 立即以 `unknownOutcome` 清理、注销后凭证不可复用、临时进程与目录彻底清理，
并断言 Relay 日志与客户端文案/诊断中都不出现令牌原文。

`tests/relay-resume.integration.test.ts` 用同一套真实 Relay + 模拟主机联调 W3 语义
（`go` 可用时）：冷启动 `sync.snapshot` 点亮游标后事件按序应用、重复 seq 端到端幂等、
缺口不落缓存并触发新的 `sync.snapshot`、主机 `snapshot` 帧（序号回退）以快照为准重置游标、
断线重连后发出携带 `lastSeq` 的 `resume` 且不再取初始快照、消息实体入缓存且诊断与 Relay
日志都不含令牌。

`tests/remote-desktop.integration.test.ts` 是**三端只读验收**：小程序生产 `createAppSession`
→ 真实 Go Relay → 临时 Electron Node 进程里的真实 `ReadOnlyRemoteService`（读真实文件型
SQLite），并断言操作员看到的 home/conversations/chat 数据就是 Desktop 数据库里的数据、
分页由 Desktop 的 `AdminDispatcher` 提供、实时事件与 resume/snapshot 回退走完整条链路。
它需要 `dist-electron/`、可用的 Electron dist 和 `go`，缺任一项时整组 skip（不会静默降低断言）。
Electron 二进制的解析遵循 `electron` npm 包的规则：平台可执行文件取自 `node_modules/electron/path.txt`，
设置 `ELECTRON_OVERRIDE_DIST_PATH` 时用它替换 `node_modules/electron/dist` 作为 dist 根目录。
因此当本机默认 dist 不可用（例如缺少 `libffmpeg.dylib`）时，可以指向任意已知可用的 dist 来跑**真集成**，
而不是把测试改成 skip：

```bash
cd apps/wechat-miniprogram
ELECTRON_OVERRIDE_DIST_PATH=/path/to/known-good/dist npm test
```

它走的是 DEV 操作令牌，**不是** `wx.login`/`code2Session` 管理员会话；后者见下一节。

`tests/auth-e2e.integration.test.ts` 是 **M4 正式认证跨端联调**（`go` 可用时；否则整组 skip）：

- 真实 `services/remote-relay` 二进制跑在随机 loopback 端口 + 临时 SQLite；`WECHAT_APP_ID`、
  `WECHAT_APP_SECRET`、`ADMIN_OPENID`、`TOKEN_HASH_PEPPER` 与 DEV 令牌全部 `crypto.randomBytes`
  生成，只进子进程 env，不落盘、不进日志（测试断言 Relay 输出与 SQLite 文件都不含它们）。
- `WECHAT_API_BASE_URL` 指向测试进程内的本地假 `code2Session`（`helpers/fakeCode2Session.ts`）——
  它只冒充微信上游，校验 appid/secret 并按 `js_code` 返回 OpenID 或微信错误；Relay 的
  `WeChatAuthHandler` / `auth.Service` / `WeChatClient` / 会话存储与小程序的生产
  `createAuthSession` / `createAuthClient` / `tokenStore` / transport 全部是生产代码。
- 覆盖：`wx.login` → `POST /v1/auth/wechat` → 正式 access token 经 `/v1/ws/admin` `admin.auth`
  上线（断言上线的就是服务端签发的 access token，**不是** DEV 令牌）→ 经真实 Relay 的
  `host.status` 只读 RPC；非管理员 403 被拒且不落任何凭证；refresh 轮换两枚令牌、重放旧
  refresh 令牌触发整个 token family 撤销、客户端据 `unauthorized` 清理会话；logout 撤销
  family 且 Relay 主动断开在用 admin WS，客户端不再重连。
- 明确边界：Relay 跑在 **DEV loopback**（见下），主机侧是协议最小 stand-in（真实 desktop
  主机需要 `dist-electron`，属三端验收那条链路）。未验证项仍是部署后的 Relay、已备案域名、
  真实 TLS 与真机。

`tests/m5-three-end.integration.test.ts` 是 **M5 三端写入与隐藏窗口恢复验收**（需要 `dist-electron/`、
可用的 GUI Electron 二进制与 `go`，缺任一项时 skip）：

- 客户端是正式微信管理员登录（`POST /v1/auth/wechat`）后的生产 `AppSession` + `HomeController` +
  `ChatController`，经真实 `services/remote-relay` 连接到运行 `electron/remote/electron-m5-turn-harness.mjs`
  的真实 Electron 主进程（含真实隐藏 `BrowserWindow`、`TurnWriteDispatcher`、`RemoteTurnCoordinator`
  与 SQLite `host_idempotency_keys`）。
- 覆盖：从 `ChatController` 发送 ACP 会话消息并在 `HomeController`/`ChatController` 远端完成认证与
  权限审批直至持久化落库；隐藏桌面窗口且小程序在运行中途断开连接后，桌面端继续完成运行并持久化，
  小程序重连恢复最终结果；双击停止仅发出一帧带 128-bit 幂等键的 `run.stop`；同时校验 Relay 日志与
  SQLite 不含会话原文与任何密钥。

### 登录集成测试与正式 Relay 的边界

1. **生产配置下无法注入 `WECHAT_API_BASE_URL`。** `internal/config` 在 `DEV_AUTH_MODE=false`
   时禁止把 `WECHAT_API_BASE_URL` 指向官方 HTTPS 之外的地址，且 `cmd/relay` 走
   `LoadFromEnv`→`Validate`。小程序的黑盒集成测试用 `DEV_AUTH_MODE=true` 连本地假
   `code2Session`。Relay 的 Go 集成测试则在验证正式配置后，通过测试入口注入模拟微信上游，覆盖正式会话与文件型 SQLite 重启。
2. **主机认证路径。** 该登录测试用 DEV 主机模拟器应答 `host.status`。正式主机通过配对绑定公钥，再在
   `/v1/ws/host` 上完成 Ed25519 challenge-response，使用 Relay 的独立集成测试验证。
3. **DEV 模式下正式令牌与 DEV 令牌共用 `/v1/ws/admin`。** handler 先比 DEV 令牌、否则查会话表；
   测试因此额外断言上线的 access token 与 `DEV_AUTH_ADMIN_TOKEN` 不同、与签发的 access token 相同。
4. **refresh 重放无独立错误码。** `/v1/auth/refresh` 对重放统一返回 HTTP 401 +
   `StructuredError.code=unauthorized`；family 撤销只能通过“随后用被轮换的 refresh 令牌同样 401”
   观测（测试已断言）。
5. **admin `auth.ok` 不带 `hostId`。** 小程序使用配对成功后选定的主机，DEV 流程也支持操作员显式选择。
