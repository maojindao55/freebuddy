/**
 * Local in-memory interactive Demo Sandbox for public onboarding and WeChat review.
 *
 * Design principles:
 * - **Zero network, zero persistence, zero real credentials**: speaks the exact FreeBuddy remote
 *   protocol v1 through an in-memory `SocketTaskLike` so every real Mini Program layer
 *   (`relaySocket`, `rpcClient`, `adminState`, `sendFlow`, `actionFlow`, `conversationCreateFlow`,
 *   stores and controllers) runs end-to-end without touching any remote server or `wx.storage`.
 * - **Public & transparent**: intended for any user who has not installed the desktop client yet
 *   (as well as platform reviewers). Always clearly labelled as local demo data and exits cleanly
 *   back to the normal session without mutating any stored WeChat credential or host selection.
 * - **Desktop workflow focus**: pre-seeded conversations represent local build verification,
 *   test-command permission approval, mobile layout checks and log troubleshooting on a personal
 *   computer.
 */

import {
  MAX_ATTACHMENT_BYTES,
  MAX_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  REMOTE_PROTOCOL_VERSION,
  type AgentPresentation,
  type AgentSummary,
  type AuthOkFrame,
  type ConnectionLimits,
  type ConversationDigestSummary,
  type ConversationDigestTopic,
  type ConversationModel,
  type ConversationSummary,
  type ConversationUnreadInfo,
  type DailyBriefDetail,
  type DailyBriefListItem,
  type DecisionSummary,
  type EventFrame,
  type HostStatus,
  type MessageAttachment,
  type MessageSummary,
  type PongFrame,
  type ProjectSummary,
  type RemoteButlerDispatchedTask,
  type RemoteButlerInboxItem,
  type RemoteButlerInboxSummary,
  type RemoteButlerMemoryCategory,
  type RemoteButlerMemoryItem,
  type RemoteButlerProactiveReplyMode,
  type RemoteButlerProactiveSettings,
  type RemoteButlerUpdateScope,
  type RemoteButlerWorktreeInspectResult,
  type RemoteEventDataMap,
  type RemoteEventName,
  type RemoteFrame,
  type RemoteId,
  type RemoteMethod,
  type RemoteMethodResultMap,
  type RemoteScheduledSendItem,
  type RemoteScheduledSendTriggerKind,
  type RpcRequestFrame,
  type RpcResponseFrame,
  type RunSummary,
  type SnapshotFrame,
  type SnapshotPayload,
  type TaskSummary
} from "../protocol/remote.generated";
import type {
  PickedLocalFile,
  SocketCloseEvent,
  SocketErrorEvent,
  SocketMessageEvent,
  SocketTaskLike,
  WechatApi
} from "../platform/wechatApi";
import type { Scheduler } from "../utils/scheduler";
import { createDefaultScheduler } from "../utils/scheduler";
import { localDateKeyFromMs, shiftBriefDate } from "./briefView";
import type { AdminCredential } from "./adminConnection";
import { kindFromFileName, mimeFromFileName, type AttachmentClient } from "./attachmentClient";
import type { AuthSession, AuthState, LoginOutcome, LogoutOutcome } from "./authSession";
import { createWechatEntropy, type SecureEntropy } from "./writeRpc";

export const DEMO_HOST_ID: RemoteId = "demo-host-mac";
export const DEMO_HOST_DISPLAY_NAME = "示例电脑 · MacBook Pro";
export const DEMO_LOGIN_REFUSED = "演示模式不发起微信登录；请退出演示模式后使用微信登录。";

/** Local-only in-memory marker passed solely between `createDemoAuth` and `createDemoSocket`. */
const DEMO_LOCAL_ACCESS_TOKEN = "demo-sandbox-local-session";

const DEMO_LIMITS: ConnectionLimits = {
  maxFrameBytes: MAX_FRAME_BYTES,
  maxChunkBytes: MAX_CHUNK_BYTES,
  maxConcurrentRpcs: 16,
  rpcReadTimeoutMs: 15_000,
  rpcWriteTimeoutMs: 30_000,
  heartbeatIntervalMs: 25_000,
  challengeTtlMs: 60_000
};

const DEMO_MODELS: readonly ConversationModel[] = [
  { modelId: "0000000000000000000000000000000000000000000000000000000000000001", name: "DeepSeek-V3.2" },
  { modelId: "0000000000000000000000000000000000000000000000000000000000000002", name: "Qwen3-Coder" },
  { modelId: "0000000000000000000000000000000000000000000000000000000000000003", name: "Kimi-K2" }
];

export interface DemoSandboxOptions {
  readonly scheduler?: Scheduler;
  readonly now?: () => number;
  /** Interval between streamed assistant chunks in ms; overridable in tests. */
  readonly streamIntervalMs?: number;
}

export interface DemoSandboxHost {
  readonly hostId: RemoteId;
  createSocket(url: string): SocketTaskLike;
  stageAttachment(file: PickedLocalFile): MessageAttachment;
  attachmentPath(attachmentId: RemoteId): string | null;
  dispose(): void;
}

/**
 * Auth stub for the isolated Demo Sandbox session.
 * Uses `mode: "demo"` so it is never mistaken for a real WeChat login or a DEV direct connection.
 */
export function createDemoAuth(httpBaseUrl = "https://demo.freebuddy.local"): AuthSession {
  const listeners = new Set<(state: AuthState) => void>();
  let active = true;

  const credential: AdminCredential = {
    getAccessToken: () => (active ? DEMO_LOCAL_ACCESS_TOKEN : null),
    handleAuthRejected: () => Promise.resolve(false),
    clear: () => {
      active = false;
    }
  };

  function state(): AuthState {
    return {
      mode: active ? "demo" : "none",
      status: active ? "signedIn" : "signedOut",
      hasCredential: active,
      accessExpiresAtMs: null,
      refreshExpiresAtMs: null,
      accessExpired: false,
      refreshExpired: false,
      lastErrorKind: null,
      lastError: ""
    };
  }

  function publish(): void {
    const next = state();
    for (const listener of [...listeners]) {
      listener(next);
    }
  }

  return {
    credential,
    httpBaseUrl,
    getState: state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    loginWithWeChat(): Promise<LoginOutcome> {
      return Promise.resolve({
        ok: false,
        kind: "unauthorized",
        message: DEMO_LOGIN_REFUSED
      });
    },

    needsRefresh: () => false,
    refreshNow: () => Promise.resolve(false),
    pendingRefresh: () => null,
    handleAuthRejected: () => Promise.resolve(false),

    logout(): Promise<LogoutOutcome> {
      active = false;
      publish();
      return Promise.resolve({ localCleared: true, revoked: "skipped" });
    },

    getAccessToken: () => (active ? DEMO_LOCAL_ACCESS_TOKEN : null),
    hasCredential: () => active,
    invalidate: () => {},

    dispose() {
      active = false;
      listeners.clear();
    }
  };
}

/**
 * Entropy adapter for Demo Sandbox writes: prefers `wx.getRandomValues` via `createWechatEntropy`
 * and falls back to an in-memory monotonic counter only inside the local-only demo sandbox (for
 * headless tests/simulators where `wx.getRandomValues` is absent). Never used for real network writes.
 */
export function createDemoEntropy(api: WechatApi): SecureEntropy {
  const wechatEntropy = createWechatEntropy(api);
  let counter = 1;
  return {
    async randomBytes(byteLength) {
      const fromWechat = await wechatEntropy.randomBytes(byteLength);
      if (fromWechat !== null) {
        return fromWechat;
      }
      const bytes = new Uint8Array(byteLength);
      const stamp = counter++;
      for (let i = 0; i < byteLength; i += 1) {
        bytes[i] = ((stamp * 37) + i * 19 + 0x5a) & 0xff;
      }
      return bytes;
    }
  };
}

interface PendingStream {
  readonly runId: RemoteId;
  readonly conversationId: RemoteId;
  readonly messageId: RemoteId;
  readonly timers: unknown[];
  accumulated: string;
}

function isoOffset(baseMs: number, deltaMinutes: number): string {
  return new Date(baseMs + deltaMinutes * 60_000).toISOString();
}

function buildDemoReplyChunks(prompt: string, attachments: readonly MessageAttachment[] = []): readonly string[] {
  const trimmed = prompt.trim();
  const preview = trimmed.length > 36 ? `${trimmed.slice(0, 36)}…` : trimmed;
  const attachmentSummary = attachments.length > 0
    ? `与 ${attachments.length} 个附件（${attachments.map((item) => item.name).join("、")}）`
    : "";
  const header = preview
    ? `已在示例电脑工作区收到指令：「${preview}」${attachmentSummary ? `（附带${attachmentSummary}）` : ""}。\n\n`
    : `已在示例电脑工作区收到${attachmentSummary || "附件"}。\n\n`;
  return [
    header,
    `### 本机状态核对（演示沙箱）\n- 工作区分支：\`main\`（无未解决冲突）\n- 类型检查与本地服务状态：正常\n\n`,
    `已完成模拟执行与结果整理。你可以继续发送消息、点击右上角切换示例模型，`,
    `或前往「我的」随时退出演示模式并扫码连接你的真实电脑。`
  ];
}

