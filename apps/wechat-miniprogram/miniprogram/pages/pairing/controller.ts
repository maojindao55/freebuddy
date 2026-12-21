/**
 * Pairing page controller (route `pages/pairing/pairing`).
 *
 * Remote pairing payloads must pass the shared protocol parser. A separate
 * login-only link can open this same registered WeChat route. It requires
 * explicit confirmation, cannot select a host and never invokes pairing.
 * The Relay origin always comes from the environment table. Full credentials
 * are held in memory only, never in the view, storage or error text.
 */

import type { ResolvedEnvironment } from "../../config/runtimeConfig";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { WechatApi } from "../../platform/wechatApi";
import {
  OFFICIAL_PAIRING_QR_PREFIX,
  parsePairingClaimRequest,
  parsePairingQrPayload,
  type AvatarModerationStatus,
  type PairingClaimResponse,
  type PairingPreviewResponse,
  type RemoteId
} from "../../protocol/index";
import {
  createPairingClient,
  type PairingClient,
  type PairingFailure,
  type PairingFailureKind
} from "../../services/pairingClient";
import {
  fetchProfileWithAuth,
  saveProfileWithAuth,
  type ProfileClient
} from "../../services/profileClient";
import { ROUTES } from "../../services/pageViews";
import type { Tone } from "../../utils/view";

/** A valid payload is < 300 chars; anything far beyond it is not a pairing QR. */
export const MAX_PAIRING_QR_CHARS = 512;

export type PairingStage = "idle" | "ready" | "claiming" | "claimed" | "error";

export interface PairingPageData {
  readonly stage: PairingStage;
  readonly title: string;
  readonly message: string;
  readonly tone: Tone;
  /** The pairing identifier (non-secret). Never the secret. */
  readonly pairingId: string;
  readonly hasCandidate: boolean;
  readonly checkingComputer: boolean;
  readonly computerName: string;
  readonly hostId: string;
  readonly hostDisplayName: string;
  readonly hasClaimedHost: boolean;
  readonly canScan: boolean;
  readonly canSubmit: boolean;
  readonly canClaim: boolean;
  readonly canRetry: boolean;
  readonly canEnterHost: boolean;
  readonly hasCredential: boolean;
  readonly credentialMessage: string;
  /** Configured Relay base URL, shown so the operator can see the QR did not change it. */
  readonly relayBaseUrl: string;
  readonly expiryHint: string;
  readonly secretHint: string;
  readonly claimLabel: string;
  /** True once there is something to clear (candidate, result or error). */
  readonly showReset: boolean;
  /** True when a scanned QR candidate is waiting in memory for login confirmation. */
  readonly hasPendingScan: boolean;
  /** Only the short visual check is published, never the scan credential. */
  readonly desktopLoginCheck: string;
  readonly desktopLoginDone: boolean;
  readonly loginInFlight: boolean;
  readonly loginError: string;
  readonly profileEnabled: boolean;
  readonly profileLoaded: boolean;
  readonly profileNickname: string;
  readonly profileAvatarUrl: string;
  readonly profileAvatarStatus: AvatarModerationStatus | "";
  readonly profileSaving: boolean;
  readonly profileError: string;
  readonly showProfileOnboarding: boolean;
}

/** The minimum credential surface this page needs. `AuthSession` satisfies it. */
export interface PairingAuthSource {
  getAccessToken(): string | null;
  subscribe(listener: () => void): () => void;
  getState?(): { readonly mode: string; readonly refreshExpired?: boolean };
  needsRefresh?(): boolean;
  refreshNow?(): Promise<boolean>;
  handleAuthRejected?(code: "unauthorized" | "forbidden"): Promise<boolean>;
  loginWithWeChat?(): Promise<{ readonly ok: boolean; readonly message: string }>;
}

/** The minimum host-selection surface. `AdminConnection` satisfies it. */
export interface PairingHostTarget {
  setHostId(hostId: RemoteId | null): unknown;
  getHostId(): RemoteId | null;
  connect(reason: string): void;
  noteHostJustPaired?(hostId: RemoteId): void;
}