export function createDemoSandboxHost(options: DemoSandboxOptions = {}): DemoSandboxHost {
  const scheduler = options.scheduler ?? createDefaultScheduler();
  const now = options.now ?? (() => Date.now());
  const streamIntervalMs = options.streamIntervalMs ?? 240;

  const baseMs = now();
  let disposed = false;
  let seq = 10;
  let frameSeq = 1;
  let runCounter = 2;
  let msgCounter = 20;
  let convCounter = 5;
  let attCounter = 1;
  let schedTaskCounter = 1;
  const stagedAttachments = new Map<RemoteId, { readonly attachment: MessageAttachment; readonly path: string }>();
  const demoScheduledSends = new Map<RemoteId, RemoteScheduledSendItem>();
  const demoScheduledTimers = new Map<RemoteId, unknown>();

  const projects: ProjectSummary[] = [
    { projectId: "proj-web", name: "freebuddy-web", updatedAt: isoOffset(baseMs, -2) },
    { projectId: "proj-api", name: "order-service", updatedAt: isoOffset(baseMs, -18) }
  ];

  const agents: AgentSummary[] = [
    { agentId: "codebuddy-acp", name: "CodeBuddy", kind: "coding", available: true },
    { agentId: "qoder-acp", name: "Qoder", kind: "coding", available: true }
  ];

  const agentPresentations: Record<string, AgentPresentation> = {
    "codebuddy-acp": { agentId: "codebuddy-acp", name: "CodeBuddy", iconKey: "codebuddy" },
    "qoder-acp": { agentId: "qoder-acp", name: "Qoder", iconKey: "qoder" }
  };

  const conversations: ConversationSummary[] = [
    {
      conversationId: "conv-build",
      projectId: "proj-web",
      title: "核对发布构建与依赖校验",
      archived: false,
      updatedAt: isoOffset(baseMs, -1),
      lastMessageAt: isoOffset(baseMs, -1)
    },
    {
      conversationId: "conv-css",
      projectId: "proj-web",
      title: "整理移动端安全区适配说明",
      archived: false,
      updatedAt: isoOffset(baseMs, -8),
      lastMessageAt: isoOffset(baseMs, -8)
    },
    {
      conversationId: "conv-api",
      projectId: "proj-api",
      title: "排查本地健康检查超时日志",
      archived: false,
      updatedAt: isoOffset(baseMs, -22),
      lastMessageAt: isoOffset(baseMs, -22)
    },
    {
      conversationId: "conv-docs",
      projectId: "proj-api",
      title: "生成本机发布检查清单",
      archived: false,
      updatedAt: isoOffset(baseMs, -65),
      lastMessageAt: isoOffset(baseMs, -65)
    },
    {
      conversationId: "conv-butler",
      title: "ButlerBuddy · 管家对话",
      archived: false,
      updatedAt: isoOffset(baseMs, -3),
      lastMessageAt: isoOffset(baseMs, -3)
    },
    {
      conversationId: "conv-butler-task",
      projectId: "proj-api",
      title: "后台修复 healthcheck 超时阈值",
      archived: false,
      updatedAt: isoOffset(baseMs, -5),
      lastMessageAt: isoOffset(baseMs, -5)
    }
  ];

  const conversationAgentMap: Record<RemoteId, AgentPresentation> = {
    "conv-build": agentPresentations["codebuddy-acp"],
    "conv-css": agentPresentations["qoder-acp"],
    "conv-api": agentPresentations["qoder-acp"],
    "conv-docs": agentPresentations["codebuddy-acp"],
    "conv-butler": { agentId: "cli-butlerbuddy", name: "ButlerBuddy", iconKey: "bilibili" },
    "conv-butler-task": agentPresentations["codebuddy-acp"]
  };

  const conversationModelMap: Record<RemoteId, ConversationModel> = {
    "conv-build": DEMO_MODELS[0],
    "conv-css": DEMO_MODELS[1],
    "conv-api": DEMO_MODELS[1],
    "conv-docs": DEMO_MODELS[0],
    "conv-butler": DEMO_MODELS[0],
    "conv-butler-task": DEMO_MODELS[0]
  };

  const unreadMap: Record<RemoteId, ConversationUnreadInfo> = {
    "conv-css": { kind: "success", at: isoOffset(baseMs, -8) },
    "conv-api": { kind: "message", at: isoOffset(baseMs, -22) },
    "conv-butler": { kind: "message", at: isoOffset(baseMs, -3) }
  };

  const messagesByConversation: Record<RemoteId, MessageSummary[]> = {
    "conv-build": [
      {
        messageId: "msg-demo-1",
        conversationId: "conv-build",
        role: "user",
        content: "帮我核对 freebuddy-web 当前分支的构建状态，确认是否满足发布条件。",
        createdAt: isoOffset(baseMs, -4)
      },
      {
        messageId: "msg-demo-2",
        conversationId: "conv-build",
        role: "assistant",
        content:
          "已完成本机静态检查与产物分析：\n\n- TypeScript 类型校验通过（`0` 错误）\n- 主包体积 `318 KB`，满足上线阈值\n\n接下来需要在工作区执行 `npm run test` 完成发布前验证，请确认是否允许执行。",
        createdAt: isoOffset(baseMs, -2),
        runId: "run-demo-1"
      }
    ],
    "conv-css": [
      {
        messageId: "msg-demo-3",
        conversationId: "conv-css",
        role: "user",
        content: "总结一下底部输入栏在全面屏上的安全区适配要点。",
        createdAt: isoOffset(baseMs, -16)
      },
      {
        messageId: "msg-demo-4",
        conversationId: "conv-css",
        role: "assistant",
        content:
          "已整理本机样式改动与核对要点：\n\n```css\n.page-footer {\n  padding-bottom: calc(24rpx + env(safe-area-inset-bottom));\n}\n```\n\n- 底部主按钮保留至少 `24rpx` 呼吸间距\n- 浅色与深色模式均已验证对比度",
        createdAt: isoOffset(baseMs, -15)
      },
      {
        messageId: "msg-demo-3b",
        conversationId: "conv-css",
        role: "user",
        content: "深色模式下的主按钮、输入框描边和边框对比度也一起核对一遍。",
        createdAt: isoOffset(baseMs, -14)
      },
      {
        messageId: "msg-demo-4b",
        conversationId: "conv-css",
        role: "assistant",
        content:
          "已核对 `.theme--dark` 下的关键配色变量：\n\n- `--bg-composer` 与 `--bg-card` 保持层次差，输入框边框使用 `--border-strong`\n- 主要强调文字 `--brand-text` 在 `#0a0d14` 背景下达到可读对比度",
        createdAt: isoOffset(baseMs, -13)
      },
      {
        messageId: "msg-demo-3c",
        conversationId: "conv-css",
        role: "user",
        content: "半屏弹窗在窄屏手机上容易顶满高度，怎么限制最大高度和内部滚动？",
        createdAt: isoOffset(baseMs, -11)
      },
      {
        messageId: "msg-demo-4c",
        conversationId: "conv-css",
        role: "assistant",
        content:
          "建议面板统一限制 `max-height: 75vh`，并将列表容器放入独立 `<scroll-view scroll-y>`（`max-height: 52vh`），底部同步预留 `env(safe-area-inset-bottom)`。",
        createdAt: isoOffset(baseMs, -10)
      },
      {
        messageId: "msg-demo-3d",
        conversationId: "conv-css",
        role: "user",
        content: "长历史消息默认折叠成预览后再展开，切换动画和滚动位置会跳动吗？",
        createdAt: isoOffset(baseMs, -9)
      },
      {
        messageId: "msg-demo-4d",
        conversationId: "conv-css",
        role: "assistant",
        content:
          "目前历史长消息会在渲染阶段折叠至 `900` 字 / `18` 行，仅保留最后一条完整展开；正在配合 `restoreOlderAnchorIfNeeded` 继续验证跨页定位时的锚点稳定。",
        createdAt: isoOffset(baseMs, -8)
      }
    ],
    "conv-api": [
      {
        messageId: "msg-demo-5",
        conversationId: "conv-api",
        role: "user",
        content: "看看 order-service 刚才本地健康检查报超时的原因。",
        createdAt: isoOffset(baseMs, -25)
      },
      {
        messageId: "msg-demo-6",
        conversationId: "conv-api",
        role: "assistant",
        content:
          "已检索本机最近 200 行服务日志，定位到两个配置点：\n\n1. 本地 SQLite 初始化锁等待超时阈值偏短（`500ms`）\n2. 连接池关闭前未等待在途健康探针结束\n\n建议将启动等待调整为 `2000ms` 后重跑冒烟脚本。",
        createdAt: isoOffset(baseMs, -22)
      }
    ],
    "conv-docs": [
      {
        messageId: "msg-demo-7",
        conversationId: "conv-docs",
        role: "user",
        content: "列一份发布前本地核查清单。",
        createdAt: isoOffset(baseMs, -68)
      },
      {
        messageId: "msg-demo-8",
        conversationId: "conv-docs",
        role: "assistant",
        content:
          "本机发布核查清单：\n\n- 运行全量单元测试与类型检查\n- 确认环境变量与服务端地址指向正式配置\n- 校验版本号与更新日志",
        createdAt: isoOffset(baseMs, -65)
      }
    ],
    "conv-butler": [
      {
        messageId: "msg-demo-butler-1",
        conversationId: "conv-butler",
        role: "user",
        content: "帮我盯一下发布构建和 order-service 的健康检查，改动记得先放到隔离 worktree。",
        createdAt: isoOffset(baseMs, -9)
      },
      {
        messageId: "msg-demo-butler-2",
        conversationId: "conv-butler",
        role: "assistant",
        content:
          "收到！我已为你同步了两项进展：\n\n1. `order-service` 重试阈值修复已在隔离 Worktree 完成自测（变更 2 个文件）\n2. 检测到协议 schema 更新，建议执行一次发布前依赖与契约巡检\n\n你可以直接点下方操作按钮批准或跳转查看。",
        createdAt: isoOffset(baseMs, -3)
      }
    ],
    "conv-butler-task": [
      {
        messageId: "msg-demo-bt-1",
        conversationId: "conv-butler-task",
        role: "user",
        content: "在隔离 Worktree 中将 SQLite 初始化锁超时提升至 2000ms，并等待健康探针排空后关闭连接池。",
        createdAt: isoOffset(baseMs, -7)
      },
      {
        messageId: "msg-demo-bt-2",
        conversationId: "conv-butler-task",
        role: "assistant",
        content:
          "已在分支 `butler/task-disp-demo-wt` 完成修改并运行单元测试（12/12 通过）：\n\n- `src/db/init.ts`: 调整 `BUSY_TIMEOUT_MS = 2000`\n- `src/health/probe.ts`: 增加关闭前探针排空等待\n\n主工作区保持干净，等待确认后合入。",
        createdAt: isoOffset(baseMs, -5)
      }
    ]
  };

  let activeRuns: RunSummary[] = [
    {
      runId: "run-demo-1",
      conversationId: "conv-build",
      agentId: "codebuddy-acp",
      status: "running",
      startedAt: isoOffset(baseMs, -2)
    }
  ];

  let pendingDecisions: DecisionSummary[] = [
    {
      decisionId: "dec-demo-1",
      kind: "permission",
      runId: "run-demo-1",
      conversationId: "conv-build",
      tool: "run_command",
      summary: "允许在 freebuddy-web 工作区执行 npm run test 进行发布前校验"
    }
  ];

  const activeTasks: TaskSummary[] = [
    {
      taskId: "task-demo-1",
      title: "发布前构建与单元测试核对",
      status: "running",
      projectId: "proj-web",
      conversationId: "conv-build",
      updatedAt: isoOffset(baseMs, -1)
    }
  ];

  const idempotencyResults = new Map<string, unknown>();
  const pendingStreams = new Map<RemoteId, PendingStream>();
  const activeTimers = new Set<unknown>();
  const demoBriefs = new Map<string, DailyBriefDetail>();
  let demoBriefsSeeded = false;

  let butlerMemCounter = 3;
  const demoButlerInbox: RemoteButlerInboxItem[] = [
    {
      id: "inbox-demo-approval",
      kind: "approval",
      status: "pending",
      title: "批准执行：发布前依赖与契约巡检",
      summary: "检测到协议 schema 今日有更新，建议在只读模式下运行一次跨端契约复核脚本。",
      detail: "后台将核对协议清单与测试覆盖率，并在完成后将结果写回管家收件箱。",
      proposedAction: {
        type: "run_prompt",
        label: "批准并后台执行",
        conversationId: "conv-butler-task"
      },
      sourceKind: "scheduled_task",
      sourceTaskId: "sched-demo-contract",
      conversationId: "conv-butler-task",
      replyConversationId: "conv-butler",
      replyMessageId: "msg-demo-butler-2",
      createdAt: isoOffset(baseMs, -3),
      updatedAt: isoOffset(baseMs, -3)
    },
    {
      id: "inbox-demo-report",
      kind: "report",
      status: "pending",
      title: "后台改动待合并：order-service 超时重试优化",
      summary: "CodeBuddy 已在隔离 Worktree 完成修改并跑通 12 项自测，主工作区保持干净。",
      detail: "修改 src/db/init.ts 与 src/health/probe.ts，可先预览 Diff 再一键应用到主工作区。",
      proposedAction: {
        type: "open_conversation",
        label: "查看执行会话",
        conversationId: "conv-butler-task"
      },
      sourceKind: "butler",
      conversationId: "conv-butler-task",
      replyConversationId: "conv-butler",
      dispatchId: "disp-demo-wt",
      createdAt: isoOffset(baseMs, -5),
      updatedAt: isoOffset(baseMs, -5)
    },
    {
      id: "inbox-demo-resolved",
      kind: "alert",
      status: "resolved",
      title: "昨晚构建巡检正常结束",
      summary: "前一日定时健康巡检全数通过，无新增告警。",
      sourceKind: "system",
      readAt: isoOffset(baseMs, -40),
      resolvedAt: isoOffset(baseMs, -40),
      createdAt: isoOffset(baseMs, -60),
      updatedAt: isoOffset(baseMs, -40)
    }
  ];

  const demoButlerDispatches: RemoteButlerDispatchedTask[] = [
    {
      dispatchId: "disp-demo-wt",
      conversationId: "conv-butler-task",
      assistantMessageId: "msg-demo-bt-2",
      title: "order-service 超时重试优化",
      agentId: "codebuddy-acp",
      agentName: "CodeBuddy",
      projectId: "proj-api",
      projectName: "order-service",
      mode: "write",
      workspaceMode: "worktree",
      branch: "butler/task-disp-demo-wt",
      worktreeStatus: "active",
      reportToInbox: "on_attention_or_failure",
      replyConversationId: "conv-butler",
      status: "completed",
      startedAt: isoOffset(baseMs, -7),
      endedAt: isoOffset(baseMs, -5),
      inboxItemId: "inbox-demo-report"
    },
    {
      dispatchId: "disp-demo-run",
      conversationId: "conv-build",
      assistantMessageId: "msg-demo-2",
      title: "核对 freebuddy-web 发布依赖树",
      agentId: "qoder-acp",
      agentName: "Qoder",
      projectId: "proj-web",
      projectName: "freebuddy-web",
      mode: "research",
      workspaceMode: "local",
      reportToInbox: "always",
      replyConversationId: "conv-butler",
      status: "running",
      startedAt: isoOffset(baseMs, -2)
    }
  ];

  const demoWorktreeDetails = new Map<RemoteId, RemoteButlerWorktreeInspectResult>([
    [
      "disp-demo-wt",
      {
        dispatchId: "disp-demo-wt",
        exists: true,
        worktreeStatus: "active",
        committedCount: 1,
        changedFiles: [
          { status: "M", path: "src/db/init.ts" },
          { status: "M", path: "src/health/probe.ts" }
        ],
        diffStat: " src/db/init.ts | 2 +-\n src/health/probe.ts | 5 +++++\n 2 files changed, 6 insertions(+), 1 deletion(-)",
        diffPreview:
          "diff --git a/src/db/init.ts b/src/db/init.ts\n" +
          "--- a/src/db/init.ts\n" +
          "+++ b/src/db/init.ts\n" +
          "@@ -12,1 +12,1 @@\n" +
          "-const BUSY_TIMEOUT_MS = 500;\n" +
          "+const BUSY_TIMEOUT_MS = 2000;\n\n" +
          "diff --git a/src/health/probe.ts b/src/health/probe.ts\n" +
          "--- a/src/health/probe.ts\n" +
          "+++ b/src/health/probe.ts\n" +
          "@@ -28,0 +28,5 @@\n" +
          "+export async function drainInFlightProbes(pool: Pool): Promise<void> {\n" +
          "+  await pool.waitIdle(2000);\n" +
          "+}",
        truncated: false,
        mainRepoClean: true
      }
    ]
  ]);

  const demoButlerMemories: RemoteButlerMemoryItem[] = [
    {
      id: "mem-demo-1",
      category: "workflow",
      title: "代码写入默认走 Worktree 隔离",
      content: "所有后台自动修复与特性开发优先创建独立 Git Worktree，自测通过后再确认合并。",
      source: "manual",
      pinned: true,
      enabled: true,
      createdAt: isoOffset(baseMs, -120),
      updatedAt: isoOffset(baseMs, -120)
    },
    {
      id: "mem-demo-2",
      category: "preference",
      title: "汇报先给结论和阻塞点",
      content: "主动回复保持简洁，优先突出需要人工确认或存在失败风险的事项。",
      source: "butler_tool",
      sourceConversationId: "conv-butler",
      pinned: false,
      enabled: true,
      createdAt: isoOffset(baseMs, -90),
      updatedAt: isoOffset(baseMs, -45)
    }
  ];

  const demoRuntimeOptions = agents.map(({ agentId, name }) => ({ key: agentId, label: name }));
  let demoRuntimeKey = demoRuntimeOptions[0].key;
  let demoButlerSettings: RemoteButlerProactiveSettings = {
    replyMode: "all",
    quietHoursEnabled: true,
    quietHoursStart: "23:00",
    quietHoursEnd: "08:00"
  };

  function computeDemoButlerInboxSummary(): RemoteButlerInboxSummary {
    let pendingCount = 0;
    let unreadCount = 0;
    let latestPendingTitle: string | undefined;
    for (const item of demoButlerInbox) {
      if (item.status === "pending") {
        pendingCount += 1;
        if (!latestPendingTitle) latestPendingTitle = item.title;
      }
      if (!item.readAt) unreadCount += 1;
    }
    return {
      pendingCount,
      unreadCount,
      ...(latestPendingTitle ? { latestPendingTitle } : {})
    };
  }

  function emitButlerUpdated(scope: RemoteButlerUpdateScope): void {
    emitEvent("butler.updated", {
      scope,
      inboxSummary: computeDemoButlerInboxSummary(),
      updatedAt: isoNow()
    });
  }

  function ensureDemoBriefsSeeded(): void {
    if (demoBriefsSeeded) {
      return;
    }
    demoBriefsSeeded = true;
    const todayDate = localDateKeyFromMs(now());
    const yesterdayDate = shiftBriefDate(todayDate, -1);
    demoBriefs.set(yesterdayDate, {
      localDate: yesterdayDate,
      status: "ready",
      source: "llm",
      headline: "推进移动端安全区适配，并排查本地健康检查超时",
      summary: "昨日共推进 3 项核心任务，其中 1 项受阻待排查依赖日志，安全区适配与发布清单已基本收尾。",
      items: [
        {
          itemId: "brief-demo-blocked-1",
          kind: "blocked",
          title: "排查本地健康检查超时日志",
          detail: "本地健康检查偶发超时，需检查守护进程端口占用与启动时序。",
          next: "查看守护进程端口日志并核对超时阈值",
          conversationId: "conv-api",
          conversationTitle: "排查本地健康检查超时日志",
          agentName: "Qoder",
          startMessageId: "msg-demo-5",
          files: ["healthcheck.ts", "relay.go"]
        },
        {
          itemId: "brief-demo-progress-1",
          kind: "progress",
          title: "整理移动端安全区适配说明",
          detail: "已完成底部安全区计算与键盘避让策略，等待真机回归核对。",
          next: "在 iOS 与 Android 真机验证输入框贴底间距",
          conversationId: "conv-css",
          conversationTitle: "整理移动端安全区适配说明",
          agentName: "Qoder",
          topicId: "topic-demo-css-4",
          startMessageId: "msg-demo-3d",
          files: ["chat.wxss", "app.wxss"]
        },
        {
          itemId: "brief-demo-done-1",
          kind: "done",
          title: "修复底部安全区样式回退",
          detail: "统一 env(safe-area-inset-bottom) 样式变量与回退规则。",
          conversationId: "conv-css",
          conversationTitle: "整理移动端安全区适配说明",
          agentName: "Qoder",
          startMessageId: "msg-demo-3",
          files: ["app.wxss"]
        },
        {
          itemId: "brief-demo-done-2",
          kind: "done",
          title: "生成本机发布检查清单",
          detail: "梳理构建产物校验、协议同步与预检脚本项。",
          conversationId: "conv-docs",
          conversationTitle: "生成本机发布检查清单",
          agentName: "CodeBuddy",
          startMessageId: "msg-demo-7",
          files: ["release-checklist.md"]
        }
      ],
      metrics: {
        requestCount: 18,
        conversationCount: 3,
        fileCount: 4,
        inputTokens: 148200,
        outputTokens: 29640,
        agents: [
          { name: "CodeBuddy", requestCount: 10 },
          { name: "Qoder", requestCount: 8 }
        ]
      },
      updatedAt: new Date(now() - 18 * 60 * 60_000).toISOString()
    });
  }

  function toDemoBriefListItem(detail: DailyBriefDetail): DailyBriefListItem {
    const followUpCount = detail.items.filter((item) => item.kind !== "done").length;
    const blockedCount = detail.items.filter((item) => item.kind === "blocked").length;
    return {
      localDate: detail.localDate,
      status: detail.status,
      source: detail.source,
      headline: detail.headline,
      followUpCount,
      blockedCount,
      conversationCount: detail.metrics.conversationCount,
      updatedAt: detail.updatedAt
    };
  }

  function buildDemoGeneratedBrief(localDate: string): DailyBriefDetail {
    return {
      localDate,
      status: "ready",
      source: "llm",
      headline: "核对构建依赖校验，并持续跟进健康检查与安全区验证",
      summary: "今日共处理 3 组会话任务，构建依赖校验已完成，健康检查排查仍需优先处理。",
      items: [
        {
          itemId: `brief-demo-${localDate}-1`,
          kind: "blocked",
          title: "确认本地健康检查超时复现路径",
          detail: "仍需复现守护进程端口占用的超时窗口并保存堆栈。",
          next: "打开对应会话查看最新健康检查输出",
          conversationId: "conv-api",
          conversationTitle: "排查本地健康检查超时日志",
          agentName: "Qoder",
          startMessageId: "msg-demo-6",
          files: ["healthcheck.ts"]
        },
        {
          itemId: `brief-demo-${localDate}-2`,
          kind: "progress",
          title: "真机核对移动端底部安全区表现",
          detail: "已整理键盘弹起避让说明，准备复测刘海屏设备。",
          next: "补充真机截图后合入主分支",
          conversationId: "conv-css",
          conversationTitle: "整理移动端安全区适配说明",
          agentName: "Qoder",
          topicId: "topic-demo-css-4",
          startMessageId: "msg-demo-4d",
          files: ["chat.wxss"]
        },
        {
          itemId: `brief-demo-${localDate}-3`,
          kind: "done",
          title: "核对发布构建与依赖校验",
          detail: "完成构建脚本与依赖版本一致性校验，产物可正常生成。",
          conversationId: "conv-build",
          conversationTitle: "核对发布构建与依赖校验",
          agentName: "CodeBuddy",
          startMessageId: "msg-demo-1",
          files: ["package.json", "tsconfig.json"]
        }
      ],
      metrics: {
        requestCount: 14,
        conversationCount: 3,
        fileCount: 3,
        inputTokens: 96400,
        outputTokens: 18520,
        agents: [
          { name: "CodeBuddy", requestCount: 8 },
          { name: "Qoder", requestCount: 6 }
        ]
      },
      updatedAt: isoNow()
    };
  }

  interface LiveSocket {
    emit(frame: RemoteFrame): void;
  }

  let currentSocket: LiveSocket | null = null;

  function isoNow(): string {
    return new Date(now()).toISOString();
  }

  function nextFrameId(): RemoteId {
    return `demo-f-${frameSeq++}`;
  }

  function schedule(fn: () => void, delayMs: number): unknown {
    let handle: unknown = null;
    handle = scheduler.setTimeout(() => {
      activeTimers.delete(handle);
      if (!disposed) {
        fn();
      }
    }, delayMs);
    activeTimers.add(handle);
    return handle;
  }

  function clearScheduled(handle: unknown): void {
    activeTimers.delete(handle);
    scheduler.clearTimeout(handle);
  }

  function buildHostStatus(): HostStatus {
    return {
      hostId: DEMO_HOST_ID,
      displayName: DEMO_HOST_DISPLAY_NAME,
      online: true,
      appVersion: "1.4.2",
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      remoteEnabled: true,
      activeRunCount: activeRuns.filter((item) => item.status === "running").length,
      pendingDecisionCount: pendingDecisions.length,
      activeTerminalCount: 1,
      serverTime: isoNow()
    };
  }

  function buildSnapshotPayload(): SnapshotPayload {
    return {
      baseSeq: seq,
      host: buildHostStatus(),
      projects: [...projects],
      agents: [...agents],
      conversations: [...conversations],
      activeRuns: [...activeRuns],
      pendingDecisions: [...pendingDecisions],
      activeTasks: [...activeTasks]
    };
  }

  function buildDemoDigest(conversationId: RemoteId, fallbackUpdatedAt: string): ConversationDigestSummary {
    const msgs = messagesByConversation[conversationId] ?? [];
    const buildRuleTopic = (
      userMsg: MessageSummary,
      assistantMsg: MessageSummary | undefined,
      turnNumber: number
    ): ConversationDigestTopic => {
      const titleLine = userMsg.content.replace(/\s+/g, " ").trim();
      const title = titleLine.length > 44 ? `${titleLine.slice(0, 44)}…` : titleLine || `第 ${turnNumber} 轮需求`;
      const rawReply = (assistantMsg?.content ?? "").replace(/[`#>*]/g, "").replace(/\s+/g, " ").trim();
      const summary = rawReply.length > 96 ? `${rawReply.slice(0, 96)}…` : rawReply;
      const isRunning = activeRuns.some(
        (run) => run.conversationId === conversationId && run.status === "running" && assistantMsg?.runId === run.runId
      );
      return {
        topicId: `rule-${userMsg.messageId}`,
        title,
        summary,
        status: isRunning ? "open" : assistantMsg ? "done" : "open",
        source: "rule",
        startMessageId: userMsg.messageId,
        endMessageId: assistantMsg?.messageId ?? userMsg.messageId,
        turnCount: 1,
        files: [],
        updatedAt: assistantMsg?.createdAt ?? userMsg.createdAt
      };
    };

    const extractTrailingRuleTopics = (afterMessageId?: string): ConversationDigestTopic[] => {
      let startIndex = 0;
      if (afterMessageId) {
        const idx = msgs.findIndex((item) => item.messageId === afterMessageId);
        if (idx >= 0) startIndex = idx + 1;
      }
      const result: ConversationDigestTopic[] = [];
      for (let i = startIndex; i < msgs.length; i += 1) {
        const msg = msgs[i];
        if (msg.role !== "user") continue;
        const reply = msgs[i + 1]?.role === "assistant" ? msgs[i + 1] : undefined;
        result.push(buildRuleTopic(msg, reply, result.length + 1));
      }
      return result;
    };

    if (conversationId === "conv-css") {
      const seededTopics: ConversationDigestTopic[] = [
        {
          topicId: "topic-demo-css-1",
          title: "底部输入栏安全区适配",
          summary: "明确 env(safe-area-inset-bottom) 预留空间与主按钮呼吸间距",
          status: "done",
          source: "llm",
          startMessageId: "msg-demo-3",
          endMessageId: "msg-demo-4",
          turnCount: 1,
          files: ["app.wxss"],
          updatedAt: isoOffset(baseMs, -15)
        },
        {
          topicId: "topic-demo-css-2",
          title: "深色模式边框与文字对比度校验",
          summary: "对齐 .theme--dark 下的输入栏层次与强调色可读性",
          status: "done",
          source: "llm",
          startMessageId: "msg-demo-3b",
          endMessageId: "msg-demo-4b",
          turnCount: 1,
          files: ["app.wxss", "chat.wxss"],
          updatedAt: isoOffset(baseMs, -13)
        },
        {
          topicId: "topic-demo-css-3",
          title: "半屏弹窗最大高度与滚动隔离",
          summary: "面板限制 max-height: 75vh，列表放入独立 scroll-view 并保留底部安全区",
          status: "done",
          source: "llm",
          startMessageId: "msg-demo-3c",
          endMessageId: "msg-demo-4c",
          turnCount: 2,
          files: ["chat.wxml", "chat.wxss"],
          updatedAt: isoOffset(baseMs, -10)
        },
        {
          topicId: "topic-demo-css-4",
          title: "长历史折叠预览与滚动锚点稳定",
          summary: "历史长消息默认折叠预览，结合 restoreOlderAnchorIfNeeded 保持跨页定位稳定",
          status: "open",
          source: "llm",
          startMessageId: "msg-demo-3d",
          endMessageId: "msg-demo-4d",
          turnCount: 1,
          files: ["chat.ts", "pageViews.ts"],
          updatedAt: isoOffset(baseMs, -8)
        }
      ];
      const topics = [...seededTopics, ...extractTrailingRuleTopics("msg-demo-4d")];
      return {
        conversationId,
        overallSummary: "梳理移动端安全区、深色对比度、半屏抽屉与历史折叠交互",
        source: "llm",
        status: "ready",
        topicCount: topics.length,
        topics,
        updatedAt: topics[topics.length - 1]?.updatedAt ?? fallbackUpdatedAt
      };
    }

    const ruleTopics = extractTrailingRuleTopics();
    return {
      conversationId,
      source: "rule",
      status: "idle",
      topicCount: ruleTopics.length,
      topics: ruleTopics,
      updatedAt: ruleTopics[ruleTopics.length - 1]?.updatedAt ?? fallbackUpdatedAt
    };
  }

  function emitEvent<N extends RemoteEventName>(name: N, data: RemoteEventDataMap[N]): void {
    seq += 1;
    const frame: EventFrame<N> = {
      v: REMOTE_PROTOCOL_VERSION,
      id: nextFrameId(),
      type: "event",
      hostId: DEMO_HOST_ID,
      seq,
      sentAt: isoNow(),
      payload: { name, data }
    };
    currentSocket?.emit(frame);
  }

  function emitSnapshot(): void {
    const frame: SnapshotFrame = {
      v: REMOTE_PROTOCOL_VERSION,
      id: nextFrameId(),
      type: "snapshot",
      hostId: DEMO_HOST_ID,
      seq,
      sentAt: isoNow(),
      payload: buildSnapshotPayload()
    };
    currentSocket?.emit(frame);
  }

  function emitRpcOk<M extends RemoteMethod>(requestId: RemoteId, result: RemoteMethodResultMap[M]): void {
    const frame: RpcResponseFrame = {
      v: REMOTE_PROTOCOL_VERSION,
      id: nextFrameId(),
      type: "rpc.response",
      hostId: DEMO_HOST_ID,
      sentAt: isoNow(),
      payload: {
        requestId,
        ok: true,
        result
      }
    };
    currentSocket?.emit(frame);
  }

  function emitRpcError(
    requestId: RemoteId,
    code: "not_found" | "invalid_request" | "conflict" | "method_not_allowed",
    message: string
  ): void {
    const frame: RpcResponseFrame = {
      v: REMOTE_PROTOCOL_VERSION,
      id: nextFrameId(),
      type: "rpc.response",
      hostId: DEMO_HOST_ID,
      sentAt: isoNow(),
      payload: {
        requestId,
        ok: false,
        error: { code, message, retryable: false }
      }
    };
    currentSocket?.emit(frame);
  }

  function touchConversation(conversationId: RemoteId, at: string): ConversationSummary | null {
    const idx = conversations.findIndex((item) => item.conversationId === conversationId);
    if (idx < 0) return null;
    const updated: ConversationSummary = {
      ...conversations[idx],
      updatedAt: at,
      lastMessageAt: at
    };
    conversations[idx] = updated;
    return updated;
  }

  function startStreamReply(
    conversationId: RemoteId,
    runId: RemoteId,
    chunks: readonly string[],
    alreadyRunning = false
  ): void {
    const messageId: RemoteId = `msg-demo-${msgCounter++}`;
    if (!alreadyRunning) {
      const agentId = conversationAgentMap[conversationId]?.agentId ?? "codebuddy-acp";
      activeRuns = [
        ...activeRuns.filter((item) => item.runId !== runId),
        { runId, conversationId, agentId, status: "running", startedAt: isoNow() }
      ];
      emitEvent("run.started", { runId, conversationId, agentId });
      emitEvent("host.status.changed", buildHostStatus());
    }

    const pending: PendingStream = {
      runId,
      conversationId,
      messageId,
      timers: [],
      accumulated: ""
    };
    pendingStreams.set(runId, pending);

    chunks.forEach((chunk, index) => {
      const handle = schedule(() => {
        if (!pendingStreams.has(runId)) return;
        pending.accumulated += chunk;
        emitEvent("run.stream", {
          runId,
          conversationId,
          index,
          item: {
            kind: "text",
            role: "assistant",
            content: chunk,
            append: true,
            messageId
          }
        });
      }, streamIntervalMs * (index + 1));
      pending.timers.push(handle);
    });

    const finishHandle = schedule(() => {
      if (!pendingStreams.has(runId)) return;
      pendingStreams.delete(runId);
      const finishedAt = isoNow();
      const assistantMessage: MessageSummary = {
        messageId,
        conversationId,
        role: "assistant",
        content: pending.accumulated,
        createdAt: finishedAt,
        runId
      };
      const list = messagesByConversation[conversationId] ?? [];
      list.push(assistantMessage);
      messagesByConversation[conversationId] = list;
      const updated = touchConversation(conversationId, finishedAt);
      activeRuns = activeRuns.filter((item) => item.runId !== runId);
      emitEvent("message.created", assistantMessage);
      emitEvent("run.finished", { runId, conversationId });
      if (updated) {
        emitEvent("conversation.updated", updated);
      }
      emitEvent("host.status.changed", buildHostStatus());
    }, streamIntervalMs * (chunks.length + 1));
    pending.timers.push(finishHandle);
  }

  function handleRpc(frame: RpcRequestFrame): void {
    const { method, params } = frame.payload;
    const reqId = frame.id;
    const idemKey = typeof frame.idempotencyKey === "string" ? `${method}:${frame.idempotencyKey}` : null;
    if (idemKey !== null && idempotencyResults.has(idemKey)) {
      emitRpcOk(reqId, idempotencyResults.get(idemKey) as RemoteMethodResultMap[typeof method]);
      return;
    }

    switch (method) {
      case "sync.snapshot": {
        emitRpcOk(reqId, buildSnapshotPayload());
        return;
      }

      case "host.status": {
        emitRpcOk(reqId, buildHostStatus());
        return;
      }

      case "project.list": {
        emitRpcOk(reqId, { items: [...projects], nextCursor: null });
        return;
      }

      case "agent.list": {
        emitRpcOk(reqId, { items: [...agents], nextCursor: null });
        return;
      }

      case "conversation.list": {
        const projectId = (params as { projectId?: RemoteId }).projectId;
        const items = projectId
          ? conversations.filter((item) => item.projectId === projectId)
          : [...conversations];
        const agentsProjection: Record<RemoteId, AgentPresentation> = {};
        const unreadProjection: Record<RemoteId, ConversationUnreadInfo> = {};
        for (const conv of items) {
          const agent = conversationAgentMap[conv.conversationId];
          if (agent) agentsProjection[conv.conversationId] = agent;
          const unread = unreadMap[conv.conversationId];
          if (unread) unreadProjection[conv.conversationId] = unread;
        }
        emitRpcOk(reqId, {
          items,
          nextCursor: null,
          conversationAgents: agentsProjection,
          unreadConversations: unreadProjection
        });
        return;
      }

      case "conversation.get": {
        const conversationId = (params as { conversationId: RemoteId }).conversationId;
        const found = conversations.find((item) => item.conversationId === conversationId);
        if (!found) {
          emitRpcError(reqId, "not_found", "演示会话不存在");
          return;
        }
        emitRpcOk(reqId, found);
        return;
      }

      case "conversation.models": {
        const conversationId = (params as { conversationId: RemoteId }).conversationId;
        const current = conversationModelMap[conversationId] ?? DEMO_MODELS[0];
        emitRpcOk(reqId, { models: [...DEMO_MODELS], current });
        return;
      }

      case "conversation.digest": {
        const conversationId = (params as { conversationId: RemoteId }).conversationId;
        const conv = conversations.find((item) => item.conversationId === conversationId);
        if (!conv) {
          emitRpcError(reqId, "not_found", "演示会话不存在");
          return;
        }
        emitRpcOk(reqId, buildDemoDigest(conversationId, conv.updatedAt));
        return;
      }

      case "brief.list": {
        ensureDemoBriefsSeeded();
        const rawLimit = (params as { limit?: unknown } | undefined)?.limit;
        const limit =
          typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 30
            ? rawLimit
            : 7;
        const items = Array.from(demoBriefs.values())
          .sort((a, b) => b.localDate.localeCompare(a.localDate))
          .slice(0, limit)
          .map(toDemoBriefListItem);
        emitRpcOk(reqId, { items });
        return;
      }

      case "brief.get": {
        ensureDemoBriefsSeeded();
        const rawDate = (params as { localDate?: unknown } | undefined)?.localDate;
        if (rawDate !== undefined) {
          if (
            typeof rawDate !== "string" ||
            !/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(rawDate)
          ) {
            emitRpcError(reqId, "invalid_request", "日期格式无效");
            return;
          }
          emitRpcOk(reqId, { brief: demoBriefs.get(rawDate) ?? null });
          return;
        }
        const latest = Array.from(demoBriefs.values()).sort((a, b) =>
          b.localDate.localeCompare(a.localDate)
        )[0];
        emitRpcOk(reqId, { brief: latest ?? null });
        return;
      }

      case "brief.generate": {
        ensureDemoBriefsSeeded();
        const p = (params ?? {}) as { localDate?: unknown; force?: unknown };
        if (
          typeof p.localDate !== "string" ||
          !/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(p.localDate)
        ) {
          emitRpcError(reqId, "invalid_request", "日期格式无效");
          return;
        }
        const localDate = p.localDate;
        const force = p.force === true;
        const existing = demoBriefs.get(localDate);
        if (existing?.status === "running") {
          const result: RemoteMethodResultMap["brief.generate"] = { localDate, status: "running" };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          return;
        }
        if (existing && (existing.status === "ready" || existing.status === "empty") && !force) {
          const result: RemoteMethodResultMap["brief.generate"] = {
            localDate,
            status: existing.status
          };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          return;
        }
        demoBriefs.set(localDate, {
          localDate,
          status: "running",
          source: "rule",
          headline: existing?.headline ?? "",
          summary: existing?.summary ?? "",
          items: existing?.items ?? [],
          metrics: existing?.metrics ?? {
            requestCount: 0,
            conversationCount: 0,
            fileCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            agents: []
          },
          updatedAt: isoNow()
        });
        let timerHandle: unknown = null;
        timerHandle = setTimeout(() => {
          activeTimers.delete(timerHandle);
          demoBriefs.set(localDate, buildDemoGeneratedBrief(localDate));
        }, 600);
        activeTimers.add(timerHandle);
        const result: RemoteMethodResultMap["brief.generate"] = { localDate, status: "running" };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        return;
      }

      case "usage.summary": {
        const nowMs = now();
        emitRpcOk(reqId, {
          fetchedAt: isoNow(),
          providers: [
            {
              provider: "codex",
              status: "ok",
              planType: "plus",
              agentIds: ["codebuddy-acp"],
              windows: [
                { windowSeconds: 18_000, leftPercent: 64, resetAt: isoOffset(nowMs, 95) },
                { windowSeconds: 604_800, leftPercent: 18, resetAt: isoOffset(nowMs, 3 * 24 * 60) }
              ],
              resetCredits: { available: 1, total: 2 }
            },
            {
              provider: "antigravity",
              status: "ok",
              agentIds: ["qoder-acp"],
              windows: [
                { group: "Gemini Models", windowSeconds: 18_000, leftPercent: 92.5, resetAt: isoOffset(nowMs, 140) },
                { group: "Claude and GPT models", windowSeconds: 18_000, leftPercent: 40, resetAt: isoOffset(nowMs, 140) }
              ]
            }
          ]
        });
        return;
      }

      case "message.list": {
        const conversationId = (params as { conversationId: RemoteId }).conversationId;
        const items = [...(messagesByConversation[conversationId] ?? [])];
        const agent = conversationAgentMap[conversationId] ?? agentPresentations["codebuddy-acp"];
        const messageAgents: Record<RemoteId, AgentPresentation> = {};
        for (const msg of items) {
          if (msg.role === "assistant") {
            messageAgents[msg.messageId] = agent;
          }
        }
        delete unreadMap[conversationId];
        emitRpcOk(reqId, {
          items,
          nextCursor: null,
          conversationAgent: agent,
          messageAgents
        });
        return;
      }

      case "task.list": {
        emitRpcOk(reqId, { items: [...activeTasks], nextCursor: null });
        return;
      }

      case "conversation.create": {
        const p = params as { projectId: RemoteId; title?: string; agentId?: RemoteId };
        const createdAt = isoNow();
        const conversationId: RemoteId = `conv-demo-${convCounter++}`;
        const project = projects.find((item) => item.projectId === p.projectId);
        const title =
          typeof p.title === "string" && p.title.trim().length > 0
            ? p.title.trim()
            : `${project ? project.name : "示例项目"} 新会话`;
        const summary: ConversationSummary = {
          conversationId,
          projectId: p.projectId,
          title,
          archived: false,
          updatedAt: createdAt
        };
        conversations.unshift(summary);
        conversationAgentMap[conversationId] =
          (p.agentId && agentPresentations[p.agentId]) || agentPresentations["codebuddy-acp"];
        conversationModelMap[conversationId] = DEMO_MODELS[0];
        messagesByConversation[conversationId] = [];
        const result: RemoteMethodResultMap["conversation.create"] = {
          conversationId,
          projectId: p.projectId,
          title,
          createdAt
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("conversation.created", summary);
        return;
      }

      case "conversation.setModel": {
        const p = params as { conversationId: RemoteId; modelId: RemoteId };
        const target = DEMO_MODELS.find((m) => m.modelId === p.modelId);
        if (!target) {
          emitRpcError(reqId, "not_found", "示例模型不可用");
          return;
        }
        conversationModelMap[p.conversationId] = target;
        const result: RemoteMethodResultMap["conversation.setModel"] = {
          conversationId: p.conversationId,
          current: target
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        const updated = touchConversation(p.conversationId, isoNow());
        if (updated) emitEvent("conversation.updated", updated);
        return;
      }

      case "conversation.markRead": {
        const p = params as { conversationId: RemoteId };
        if (!conversations.some((item) => item.conversationId === p.conversationId)) {
          emitRpcError(reqId, "not_found", "演示会话不存在");
          return;
        }
        delete unreadMap[p.conversationId];
        const result: RemoteMethodResultMap["conversation.markRead"] = {
          conversationId: p.conversationId,
          readAt: isoNow()
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        return;
      }

      case "conversation.send": {
        const p = params as { conversationId: RemoteId; content: string; attachmentIds?: RemoteId[] };
        if (!conversations.some((item) => item.conversationId === p.conversationId)) {
          emitRpcError(reqId, "not_found", "演示会话不存在");
          return;
        }
        const resolvedAttachments: MessageAttachment[] = [];
        for (const attId of p.attachmentIds ?? []) {
          const entry = stagedAttachments.get(attId);
          if (!entry) {
            emitRpcError(reqId, "not_found", "演示附件不存在或已过期");
            return;
          }
          resolvedAttachments.push(entry.attachment);
        }
        const sentAt = isoNow();
        const messageId: RemoteId = `msg-demo-${msgCounter++}`;
        const runId: RemoteId = `run-demo-${runCounter++}`;
        const userMessage: MessageSummary = {
          messageId,
          conversationId: p.conversationId,
          role: "user",
          content: p.content,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          createdAt: sentAt
        };
        const list = messagesByConversation[p.conversationId] ?? [];
        list.push(userMessage);
        messagesByConversation[p.conversationId] = list;
        delete unreadMap[p.conversationId];
        const updated = touchConversation(p.conversationId, sentAt);
        const result: RemoteMethodResultMap["conversation.send"] = {
          conversationId: p.conversationId,
          messageId,
          runId
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("message.created", userMessage);
        if (updated) emitEvent("conversation.updated", updated);
        startStreamReply(p.conversationId, runId, buildDemoReplyChunks(p.content, resolvedAttachments));
        return;
      }

      case "run.stop": {
        const p = params as { runId: RemoteId };
        const running = activeRuns.find((item) => item.runId === p.runId);
        const pending = pendingStreams.get(p.runId);
        if (pending) {
          for (const handle of pending.timers) {
            clearScheduled(handle);
          }
          pendingStreams.delete(p.runId);
          if (pending.accumulated.trim().length > 0) {
            const partial: MessageSummary = {
              messageId: pending.messageId,
              conversationId: pending.conversationId,
              role: "assistant",
              content: `${pending.accumulated}\n\n（已由手机端停止继续生成）`,
              createdAt: isoNow(),
              runId: p.runId
            };
            const list = messagesByConversation[pending.conversationId] ?? [];
            list.push(partial);
            messagesByConversation[pending.conversationId] = list;
            emitEvent("message.created", partial);
          }
        }
        const conversationId = running?.conversationId ?? pending?.conversationId ?? "conv-build";
        activeRuns = activeRuns.filter((item) => item.runId !== p.runId);
        pendingDecisions = pendingDecisions.filter((item) => item.runId !== p.runId);
        const result: RemoteMethodResultMap["run.stop"] = {
          runId: p.runId,
          status: "stopped"
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("run.stopped", { runId: p.runId, conversationId });
        emitEvent("host.status.changed", buildHostStatus());
        return;
      }

      case "permission.respond":
      case "authentication.respond": {
        const p = params as { decisionId: RemoteId; allow: boolean };
        const decision = pendingDecisions.find((item) => item.decisionId === p.decisionId);
        if (!decision) {
          emitRpcError(reqId, "conflict", "该审批已处理");
          return;
        }
        pendingDecisions = pendingDecisions.filter((item) => item.decisionId !== p.decisionId);
        const result = { decisionId: p.decisionId, resolved: true as const };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent(
          method === "permission.respond" ? "permission.resolved" : "authentication.resolved",
          { decisionId: p.decisionId, allow: p.allow }
        );
        emitEvent("host.status.changed", buildHostStatus());
        const chunks = p.allow
          ? [
              "已收到授权，正在演示工作区执行 `npm run test`…\n\n",
              "✅ 全部 48 项测试通过（0 失败），构建产物校验完成。"
            ]
          : ["已按你的选择拒绝执行 `npm run test`，工作区保持原样未做变更。"];
        const stillRunning = activeRuns.some((item) => item.runId === decision.runId);
        if (stillRunning) {
          startStreamReply(decision.conversationId, decision.runId, chunks, true);
        }
        return;
      }

      case "butler.overview": {
        emitRpcOk(reqId, {
          available: true,
          defaultConversationId: conversations.find((c) => conversationAgentMap[c.conversationId]?.agentId === "cli-butlerbuddy")?.conversationId ?? "conv-butler",
          agentId: "cli-butlerbuddy",
          agentName: "ButlerBuddy",
          runtime: { key: demoRuntimeKey, options: demoRuntimeOptions },
          inboxSummary: computeDemoButlerInboxSummary(),
          inboxItems: [...demoButlerInbox],
          dispatches: [...demoButlerDispatches],
          memories: [...demoButlerMemories],
          proactiveSettings: { ...demoButlerSettings },
          updatedAt: isoNow()
        });
        return;
      }

      case "butler.inbox.list": {
        const p = (params ?? {}) as { status?: string; limit?: number };
        const filtered = p.status && p.status !== "all"
          ? demoButlerInbox.filter((item) => item.status === p.status)
          : demoButlerInbox;
        const limit = typeof p.limit === "number" && Number.isInteger(p.limit) && p.limit >= 1 ? p.limit : 50;
        emitRpcOk(reqId, {
          items: filtered.slice(0, limit),
          summary: computeDemoButlerInboxSummary()
        });
        return;
      }

      case "butler.dispatch.list": {
        const p = (params ?? {}) as { status?: string; limit?: number };
        const filtered = p.status && p.status !== "all"
          ? demoButlerDispatches.filter((item) => item.status === p.status)
          : demoButlerDispatches;
        const limit = typeof p.limit === "number" && Number.isInteger(p.limit) && p.limit >= 1 ? p.limit : 50;
        emitRpcOk(reqId, { items: filtered.slice(0, limit) });
        return;
      }

      case "butler.worktree.inspect": {
        const p = (params ?? {}) as { dispatchId?: RemoteId };
        const detail = p.dispatchId ? demoWorktreeDetails.get(p.dispatchId) : undefined;
        if (!detail) {
          emitRpcError(reqId, "not_found", "未找到该任务的 Worktree 工作区");
          return;
        }
        emitRpcOk(reqId, { ...detail });
        return;
      }

      case "butler.memory.list": {
        const p = (params ?? {}) as { category?: RemoteButlerMemoryCategory; limit?: number };
        const filtered = p.category
          ? demoButlerMemories.filter((item) => item.category === p.category)
          : demoButlerMemories;
        const limit = typeof p.limit === "number" && Number.isInteger(p.limit) && p.limit >= 1 ? p.limit : 80;
        emitRpcOk(reqId, { items: filtered.slice(0, limit) });
        return;
      }

      case "butler.session.ensure": {
        const p = (params ?? {}) as { createNew?: boolean };
        const existing = p.createNew === true
          ? undefined
          : conversations.find((c) => conversationAgentMap[c.conversationId]?.agentId === "cli-butlerbuddy");
        if (existing) {
          const result: RemoteMethodResultMap["butler.session.ensure"] = {
            conversationId: existing.conversationId,
            title: existing.title,
            created: false,
            agentId: "cli-butlerbuddy"
          };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          return;
        }
        const createdAt = isoNow();
        const conversationId: RemoteId = `conv-butler-${convCounter++}`;
        const summary: ConversationSummary = {
          conversationId,
          title: "ButlerBuddy · 新管家对话",
          archived: false,
          updatedAt: createdAt
        };
        conversations.unshift(summary);
        conversationAgentMap[conversationId] = {
          agentId: "cli-butlerbuddy",
          name: "ButlerBuddy",
          iconKey: "bilibili"
        };
        conversationModelMap[conversationId] = DEMO_MODELS[0];
        messagesByConversation[conversationId] = [
          {
            messageId: `msg-demo-${msgCounter++}`,
            conversationId,
            role: "assistant",
            content: "你好，我是 ButlerBuddy。需要安排后台任务或总结进展随时告诉我。",
            createdAt
          }
        ];
        const result: RemoteMethodResultMap["butler.session.ensure"] = {
          conversationId,
          title: summary.title,
          created: true,
          agentId: "cli-butlerbuddy"
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("conversation.created", summary);
        return;
      }

      case "butler.inbox.resolve": {
        const p = (params ?? {}) as { id?: RemoteId; action: string; executeAction?: boolean; note?: string };
        const nowIso = isoNow();
        if (p.action === "mark_all_read") {
          let markedCount = 0;
          for (let i = 0; i < demoButlerInbox.length; i += 1) {
            if (!demoButlerInbox[i].readAt) {
              demoButlerInbox[i] = { ...demoButlerInbox[i], readAt: nowIso };
              markedCount += 1;
            }
          }
          const result: RemoteMethodResultMap["butler.inbox.resolve"] = {
            item: null,
            markedCount
          };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          emitButlerUpdated("inbox");
          return;
        }
        const idx = demoButlerInbox.findIndex((item) => item.id === p.id);
        if (idx < 0) {
          emitRpcError(reqId, "not_found", "未找到对应收件箱事项");
          return;
        }
        const current = demoButlerInbox[idx];
        const nextItem: RemoteButlerInboxItem = {
          ...current,
          readAt: current.readAt ?? nowIso,
          updatedAt: nowIso,
          ...(p.action === "approve"
            ? { status: "approved" as const, resolvedAt: nowIso }
            : p.action === "dismiss"
              ? { status: "dismissed" as const, resolvedAt: nowIso }
              : {}),
          ...(p.note ? { resolutionNote: p.note } : {})
        };
        demoButlerInbox[idx] = nextItem;
        const executed = p.action === "approve" && p.executeAction === true && Boolean(current.proposedAction);
        const result: RemoteMethodResultMap["butler.inbox.resolve"] = {
          item: nextItem,
          ...(executed
            ? {
                executed: true,
                executionMessage: "已批准并开始在演示工作区后台复核（耗时约数秒）",
                ...(current.proposedAction?.conversationId ? { targetConversationId: current.proposedAction.conversationId } : {})
              }
            : {})
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("inbox");
        return;
      }

      case "butler.dispatch.cancel": {
        const p = (params ?? {}) as { dispatchId: RemoteId };
        const idx = demoButlerDispatches.findIndex((item) => item.dispatchId === p.dispatchId);
        if (idx < 0) {
          emitRpcError(reqId, "not_found", "未找到后台派单");
          return;
        }
        const current = demoButlerDispatches[idx];
        if (current.status !== "running") {
          const result: RemoteMethodResultMap["butler.dispatch.cancel"] = {
            ok: false,
            dispatch: current,
            message: "该后台任务已结束，无需取消"
          };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          return;
        }
        const updated: RemoteButlerDispatchedTask = {
          ...current,
          status: "cancelled",
          endedAt: isoNow()
        };
        demoButlerDispatches[idx] = updated;
        const result: RemoteMethodResultMap["butler.dispatch.cancel"] = {
          ok: true,
          dispatch: updated,
          message: "已在演示主机停止该后台任务"
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("dispatch");
        return;
      }

      case "butler.worktree.apply": {
        const p = (params ?? {}) as { dispatchId: RemoteId; cleanup?: boolean };
        const idx = demoButlerDispatches.findIndex((item) => item.dispatchId === p.dispatchId);
        const detail = demoWorktreeDetails.get(p.dispatchId);
        if (idx < 0 || !detail) {
          emitRpcError(reqId, "not_found", "未找到对应 Worktree");
          return;
        }
        if (detail.worktreeStatus !== "active") {
          emitRpcError(reqId, "conflict", "该 Worktree 改动已合并或已清理");
          return;
        }
        const cleanedUp = p.cleanup === true;
        const nextStatus = cleanedUp ? ("cleaned" as const) : ("applied" as const);
        demoButlerDispatches[idx] = { ...demoButlerDispatches[idx], worktreeStatus: nextStatus };
        demoWorktreeDetails.set(p.dispatchId, {
          ...detail,
          exists: !cleanedUp,
          worktreeStatus: nextStatus
        });
        const appliedFiles = detail.changedFiles.map((f) => f.path);
        const result: RemoteMethodResultMap["butler.worktree.apply"] = {
          ok: true,
          dispatchId: p.dispatchId,
          appliedFiles,
          cleanedUp,
          worktreeStatus: nextStatus,
          message: cleanedUp ? "已应用改动到主工作区并清理 Worktree" : "已应用改动到主工作区"
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("dispatch");
        return;
      }

      case "butler.worktree.cleanup": {
        const p = (params ?? {}) as { dispatchId: RemoteId };
        const idx = demoButlerDispatches.findIndex((item) => item.dispatchId === p.dispatchId);
        const detail = demoWorktreeDetails.get(p.dispatchId);
        if (idx < 0 || !detail) {
          emitRpcError(reqId, "not_found", "未找到对应 Worktree");
          return;
        }
        demoButlerDispatches[idx] = { ...demoButlerDispatches[idx], worktreeStatus: "cleaned" };
        demoWorktreeDetails.set(p.dispatchId, {
          ...detail,
          exists: false,
          worktreeStatus: "cleaned"
        });
        const result: RemoteMethodResultMap["butler.worktree.cleanup"] = {
          ok: true,
          dispatchId: p.dispatchId,
          removed: true,
          worktreeStatus: "cleaned"
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("dispatch");
        return;
      }

      case "butler.memory.upsert": {
        const p = (params ?? {}) as {
          id?: RemoteId;
          category?: RemoteButlerMemoryCategory;
          title: string;
          content: string;
          pinned?: boolean;
          enabled?: boolean;
        };
        const nowIso = isoNow();
        let saved: RemoteButlerMemoryItem;
        if (p.id) {
          const idx = demoButlerMemories.findIndex((item) => item.id === p.id);
          if (idx < 0) {
            emitRpcError(reqId, "not_found", "未找到要更新的记忆");
            return;
          }
          saved = {
            ...demoButlerMemories[idx],
            ...(p.category ? { category: p.category } : {}),
            title: p.title,
            content: p.content,
            ...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
            ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
            updatedAt: nowIso
          };
          demoButlerMemories[idx] = saved;
        } else {
          saved = {
            id: `mem-demo-${butlerMemCounter++}`,
            category: p.category ?? "fact",
            title: p.title,
            content: p.content,
            source: "manual",
            pinned: p.pinned === true,
            enabled: p.enabled !== false,
            createdAt: nowIso,
            updatedAt: nowIso
          };
          demoButlerMemories.unshift(saved);
        }
        const result: RemoteMethodResultMap["butler.memory.upsert"] = { item: saved };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("memory");
        return;
      }

      case "butler.memory.delete": {
        const p = (params ?? {}) as { id: RemoteId };
        const idx = demoButlerMemories.findIndex((item) => item.id === p.id);
        const deleted = idx >= 0;
        if (deleted) {
          demoButlerMemories.splice(idx, 1);
        }
        const result: RemoteMethodResultMap["butler.memory.delete"] = {
          id: p.id,
          deleted
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        if (deleted) emitButlerUpdated("memory");
        return;
      }

      case "butler.settings.set": {
        const p = (params ?? {}) as {
          runtimeKey?: RemoteId;
          replyMode?: RemoteButlerProactiveReplyMode;
          quietHoursEnabled?: boolean;
          quietHoursStart?: string;
          quietHoursEnd?: string;
        };
        if (p.runtimeKey !== undefined) {
          if (!demoRuntimeOptions.some(({ key }) => key === p.runtimeKey)) {
            emitRpcError(reqId, "invalid_request", "演示 Agent 不可用");
            return;
          }
          demoRuntimeKey = p.runtimeKey;
        }
        demoButlerSettings = {
          replyMode: p.replyMode ?? demoButlerSettings.replyMode,
          quietHoursEnabled: p.quietHoursEnabled ?? demoButlerSettings.quietHoursEnabled,
          quietHoursStart: p.quietHoursStart ?? demoButlerSettings.quietHoursStart,
          quietHoursEnd: p.quietHoursEnd ?? demoButlerSettings.quietHoursEnd
        };
        const result: RemoteMethodResultMap["butler.settings.set"] = {
          ...(p.runtimeKey !== undefined ? { runtimeKey: demoRuntimeKey } : {}),
          settings: { ...demoButlerSettings }
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitButlerUpdated("settings");
        return;
      }

      case "scheduledSend.list": {
        const p = (params ?? {}) as { conversationId?: RemoteId };
        const items = p.conversationId
          ? (demoScheduledSends.has(p.conversationId) ? [demoScheduledSends.get(p.conversationId)!] : [])
          : [...demoScheduledSends.values()];
        emitRpcOk(reqId, { items, serverTime: isoNow() });
        return;
      }

      case "scheduledSend.set": {
        const p = params as {
          conversationId: RemoteId;
          content: string;
          attachmentIds?: RemoteId[];
          triggerKind: RemoteScheduledSendTriggerKind;
          fireAt?: string;
          delayMs?: number;
        };
        if (!conversations.some((item) => item.conversationId === p.conversationId)) {
          emitRpcError(reqId, "not_found", "演示会话不存在");
          return;
        }
        const resolvedAttachments: MessageAttachment[] = [];
        for (const attId of p.attachmentIds ?? []) {
          const entry = stagedAttachments.get(attId);
          if (!entry) {
            emitRpcError(reqId, "not_found", "演示附件不存在或已过期");
            return;
          }
          resolvedAttachments.push(entry.attachment);
        }
        const nowMs = now();
        const fireAtMs = typeof p.delayMs === "number" ? nowMs + p.delayMs : Date.parse(p.fireAt ?? "");
        if (!Number.isFinite(fireAtMs) || fireAtMs <= nowMs) {
          emitRpcError(reqId, "invalid_request", "定时时间必须晚于当前时间");
          return;
        }
        const existingTimer = demoScheduledTimers.get(p.conversationId);
        if (existingTimer !== undefined) {
          scheduler.clearTimeout(existingTimer);
          demoScheduledTimers.delete(p.conversationId);
        }
        const stamp = new Date(nowMs).toISOString();
        const item: RemoteScheduledSendItem = {
          taskId: `sched-demo-${schedTaskCounter++}`,
          conversationId: p.conversationId,
          content: p.content,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          triggerKind: p.triggerKind,
          fireAt: new Date(fireAtMs).toISOString(),
          status: "pending",
          createdAt: stamp,
          updatedAt: stamp
        };
        demoScheduledSends.set(p.conversationId, item);
        const delayMs = Math.max(200, Math.min(fireAtMs - nowMs, 2_147_000_000));
        const timerHandle = schedule(() => {
          demoScheduledTimers.delete(p.conversationId);
          const current = demoScheduledSends.get(p.conversationId);
          if (!current || current.taskId !== item.taskId) return;
          demoScheduledSends.delete(p.conversationId);
          const sentAt = isoNow();
          const messageId: RemoteId = `msg-demo-${msgCounter++}`;
          const runId: RemoteId = `run-demo-${runCounter++}`;
          const userMessage: MessageSummary = {
            messageId,
            conversationId: p.conversationId,
            role: "user",
            content: current.content,
            ...(current.attachments?.length ? { attachments: current.attachments } : {}),
            createdAt: sentAt
          };
          const list = messagesByConversation[p.conversationId] ?? [];
          list.push(userMessage);
          messagesByConversation[p.conversationId] = list;
          const updated = touchConversation(p.conversationId, sentAt);
          emitEvent("scheduledSend.updated", { conversationId: p.conversationId, updatedAt: sentAt });
          emitEvent("message.created", userMessage);
          if (updated) emitEvent("conversation.updated", updated);
          startStreamReply(p.conversationId, runId, buildDemoReplyChunks(current.content, current.attachments ?? []));
        }, delayMs);
        demoScheduledTimers.set(p.conversationId, timerHandle);
        const result: RemoteMethodResultMap["scheduledSend.set"] = { item, serverTime: stamp };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("scheduledSend.updated", { conversationId: p.conversationId, item, updatedAt: stamp });
        return;
      }

      case "scheduledSend.cancel": {
        const p = params as { conversationId: RemoteId; taskId?: RemoteId };
        const existing = demoScheduledSends.get(p.conversationId);
        if (!existing || (p.taskId && existing.taskId !== p.taskId)) {
          const result: RemoteMethodResultMap["scheduledSend.cancel"] = {
            conversationId: p.conversationId,
            cancelled: false
          };
          if (idemKey !== null) idempotencyResults.set(idemKey, result);
          emitRpcOk(reqId, result);
          return;
        }
        const timer = demoScheduledTimers.get(p.conversationId);
        if (timer !== undefined) {
          scheduler.clearTimeout(timer);
          demoScheduledTimers.delete(p.conversationId);
        }
        demoScheduledSends.delete(p.conversationId);
        const result: RemoteMethodResultMap["scheduledSend.cancel"] = {
          conversationId: p.conversationId,
          cancelled: true,
          taskId: existing.taskId
        };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("scheduledSend.updated", { conversationId: p.conversationId, updatedAt: isoNow() });
        return;
      }

      case "scheduledSend.sendNow": {
        const p = params as { conversationId: RemoteId; taskId?: RemoteId };
        const existing = demoScheduledSends.get(p.conversationId);
        if (!existing || (p.taskId && existing.taskId !== p.taskId)) {
          emitRpcError(reqId, "not_found", "未找到对应的定时消息");
          return;
        }
        const timer = demoScheduledTimers.get(p.conversationId);
        if (timer !== undefined) {
          scheduler.clearTimeout(timer);
          demoScheduledTimers.delete(p.conversationId);
        }
        demoScheduledSends.delete(p.conversationId);
        const sentAt = isoNow();
        const messageId: RemoteId = `msg-demo-${msgCounter++}`;
        const runId: RemoteId = `run-demo-${runCounter++}`;
        const userMessage: MessageSummary = {
          messageId,
          conversationId: p.conversationId,
          role: "user",
          content: existing.content,
          ...(existing.attachments?.length ? { attachments: existing.attachments } : {}),
          createdAt: sentAt
        };
        const list = messagesByConversation[p.conversationId] ?? [];
        list.push(userMessage);
        messagesByConversation[p.conversationId] = list;
        const updated = touchConversation(p.conversationId, sentAt);
        const result: RemoteMethodResultMap["scheduledSend.sendNow"] = { item: null, triggered: true };
        if (idemKey !== null) idempotencyResults.set(idemKey, result);
        emitRpcOk(reqId, result);
        emitEvent("scheduledSend.updated", { conversationId: p.conversationId, updatedAt: sentAt });
        emitEvent("message.created", userMessage);
        if (updated) emitEvent("conversation.updated", updated);
        startStreamReply(p.conversationId, runId, buildDemoReplyChunks(existing.content, existing.attachments ?? []));
        return;
      }

      default: {
        emitRpcError(reqId, "method_not_allowed", `演示模式暂不支持方法 ${method}`);
      }
    }
  }

  return {
    hostId: DEMO_HOST_ID,

    stageAttachment(file: PickedLocalFile): MessageAttachment {
      const attachmentId: RemoteId = `att-demo-${attCounter++}`;
      const attachment: MessageAttachment = {
        attachmentId,
        kind: kindFromFileName(file.name),
        name: file.name.trim() || attachmentId,
        mimeType: file.mimeType?.trim() || mimeFromFileName(file.name),
        size: Math.max(0, Math.floor(file.size))
      };
      stagedAttachments.set(attachmentId, { attachment, path: file.path });
      return attachment;
    },

    attachmentPath(attachmentId: RemoteId): string | null {
      return stagedAttachments.get(attachmentId)?.path ?? null;
    },

    createSocket(_url: string): SocketTaskLike {
      let openHandler: (() => void) | null = null;
      let messageHandler: ((event: SocketMessageEvent) => void) | null = null;
      let closeHandler: ((event: SocketCloseEvent) => void) | null = null;
      let errorHandler: ((event: SocketErrorEvent) => void) | null = null;
      let closed = false;

      const live: LiveSocket = {
        emit(frame) {
          if (closed || disposed) return;
          const serialized = JSON.stringify(frame);
          schedule(() => {
            if (!closed && !disposed) {
              messageHandler?.({ data: serialized });
            }
          }, 0);
        }
      };

      currentSocket = live;
      schedule(() => {
        if (!closed && !disposed) {
          openHandler?.();
        }
      }, 0);

      return {
        send(data: string) {
          if (closed || disposed) {
            errorHandler?.({ errMsg: "demo socket closed" });
            return;
          }
          let parsed: RemoteFrame;
          try {
            parsed = JSON.parse(data) as RemoteFrame;
          } catch {
            return;
          }
          schedule(() => {
            if (closed || disposed) return;
            if (parsed.type === "admin.auth") {
              const authOk: AuthOkFrame = {
                v: REMOTE_PROTOCOL_VERSION,
                id: nextFrameId(),
                type: "auth.ok",
                sentAt: isoNow(),
                payload: {
                  connectionId: "demo-conn-1",
                  role: "admin",
                  serverTime: isoNow(),
                  limits: DEMO_LIMITS
                }
              };
              live.emit(authOk);
              return;
            }
            if (parsed.type === "ping") {
              const pong: PongFrame = {
                v: REMOTE_PROTOCOL_VERSION,
                id: nextFrameId(),
                type: "pong",
                sentAt: isoNow(),
                payload: {
                  nonce: parsed.payload.nonce,
                  serverTime: isoNow()
                }
              };
              live.emit(pong);
              return;
            }
            if (parsed.type === "resume") {
              emitSnapshot();
              return;
            }
            if (parsed.type === "rpc.request") {
              handleRpc(parsed);
            }
          }, 0);
        },

        close(code?: number, reason?: string) {
          if (closed) return;
          closed = true;
          if (currentSocket === live) {
            currentSocket = null;
          }
          const finalCode = code ?? 1000;
          const finalReason = reason ?? "demo closed";
          schedule(() => {
            closeHandler?.({ code: finalCode, reason: finalReason });
          }, 0);
        },

        onOpen(cb) {
          openHandler = cb;
        },

        onMessage(cb) {
          messageHandler = cb;
        },

        onClose(cb) {
          closeHandler = cb;
        },

        onError(cb) {
          errorHandler = cb;
        }
      };
    },

    dispose() {
      disposed = true;
      currentSocket = null;
      for (const handle of [...activeTimers]) {
        scheduler.clearTimeout(handle);
      }
      activeTimers.clear();
      pendingStreams.clear();
      for (const handle of demoScheduledTimers.values()) {
        scheduler.clearTimeout(handle);
      }
      demoScheduledTimers.clear();
      demoScheduledSends.clear();
      stagedAttachments.clear();
    }
  };
}

export function createDemoAttachmentClient(api: WechatApi, host: DemoSandboxHost): AttachmentClient {
  const listeners = new Set<() => void>();
  return {
    async upload({ file }) {
      if (file.mimeType?.startsWith("video/")) {
        return { ok: false, code: "invalid_request", message: "暂不支持视频文件，请选择图片或文档" };
      }
      if (!file.path || file.size > MAX_ATTACHMENT_BYTES) {
        return { ok: false, code: "invalid_request", message: "单个文件不能超过 5 MB" };
      }
      const attachment = host.stageAttachment(file);
      return { ok: true, attachment };
    },
    mediaUrl(_hostId, attachmentId) {
      return host.attachmentPath(attachmentId) ?? "";
    },
    imageSrc(_hostId, attachmentId) {
      return { src: host.attachmentPath(attachmentId) ?? "", failed: false };
    },
    ensureTickets() {},
    ensureImagePreviews() {},
    retryImagePreview() {},
    invalidateImagePreview() {},
    async downloadToTempFile(_hostId, attachment) {
      const localPath = host.attachmentPath(attachment.attachmentId);
      if (!localPath) {
        return { ok: false, message: "演示模式暂不支持下载示例附件，请连接真实电脑体验" };
      }
      return { ok: true, tempFilePath: localPath };
    },
    async openAttachment(hostId, attachment) {
      const pathRes = await this.downloadToTempFile(hostId, attachment);
      if (!pathRes.ok) return pathRes;
      if (typeof api.openDocument === "function") {
        const ext = attachment.name.split(".").pop()?.toLowerCase();
        if (ext && ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx"].includes(ext)) {
          await api.openDocument({ filePath: pathRes.tempFilePath, fileType: ext, showMenu: true });
          return { ok: true };
        }
      }
      if (typeof api.shareFileMessage === "function") {
        await api.shareFileMessage({ filePath: pathRes.tempFilePath, fileName: attachment.name });
        return { ok: true };
      }
      return { ok: false, message: "当前微信环境暂不支持打开此类文件" };
    },
    async forwardAttachment(hostId, attachment) {
      const pathRes = await this.downloadToTempFile(hostId, attachment);
      if (!pathRes.ok) return pathRes;
      if (typeof api.shareFileMessage === "function") {
        await api.shareFileMessage({ filePath: pathRes.tempFilePath, fileName: attachment.name });
        return { ok: true };
      }
      return { ok: false, message: "当前微信基础库版本暂不支持转发文件" };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear() {
      listeners.clear();
    }
  };
}