export interface PairingControllerOptions {
  readonly api: Pick<WechatApi, "request" | "scanCode"> & Partial<Pick<WechatApi, "login">>;
  readonly environment: ResolvedEnvironment;
  readonly auth: PairingAuthSource;
  readonly connection: PairingHostTarget;
  readonly runtime: PageRuntime;
  readonly setData: (data: PairingPageData) => void;
  /** Test seam; production always builds the client from the environment table. */
  readonly client?: PairingClient;
  /** Optional profile client; omitted in isolated unit tests that assert pairing HTTP counts. */
  readonly profileClient?: ProfileClient;
}

export interface PairingProfileDraft {
  readonly nickname?: string;
  readonly avatarDataUrl?: string;
  readonly clearAvatar?: boolean;
  readonly error?: string;
}

export interface PairingController {
  start(): void;
  stop(): void;
  render(): void;
  /** Opens the WeChat scanner and admits the result through the QR parser. */
  scan(): Promise<void>;
  /** For a pasted QR payload (or a scan result a test supplies directly). */
  submitPayload(raw: string): boolean;
  /** Manual path: pairing id + high-entropy secret. */
  submitManual(pairingId: string, secret: string): boolean;
  /** Logs in with WeChat in place when possible, preserving a scanned QR candidate. */
  loginAndContinue(): Promise<void>;
  confirmDesktopLogin(): Promise<void>;
  /** Updates optional avatar/nickname draft shown during post-claim profile onboarding. */
  setProfileDraft(draft: PairingProfileDraft): void;
  /** Saves profile onboarding changes (if valid) and enters the claimed host. */
  saveProfileAndEnter(submittedNickname?: string): Promise<void>;
  /** Dismisses optional profile onboarding without saving changes. */
  skipProfileOnboarding(): void;
  claim(): Promise<void>;
  retry(): Promise<void>;
  enterHost(): void;
  reset(): boolean;
  /** Clears every in-memory pairing value and unsubscribes. */
  dispose(): void;
  getState(): PairingPageData;
}

interface Candidate {
  readonly pairingId: string;
  readonly secret: string;
}

const TERMINAL_FAILURES: ReadonlySet<PairingFailureKind> = new Set<PairingFailureKind>([
  "expired",
  "already_claimed",
  "not_found",
  "non_admin",
  "invalid_request",
  "unsupported_version"
]);

const QR_INVALID_MESSAGE = "请扫描 FreeBuddy 电脑上显示的二维码。";
const MANUAL_INVALID_MESSAGE = "连接编号或连接密钥无效，请核对电脑上显示的信息。";
const QR_TOO_LONG_MESSAGE = "扫码内容过长，不是有效的配对二维码。";
const SCAN_FAILED_MESSAGE = "无法完成扫码，请改用下方手动输入。";

function toneForFailure(failure: PairingFailure): Tone {
  return failure.kind === "network" || failure.kind === "rate_limited" ? "warn" : "error";
}

export function createPairingController(options: PairingControllerOptions): PairingController {
  const { auth, connection, runtime } = options;
  const client = options.client ?? createPairingClient({ api: options.api, environment: options.environment });

  let started = false;
  let disposed = false;
  let scanning = false;
  let claimInFlight = false;
  let previewRequest: Promise<void> | null = null;
  let preview: PairingPreviewResponse | null = null;
  let enteredHost = false;
  let stage: PairingStage = "idle";
  let candidate: Candidate | null = null;
  let desktopScan = "";
  let desktopLoginDone = false;
  let claimedHost: PairingClaimResponse | null = null;
  let failure: PairingFailure | null = null;
  let transientMessage = "";
  let transientTone: Tone = "neutral";
  let unsubscribeAuth: (() => void) | null = null;
  let loginInFlight = false;
  let loginError = "";
  let profileLoaded = false;
  let profileLoadOk = false;
  let profileNickname = "";
  let profileAvatarUrl = "";
  let profileAvatarStatus: AvatarModerationStatus | "" = "";
  let savedNickname = "";
  let savedAvatarUrl = "";
  let profileDirty = false;
  let profileSaving = false;
  let profileError = "";
  let profileOnboardingActive = false;
  let profileLoadPromise: Promise<void> | null = null;

  function hasSavedProfile(): boolean {
    return (
      savedNickname.trim().length > 0 ||
      savedAvatarUrl.length > 0 ||
      profileAvatarStatus === "pending"
    );
  }

  function isWechatMode(): boolean {
    return auth.getState ? auth.getState().mode === "wechat" : true;
  }

  function hasCredential(): boolean {
    if (!isWechatMode()) {
      return false;
    }
    const token = auth.getAccessToken();
    return (typeof token === "string" && token.length > 0) || auth.needsRefresh?.() === true;
  }

  function messageFor(): { readonly title: string; readonly message: string; readonly tone: Tone } {
    if (stage === "claimed" && claimedHost !== null) {
      return {
        title: "电脑已连接",
        message: `已绑定「${claimedHost.displayName}」。`,
        tone: "ok"
      };
    }
    if (stage === "claiming") {
      return { title: "正在连接电脑", message: "", tone: "neutral" };
    }
    if (stage === "error") {
      return { title: "暂时无法连接", message: transientMessage, tone: transientTone };
    }
    if (stage === "ready") {
      return {
        title: "连接这台电脑？",
        message: "连接后，你可以在手机上查看会话、发消息和停止 Agent。",
        tone: "neutral"
      };
    }
    return {
      title: "连接电脑",
      message: "打开电脑端 FreeBuddy，依次点击「设置」→「手机」→「显示二维码」。",
      tone: "neutral"
    };
  }

  function build(): PairingPageData {
    const headline = messageFor();
    const credential = hasCredential();
    return {
      stage,
      title: headline.title,
      message: headline.message,
      tone: headline.tone,
      pairingId: candidate?.pairingId ?? "",
      hasCandidate: preview !== null && candidate !== null,
      checkingComputer: previewRequest !== null,
      computerName: preview?.displayName ?? "",
      hostId: claimedHost?.hostId ?? "",
      hostDisplayName: claimedHost?.displayName ?? "",
      hasClaimedHost: claimedHost !== null,
      canScan: !disposed && credential && !scanning && !claimInFlight && !desktopScan && !desktopLoginDone,
      canSubmit: !disposed && credential && !claimInFlight && !desktopScan && !desktopLoginDone,
      canClaim: !disposed && !claimInFlight && candidate !== null && preview !== null && credential,
      canRetry:
        !disposed &&
        !claimInFlight &&
        candidate !== null &&
        credential &&
        failure !== null &&
        failure.retryable,
      canEnterHost:
        !disposed && credential && stage === "claimed" && claimedHost !== null && connection.getHostId() === claimedHost.hostId,
      hasCredential: credential,
      credentialMessage: credential
        ? ""
        : candidate !== null
          ? "已识别电脑配对二维码，微信登录后即可确认连接。"
          : "微信登录后，就能连接你的电脑。",
      relayBaseUrl: client.httpBaseUrl,
      expiryHint:
        "配对默认 5 分钟内有效。客户端无法从扫码载荷读取确切到期时间；过期后请让桌面端重新生成二维码。",
      secretHint: "secret 只用于本次 claim，不写入页面数据、存储或日志，提交后立即从内存清除。",
      claimLabel: claimInFlight ? "正在连接…" : "连接这台电脑",
      showReset: stage !== "idle",
      hasPendingScan: candidate !== null,
      desktopLoginCheck: desktopScan.slice(0, 6),
      desktopLoginDone,
      loginInFlight,
      loginError,
      profileEnabled: options.profileClient !== undefined,
      profileLoaded,
      profileNickname,
      profileAvatarUrl,
      profileAvatarStatus,
      profileSaving,
      profileError,
      showProfileOnboarding: ((stage === "claimed" && claimedHost !== null) || desktopLoginDone) && profileOnboardingActive
    };
  }

  function render(): void {
    if (!started || disposed) {
      return;
    }
    options.setData(build());
  }

  function setFailure(next: PairingFailure): void {
    failure = next;
    transientMessage = next.message;
    transientTone = toneForFailure(next);
    stage = "error";
    if (TERMINAL_FAILURES.has(next.kind)) {
      // A terminal answer makes the one-time secret worthless; drop it rather than leave a stale
      // credential-like value in memory.
      candidate = null;
      preview = null;
    }
  }

  function setTransientFailure(message: string, tone: Tone): void {
    failure = null;
    transientMessage = message;
    transientTone = tone;
    stage = "error";
    candidate = null;
    preview = null;
  }

  async function accessToken(): Promise<string | null> {
    if (!isWechatMode()) return null;
    if (auth.needsRefresh?.()) await auth.refreshNow?.();
    return isWechatMode() ? auth.getAccessToken() : null;
  }

  function checkComputer(): Promise<void> {
    const pending = candidate;
    if (!pending) return Promise.resolve();
    const request = (async () => {
      const token = await accessToken();
      if (disposed || pending !== candidate) return;
      let outcome = await client.preview(token, pending.pairingId, pending.secret);
      if (disposed || pending !== candidate) return;
      if (!outcome.ok && outcome.failure.statusCode === 401 && await auth.handleAuthRejected?.("unauthorized")) {
        if (disposed || pending !== candidate) return;
        outcome = await client.preview(auth.getAccessToken(), pending.pairingId, pending.secret);
        if (disposed || pending !== candidate) return;
      }
      if (!outcome.ok) {
        setFailure(outcome.failure);
        return;
      }
      if (!hasCredential()) return;
      preview = outcome.value;
      failure = null;
      stage = "ready";
    })().finally(() => {
      if (previewRequest === request) previewRequest = null;
      render();
    });
    previewRequest = request;
    render();
    return request;
  }

  function loadProfile(): Promise<void> {
    if (!options.profileClient || !hasCredential()) return Promise.resolve();
    if (profileLoadPromise) return profileLoadPromise;
    const profileClient = options.profileClient;
    const req = (async () => {
      const outcome = await fetchProfileWithAuth(auth, profileClient);
      if (disposed) return;
      if (outcome.ok) {
        profileLoadOk = true;
        if (!profileDirty) {
          savedNickname = outcome.value.profile?.nickname ?? "";
          savedAvatarUrl = outcome.value.profile?.avatarDataUrl ?? "";
          profileNickname = savedNickname;
          profileAvatarUrl = savedAvatarUrl;
          profileAvatarStatus = outcome.value.profile?.avatarStatus ?? "";
        }
      } else {
        profileLoadOk = false;
      }
      profileLoaded = true;
    })().finally(() => {
      if (profileLoadPromise === req) profileLoadPromise = null;
      render();
    });
    profileLoadPromise = req;
    return req;
  }

  function acceptCandidate(pairingId: string, secret: string): void {
    candidate = { pairingId, secret };
    preview = null;
    claimedHost = null;
    enteredHost = false;
    failure = null;
    transientMessage = "";
    transientTone = "neutral";
    profileError = "";
    profileOnboardingActive = false;
    stage = "ready";
    if (hasCredential()) {
      void checkComputer();
      if (options.profileClient) {
        void loadProfile();
      }
    }
  }

  function clearAll(): void {
    desktopScan = "";
    desktopLoginDone = false;
    candidate = null;
    preview = null;
    previewRequest = null;
    claimedHost = null;
    enteredHost = false;
    failure = null;
    transientMessage = "";
    transientTone = "neutral";
    loginError = "";
    profileError = "";
    profileDirty = false;
    profileSaving = false;
    profileOnboardingActive = false;
    stage = "idle";
  }

  return {
    start() {
      if (disposed) {
        return;
      }
      started = true;
      if (unsubscribeAuth === null) {
        unsubscribeAuth = auth.subscribe(() => render());
      }
      render();
    },

    stop() {
      started = false;
      if (unsubscribeAuth !== null) {
        unsubscribeAuth();
        unsubscribeAuth = null;
      }
    },

    render,

    async scan() {
      if (disposed || !hasCredential() || scanning || claimInFlight || desktopScan || desktopLoginDone) {
        return;
      }
      scanning = true;
      render();
      try {
        const result = await options.api.scanCode();
        if (disposed) {
          return;
        }
        if (this.submitPayload(result.result)) await previewRequest;
      } catch {
        if (!disposed && !claimInFlight) {
          setTransientFailure(SCAN_FAILED_MESSAGE, "warn");
        }
      } finally {
        scanning = false;
        render();
      }
    },

    submitPayload(raw) {
      if (disposed || claimInFlight || desktopScan || desktopLoginDone) {
        return false;
      }
      if (typeof raw !== "string" || raw.trim().length === 0) {
        setTransientFailure(QR_INVALID_MESSAGE, "error");
        render();
        return false;
      }
      if (raw.length > MAX_PAIRING_QR_CHARS) {
        setTransientFailure(QR_TOO_LONG_MESSAGE, "error");
        render();
        return false;
      }
      // This link shares the registered WeChat route only. It cannot become a
      // pairing candidate, supply an endpoint, or select a remote computer.
      const prefix = OFFICIAL_PAIRING_QR_PREFIX + "?login=";
      if (raw.startsWith(prefix) && raw.length === prefix.length + 43 && /^[A-Za-z0-9_-]{43}$/.test(raw.slice(prefix.length))) {
        clearAll();
        desktopScan = raw.slice(prefix.length);
        runtime.setNavigationBarTitle?.("登录 FreeBuddy");
        if (hasCredential() && options.profileClient) {
          void loadProfile();
        }
        render();
        return true;
      }
      const parsed = parsePairingQrPayload(raw.trim());
      if (!parsed.ok) {
        setTransientFailure(QR_INVALID_MESSAGE, "error");
        render();
        return false;
      }
      acceptCandidate(parsed.value.pairingId, parsed.value.secret);
      render();
      return true;
    },

    submitManual(pairingId, secret) {
      if (disposed || claimInFlight || desktopScan || desktopLoginDone) {
        return false;
      }
      const trimmedId = typeof pairingId === "string" ? pairingId.trim() : "";
      const trimmedSecret = typeof secret === "string" ? secret.trim() : "";
      // The binding validates exactly the claim body the Relay will receive: no display code, no
      // short secret, no unknown field.
      const parsed = parsePairingClaimRequest({ pairingId: trimmedId, secret: trimmedSecret });
      if (!parsed.ok) {
        setTransientFailure(MANUAL_INVALID_MESSAGE, "error");
        render();
        return false;
      }
      acceptCandidate(parsed.value.pairingId, parsed.value.secret);
      render();
      return true;
    },

    async retry() {
      if (preview === null) {
        if (!previewRequest && !claimInFlight) await checkComputer();
      } else {
        await this.claim();
      }
    },

    async confirmDesktopLogin() {
      if (!desktopScan || disposed || loginInFlight || claimInFlight || !hasCredential()) return;
      const scan = desktopScan;
      loginInFlight = true;
      loginError = "";
      render();
      try {
        const token = await accessToken();
        if (disposed || scan !== desktopScan) return;
        if (!token) {
          loginError = "请重新登录微信后确认。";
          return;
        }
        const result = await options.api.request({
          url: options.environment.httpBaseUrl + "/v1/account/confirm",
          method: "POST",
          header: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          data: { scan },
          timeout: 10000
        });
        if (disposed || scan !== desktopScan) return;
        if (result.statusCode === 204) {
          desktopLoginDone = true;
          desktopScan = "";
          if (options.profileClient) {
            if (profileLoadPromise) {
              await profileLoadPromise;
            } else if (!profileLoaded) {
              await loadProfile();
            }
            if (disposed) return;
            if (profileLoadOk && !hasSavedProfile()) {
              profileOnboardingActive = true;
              profileError = "";
            } else {
              profileOnboardingActive = false;
            }
          }
        } else if (result.statusCode === 401) {
          await auth.handleAuthRejected?.("unauthorized");
          loginError = "登录状态已变化，请重新确认。";
        } else {
          loginError = result.statusCode === 409
            ? "二维码已过期或已使用，请在电脑上刷新后重新扫码。"
            : "暂时无法登录，请稍后重试。";
        }
      } catch {
        loginError = "网络异常，请检查电脑上的登录结果。";
      } finally {
        loginInFlight = false;
        render();
      }
    },

    async loginAndContinue() {
      if (disposed || loginInFlight) {
        return;
      }
      if (!auth.loginWithWeChat) {
        runtime.reLaunch(ROUTES.login);
        return;
      }
      loginInFlight = true;
      loginError = "";
      render();
      try {
        const outcome = await auth.loginWithWeChat();
        if (disposed) return;
        if (!outcome.ok) {
          loginError = outcome.message || "微信登录失败，请稍后重试。";
          return;
        }
        loginError = "";
        if (candidate !== null && hasCredential()) {
          void checkComputer();
          if (options.profileClient) {
            void loadProfile();
          }
        } else if (desktopScan !== "" && hasCredential() && options.profileClient) {
          void loadProfile();
        }
      } finally {
        loginInFlight = false;
        render();
      }
    },

    setProfileDraft(draft) {
      if (disposed || claimInFlight || profileSaving || loginInFlight) {
        return;
      }
      profileError = draft.error ?? "";
      if (draft.nickname !== undefined) {
        profileNickname = draft.nickname;
        profileDirty = true;
      }
      if (draft.avatarDataUrl !== undefined) {
        profileAvatarUrl = draft.avatarDataUrl;
        profileAvatarStatus = "";
        profileDirty = true;
      } else if (draft.clearAvatar) {
        profileAvatarUrl = "";
        profileAvatarStatus = "none";
        profileDirty = true;
      }
      profileLoaded = true;
      render();
    },

    async saveProfileAndEnter(submittedNickname) {
      const isClaimedHost = stage === "claimed" && claimedHost !== null;
      if (disposed || profileSaving || (!isClaimedHost && !desktopLoginDone)) {
        return;
      }
      if (typeof submittedNickname === "string") {
        profileNickname = submittedNickname;
      }
      const trimmedDraftNick = profileNickname.trim();
      if (trimmedDraftNick.length === 0 && profileAvatarUrl.length === 0) {
        profileError = "请先选择头像或填写昵称，或点击下方跳过。";
        render();
        return;
      }
      if (!options.profileClient) {
        profileOnboardingActive = false;
        if (isClaimedHost) this.enterHost();
        else render();
        return;
      }
      const nickChanged = trimmedDraftNick !== savedNickname;
      const avatarChanged = profileAvatarUrl !== savedAvatarUrl;
      if (!nickChanged && !avatarChanged) {
        profileOnboardingActive = false;
        if (isClaimedHost) this.enterHost();
        else render();
        return;
      }
      profileSaving = true;
      profileError = "";
      render();
      try {
        const saveOutcome = await saveProfileWithAuth(
          auth,
          typeof options.api.login === "function" ? { login: options.api.login.bind(options.api) } : undefined,
          options.profileClient,
          {
            ...(nickChanged ? { nickname: trimmedDraftNick } : {}),
            ...(avatarChanged
              ? profileAvatarUrl
                ? { avatarDataUrl: profileAvatarUrl }
                : { clearAvatar: true }
              : {})
          }
        );
        if (disposed || (!isClaimedHost && !desktopLoginDone)) {
          return;
        }
        if (!saveOutcome.ok) {
          profileError = saveOutcome.failure.message;
          return;
        }
        savedNickname = saveOutcome.value.profile?.nickname ?? "";
        savedAvatarUrl = saveOutcome.value.profile?.avatarDataUrl ?? "";
        profileNickname = savedNickname;
        profileAvatarUrl = savedAvatarUrl;
        profileAvatarStatus = saveOutcome.value.profile?.avatarStatus ?? "";
        profileDirty = false;
        profileOnboardingActive = false;
      } finally {
        profileSaving = false;
        render();
      }
      if (!disposed && !profileOnboardingActive && isClaimedHost) {
        this.enterHost();
      }
    },

    skipProfileOnboarding() {
      if (disposed || profileSaving || !profileOnboardingActive) {
        return;
      }
      profileOnboardingActive = false;
      profileError = "";
      if (stage === "claimed" && claimedHost !== null) {
        this.enterHost();
        return;
      }
      render();
    },

    async claim() {
      if (disposed || claimInFlight || candidate === null) {
        return;
      }
      if (!isWechatMode()) {
        setFailure({
          kind: "missing_credential",
          code: null,
          message: "请先微信登录。",
          retryable: false,
          statusCode: null
        });
        render();
        return;
      }
      const currentToken = auth.getAccessToken();
      if ((typeof currentToken !== "string" || currentToken.length === 0) && auth.needsRefresh?.() !== true) {
        setFailure({
          kind: "missing_credential",
          code: null,
          message: "请先微信登录。",
          retryable: false,
          statusCode: null
        });
        render();
        return;
      }

      const pending = candidate;
      await previewRequest;
      const confirmedComputer = preview;
      if (disposed || claimInFlight || pending !== candidate || confirmedComputer === null) return;

      claimInFlight = true;
      stage = "claiming";
      render();
      try {
        let token = await accessToken();
        if (disposed) return;
        if (!isWechatMode() || typeof token !== "string" || token.length === 0) {
          setFailure({
            kind: "missing_credential",
            code: null,
            message: "登录状态已失效，请重新登录。",
            retryable: false,
            statusCode: null
          });
          return;
        }
        let outcome = await client.claim(token, pending.pairingId, pending.secret);
        if (disposed) {
          return;
        }
        if (!outcome.ok && outcome.failure.statusCode === 401 && await auth.handleAuthRejected?.("unauthorized")) {
          if (disposed) return;
          const refreshed = auth.getAccessToken();
          if (typeof refreshed === "string" && refreshed.length > 0) {
            token = refreshed;
            outcome = await client.claim(token, pending.pairingId, pending.secret);
            if (disposed) return;
          }
        }
        const currentToken = auth.getAccessToken();
        if (currentToken && (!outcome.ok && (outcome.failure.kind === "network" || outcome.failure.kind === "already_claimed") || currentToken !== token)) {
          const computers = await client.list(currentToken);
          if (disposed || auth.getAccessToken() !== currentToken) return;
          const computer = computers.ok && computers.value.hosts.find((item) => item.hostId === confirmedComputer.hostId);
          if (computer) outcome = { ok: true, value: { hostId: computer.hostId, displayName: computer.displayName } };
          else if (currentToken !== token) {
            setTransientFailure("登录状态已变化，请重新扫码。", "warn");
            return;
          }
        }
        if (outcome.ok) {
          // Success is the first moment the secret stops being needed.
          candidate = null;
          if (!hasCredential() || outcome.value.hostId !== confirmedComputer.hostId) {
            setFailure({
              kind: "missing_credential",
              code: null,
              message: "无法确认连接结果，请返回后重试。",
              retryable: false,
              statusCode: null
            });
            return;
          }
          // Save the validated target as part of claim, before the user can leave the success screen.
          connection.setHostId(outcome.value.hostId);
          connection.noteHostJustPaired?.(outcome.value.hostId);
          claimedHost = outcome.value;
          failure = null;
          transientMessage = "";
          transientTone = "neutral";
          if (options.profileClient) {
            if (profileLoadPromise) {
              await profileLoadPromise;
            } else if (!profileLoaded) {
              await loadProfile();
            }
            if (disposed) {
              return;
            }
          }
          stage = "claimed";
          if (options.profileClient && profileLoadOk && !hasSavedProfile()) {
            profileOnboardingActive = true;
            profileError = "";
          } else {
            profileOnboardingActive = false;
            this.enterHost();
          }
        } else {
          setFailure(outcome.failure);
        }
      } finally {
        claimInFlight = false;
        render();
      }
    },

    enterHost() {
      if (
        enteredHost ||
        disposed ||
        profileSaving ||
        !hasCredential() ||
        stage !== "claimed" ||
        claimedHost === null ||
        connection.getHostId() !== claimedHost.hostId
      ) {
        return;
      }
      const wasOnboarding = profileOnboardingActive;
      profileOnboardingActive = false;
      enteredHost = true;
      if (wasOnboarding) {
        render();
      }
      connection.connect("连接已绑定的电脑");
      runtime.reLaunch(ROUTES.home);
    },

    reset() {
      if (disposed || claimInFlight || profileSaving || loginInFlight) {
        return false;
      }
      clearAll();
      render();
      return true;
    },

    dispose() {
      disposed = true;
      clearAll();
      this.stop();
    },

    getState() {
      return build();
    }
  };
}
