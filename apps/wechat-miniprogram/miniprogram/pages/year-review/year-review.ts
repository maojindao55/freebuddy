import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import {
  drawPoster, exportPoster, letterPoster, LETTER_LIMIT, POSTER_HEIGHT, quotePicker,
  type PosterAssets, type YearPoster
} from "../../services/yearPoster";
import { posterAssets } from "../../services/yearPosterAssets";
import { PHRASE_LIMIT, SIGNATURE_LIMIT, SUMMARY_HEIGHT, summaryPoster, type SummaryPoster } from "../../services/yearSummary";
import {
  deactivateDemoSession, getAppSession, getSessionEpoch, isDemoSessionActive, isDevDesktopLanSession
} from "../../services/appSession";
import { chatRoute, streamedReplyText } from "../../services/pageViews";
import { attachPageTheme } from "../../services/theme";
import { buildYearReview, campaignYear, yearLetterPrompt, YearSummaryUnsupported, type YearReview } from "../../services/yearReview";
import type { SavedLetter } from "../../services/yearReviewHistory";
import { evaluationFromReply, evaluationPrompt } from "../../services/yearButler";
import {
  creditName, letterAgent, letterFromReply, letterPreview, readSavedLetter, recoverLetterStatus, toggleLetterQuote, type YearLetter
} from "../../services/yearLetter";

const emptyPoster = {
  picker: null as ReturnType<typeof quotePicker> | null,
  poster: null as YearPoster | null,
  posterReady: false,
  drawing: false,
  waitForSummary: false,
  waitSeconds: 0,
  hasCode: false,
  quoteLength: 0,
  posterHeight: POSTER_HEIGHT,
  credit: { model: "", agent: "", avatar: "" },
  saving: false,
  posterError: "",
  needsAlbumPermission: false
};

interface ReviewRequest {
  sessionEpoch: number;
  style: "summary" | "letter";
  asOf: number;
  id: string;
  agentId: string;
  host: string;
  year: number;
  runId: string | null;
}

const emptyReview = {
  ...emptyPoster,
  loading: false, progress: "", error: "", evaluating: false,
  letter: null as YearLetter | null, receiving: false, canResume: false,
  stream: "", followStream: true, streamTop: 0, writer: emptyPoster.credit,
  showPrompt: false, showLineup: false, butlerChat: "", needsApproval: false
};

function reviewMessage(message: string) {
  return message.replace(/\s*(?:管家|ButlerBuddy)\s*/g, " AI ").trim();
}

function canReview() {
  const session = getAppSession();
  const state = session.auth.getState();
  if (isDemoSessionActive() || !state.hasCredential || state.status !== "signedIn") return false;
  return state.mode === "wechat" || (state.mode === "dev" && isDevDesktopLanSession(session));
}

function previousReview(year: number) {
  const { connection } = getAppSession();
  const host = connection.getHostId();
  return host && canReview() ? connection.yearReviews.get(host, year) : undefined;
}

function historyLabels(year: number) {
  const previous = previousReview(year);
  return { summaryThrough: previous?.summary?.report.through ?? "", hasLetter: !!previous?.letter };
}

function top() {
  if (typeof wx !== "undefined") wx.pageScrollTo?.({ scrollTop: 0, duration: 0 });
}

Page({
  data: {
    ...emptyReview,
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    ...campaignYear(new Date()),
    style: "summary" as "summary" | "letter",
    prompt: "",
    signedIn: false,
    demo: false,
    devLan: false,
    summaryThrough: "",
    hasLetter: false,
    summaryHeight: SUMMARY_HEIGHT,
    signatureLimit: SIGNATURE_LIMIT,
    phraseLimit: PHRASE_LIMIT,
    quoteLimit: LETTER_LIMIT
  },
  canvas: null as WechatMiniprogram.Canvas | null,
  assets: {} as PosterAssets,
  generation: 0,
  unsubscribe: null as (() => void) | null,
  // Keep only request identifiers and the reporting cutoff when returning from an approval.
  reviewRequest: null as ReviewRequest | null,
  currentReport: null as YearReview | null,
  unwatchLetter: null as (() => void) | null,
  pollTimer: null as ReturnType<typeof setTimeout> | null,

  onLoad(query?: Record<string, unknown>) {
    this.setData(campaignYear(new Date(), query?.year));
  },

  onShow() {
    const session = getAppSession();
    const { auth, connection } = session;
    let host = connection.getHostId();
    const check = () => {
      const signedIn = canReview();
      const nextHost = connection.getHostId();
      if (session !== getAppSession() || host !== nextHost || signedIn !== this.data.signedIn) {
        host = nextHost;
        this.reset();
        this.setData({ signedIn });
      }
    };
    this.unsubscribe?.();
    const now = new Date();
    const choice = campaignYear(now, this.data.year);
    const previousYear = choice.year < now.getFullYear();
    const request = this.reviewRequest;
    if (request) {
      const receipt = connection.sends.state(request.id);
      // Different LAN desktops share the fixed development host ID.
      if (request.sessionEpoch === getSessionEpoch() && this.data.style === request.style &&
        request.year === choice.year && request.host === host && canReview() &&
        receipt && receipt.hostId === host && (!request.runId || receipt.runId === request.runId)) {
        if (receipt.phase === "submitted") request.runId = receipt.runId;
        const canResume = !!request.runId || receipt.phase === "sending";
        this.setData({ butlerChat: request.id, canResume });
      } else {
        this.reviewRequest = null;
      }
    }
    this.setData({ ...choice, ...historyLabels(choice.year), signedIn: canReview(), demo: isDemoSessionActive(), devLan: isDevDesktopLanSession(session),
      prompt: yearLetterPrompt(choice.year, previousYear) });
    const offTheme = attachPageTheme(patch => this.setData(patch));
    const offAuth = auth.subscribe(check);
    const offHost = connection.stores.host.subscribe(check);
    this.unsubscribe = () => { offTheme(); offAuth(); offHost(); };
  },

  onHide() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.invalidate();
    this.setData({ ...emptyReview, summaryThrough: "", hasLetter: false });
  },

  onUnload() {
    this.reviewRequest = null;
    this.invalidate();
    this.unsubscribe?.();
    this.unsubscribe = null;
  },

  invalidate() {
    this.generation++;
    this.unwatchLetter?.();
    this.unwatchLetter = null;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.canvas = null;
    this.assets = {};
    this.currentReport = null;
  },

  reset() {
    this.reviewRequest = null;
    this.invalidate();
    this.setData({ ...emptyReview, ...historyLabels(this.data.year) }, top);
  },

  connect() {
    if (isDemoSessionActive()) deactivateDemoSession();
    const runtime = getPageRuntime();
    if (canReview()) runtime.switchTab("/pages/settings/settings");
    else runtime.reLaunch("/pages/index/index");
  },

  chooseYear(event: DatasetEventLike) {
    const year = Number(event.currentTarget.dataset.year);
    if (this.data.loading || this.data.poster || year === this.data.year || !this.data.years.includes(year)) return;
    const previousYear = year < new Date().getFullYear();
    this.reset();
    this.setData({ year, ...historyLabels(year), prompt: yearLetterPrompt(year, previousYear) });
  },

  selectStyle(event: DatasetEventLike) {
    const style = event.currentTarget.dataset.style;
    if (this.data.loading || this.data.style === style || (style !== "letter" && style !== "summary")) return;
    this.reset();
    this.setData({ style });
  },

  toggleLineup() {
    this.setData({ showLineup: !this.data.showLineup });
  },

  togglePrompt() {
    this.setData({ showPrompt: !this.data.showPrompt });
  },

  openChat() {
    if (!this.data.butlerChat || !canReview()) return;
    const run = this.generation;
    getPageRuntime().navigateTo(chatRoute(this.data.butlerChat), () => {
      if (run === this.generation) this.setData({ loading: false, error: "未能打开会话，请重试。不会重复发送请求。" });
    });
  },

  async openPrevious() {
    const { year, style, loading, receiving, poster, letter, picker } = this.data;
    if (loading || receiving || poster || letter || picker) return;
    const previous = previousReview(year);
    if (!previous) return;
    if (style === "summary" && previous.summary) {
      const { report, word, phrase } = previous.summary;
      const saved = summaryPoster(report);
      if (!saved) return;
      this.reset();
      this.renderPoster({ ...saved, word, phrase });
    } else if (style === "letter" && previous.letter) {
      this.reset();
      this.setData({ butlerChat: previous.letter.id });
      await this.receiveLetter({ ...previous.letter, host: previous.host });
    }
  },

  async generate() {
    if (this.data.loading || this.data.evaluating || this.data.receiving || this.data.letter || this.data.picker || this.data.poster) return;
    if (this.data.style === "letter" && this.data.butlerChat) return this.receiveLetter();
    const session = getAppSession();
    const { connection } = session;
    if (!canReview()) {
      this.setData({ error: "请先用微信登录并连接电脑。" });
      return;
    }
    const host = connection.getHostId();
    if (!host || connection.getSnapshot().status !== "online") {
      this.setData({ error: "请在「我的」连接电脑后重试。" });
      return;
    }
    const resume = this.data.canResume && this.reviewRequest?.style === "summary" ? this.reviewRequest : null;
    if (!resume) this.reset();
    if (this.data.style === "letter") return this.askButler();
    const asOf = resume?.asOf ?? Date.now();
    const run = this.generation;
    const active = () => run === this.generation && session === getAppSession() &&
      connection.getHostId() === host && canReview();
    this.setData({ loading: true, progress: `正在统计 ${this.data.year} 年的对话…`, error: "" });
    try {
      const report = await buildYearReview(connection.reads, new Date(asOf), active, this.data.year);
      if (active() && report) {
        const poster = summaryPoster(report);
        if (!poster) {
          this.setData({ loading: false, error: "未归档会话中没有这一年的用户消息，可以换个年份。" });
          return;
        }
        // Paint in parallel with the inscription, then reveal both together by default.
        this.renderPoster(poster, true);
        this.currentReport = report;
        connection.yearReviews.saveSummary(host, report);
        if (resume) await this.receiveEvaluation();
        else await this.askButler(poster, asOf);
        return;
      }
    } catch (error) {
      if (active()) this.setData({ error: error instanceof YearSummaryUnsupported
        ? "当前连接暂不支持全年统计，请更新电脑端后重试。"
        : "未能获取全年统计，请检查电脑连接后重试。" });
    }
    if (this.generation === run) {
      this.generation++;
      this.setData({ loading: false });
    }
  },

  async askButler(summary?: SummaryPoster, asOf = Date.now()) {
    const { style, prompt, loading, evaluating, butlerChat } = this.data;
    if (loading || evaluating || butlerChat || (summary ? style !== "summary" : style !== "letter")) return;
    const session = getAppSession();
    const { connection } = session;
    const host = connection.getHostId();
    if (!canReview() || !host || connection.getSnapshot().status !== "online" || !connection.canWrite()) {
      this.setData({ error: summary ? "当前电脑暂不支持 AI 题字，仍可保存数据长图。" : "当前电脑暂时不能发送消息，请检查连接和权限。" });
      return;
    }
    const run = this.generation;
    const active = () => run === this.generation && session === getAppSession() &&
      connection.getHostId() === host && canReview();
    this.setData({ loading: !summary, evaluating: !!summary, progress: "正在打开 AI 会话…", error: "" });
    try {
      const chat = await connection.butler.ensureSession({ createNew: true });
      if (!active()) return;
      if (!chat.ok || !chat.created || !connection.canWrite()) {
        this.setData({ error: chat.ok ? "无法在新会话发送，请稍后重试。" : reviewMessage(chat.message) });
        return;
      }
      const id = chat.conversationId;
      this.setData({ butlerChat: id, progress: "正在发送请求…" });
      connection.sends.setDraft(id, summary ? evaluationPrompt(summary) : prompt);
      const request: ReviewRequest = {
        sessionEpoch: getSessionEpoch(), style, asOf, id, host, agentId: chat.agentId, year: this.data.year, runId: null
      };
      this.reviewRequest = request;
      const outcome = await connection.sends.send(id);
      const receipt = connection.sends.state(id);
      if (receipt?.phase === "submitted" && receipt.hostId === host) request.runId = receipt.runId;
      if (!active()) return;
      if (!outcome.started) {
        if (summary) this.reviewRequest = null;
        this.setData({ error: outcome.reason ? reviewMessage(outcome.reason) : "请求未发送，请在 AI 会话中确认。" });
        return;
      }
      void connection.state.loadConversations(true);
      if (!summary) {
        this.setData({ loading: false, canResume: !!request.runId });
        await this.receiveLetter();
        return;
      }
      if (!request.runId) {
        this.setData({ error: "发送结果未确认，请打开会话查看。" });
        return;
      }
      await this.receiveEvaluation();
    } catch {
      if (active()) {
        this.unwatchLetter?.();
        this.unwatchLetter = null;
        this.setData({ receiving: false, stream: "", error: this.data.butlerChat
          ? "发送结果未确认，请打开会话查看。" : "无法连接 AI，请稍后重试。" });
      }
    } finally {
      if (active()) this.setData({ loading: false, evaluating: !!summary && this.pollTimer !== null });
    }
  },

  async receiveEvaluation() {
    const request = this.reviewRequest;
    if (request?.style !== "summary" || this.data.poster?.style !== "summary" ||
      this.data.poster.word || this.pollTimer !== null || this.data.butlerChat !== request.id) return;
    const session = getAppSession();
    const { connection } = session;
    const { host, id, runId } = request;
    const run = this.generation;
    const active = () => run === this.generation && session === getAppSession() &&
      connection.getHostId() === host && canReview();
    if (!active()) return;
    if (!runId) {
      this.setData({ error: "暂未确认题字请求，请打开 AI 会话查看。", canResume: false });
      return;
    }
    const runs = connection.stores.runs;
    const current = () => runs.getState().runsById[runId];
    const progress = "AI 正在回顾这一年的对话和记忆…";
    const started = Date.now();
    this.setData({ evaluating: true, canResume: false, needsApproval: false, waitSeconds: 0, progress, error: "" });
    const poll = async (remaining: number) => {
      if (!active()) return;
      this.pollTimer = null;
      const status = current()?.status;
      const page = status === "running" || status === "failed" || status === "stopped"
        ? null : await connection.reads.listMessages(id, { limit: 10 }).catch(() => null);
      if (!active()) return;
      const turn = current();
      const invalid = turn && (turn.conversationId !== id || turn.status === "failed" || turn.status === "stopped");
      const inscription = page?.ok && !invalid && turn?.status !== "running"
        ? evaluationFromReply(page.value.items, id, runId, turn?.status === "finished") : null;
      const poster = this.data.poster;
      if (inscription && poster?.style === "summary") {
        const next = { ...poster, ...inscription };
        if (this.currentReport) connection.yearReviews.saveSummary(host, this.currentReport, inscription);
        if (this.data.posterReady && this.canvas && !this.data.saving) this.updatePoster(next);
        else this.setData({ poster: next });
        this.reviewRequest = null;
        this.setData({ evaluating: false, needsApproval: false, error: "" });
        return;
      }
      if (!invalid && remaining > 0 && connection.getSnapshot().status === "online") {
        const needsApproval = runs.decisionsForConversation(id).some(item => item.runId === runId && item.status === "pending");
        const waitSeconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
        if (needsApproval !== this.data.needsApproval || (this.data.waitForSummary && waitSeconds !== this.data.waitSeconds)) {
          this.setData({ needsApproval, waitSeconds, progress: needsApproval ? "回顾历史记录需要你的授权" : progress });
        }
        this.pollTimer = setTimeout(() => { void poll(remaining - 1); }, 1500);
        return;
      }
      if (invalid) this.reviewRequest = null;
      this.setData({ evaluating: false, needsApproval: false, canResume: !invalid,
        error: invalid ? "这次题字未完成，仍可保存数据长图。" : "暂未收到完整的题字和短句，仍可保存数据长图。" });
    };
    await poll(80);
  },

  async receiveLetter(previous?: SavedLetter & { host: string }) {
    const request = previous ?? this.reviewRequest;
    const { style, letter, receiving, butlerChat, picker } = this.data;
    if (!request || style !== "letter" || letter || receiving || picker || request.id !== butlerChat) return;
    const session = getAppSession();
    const { connection } = session;
    const { host, id, runId } = request;
    const run = this.generation;
    const active = () => run === this.generation && session === getAppSession() &&
      connection.getHostId() === host && canReview();
    if (!active()) return;
    if (!runId) {
      this.setData({ error: "暂未确认写信请求，请稍后再试或打开写信会话查看。" });
      return;
    }
    this.setData({ receiving: true, showPrompt: false, stream: "", followStream: true, streamTop: 0, error: "",
      progress: previous ? "正在读取上次的来信…" : "AI 正在回顾这一年…" }, top);
    const runs = connection.stores.runs;
    const currentRun = () => runs.getState().runsById[runId];
    let remaining = 48;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const detach = () => {
      this.unwatchLetter?.();
      this.unwatchLetter = null;
    };
    const stop = (error: string, canResume = true) => {
      detach();
      if (previous) {
        this.setData({ ...emptyReview, error });
        return;
      }
      this.setData({ receiving: false, stream: "", credit: emptyPoster.credit, writer: emptyPoster.credit, error, canResume });
    };
    if (connection.getSnapshot().status !== "online") {
      return stop(previous ? "请连接原来的电脑后重读这封信。" : "电脑已离线，重新连接后可以继续收信。");
    }

    // These lookups are independent of the text stream. Only public display names reach the page.
    const updateCredit = (patch: Partial<typeof emptyPoster.credit>) => {
      if (!active() || !this.data.receiving) return;
      const writer = { ...this.data.writer, ...patch };
      this.setData({ writer, credit: writer });
    };
    const loadAgent = async () => {
      await connection.butler.refreshOverview({ force: true });
      if (active()) updateCredit(letterAgent(connection.butler.getState(), host, request.agentId));
    };
    let modelUnavailable = false;
    const loadModel = async () => {
      const models = await connection.reads.listConversationModels(id).catch(() => null);
      const model = models?.ok ? creditName(models.value.current?.name) : "";
      modelUnavailable = !model;
      if (model) updateCredit({ model });
    };
    const byline = Promise.all([loadAgent().catch(() => undefined), loadModel().catch(() => undefined)]);

    const showLetter = async (reply: YearLetter) => {
      detach();
      if (!previous) connection.yearReviews.saveLetter(host, this.data.year, { id, runId, agentId: request.agentId });
      this.reviewRequest = null;
      // A new session may not expose its model until the first turn has been persisted.
      const ready = !previous && modelUnavailable ? Promise.all([byline, loadModel()]) : byline;
      await new Promise<void>(done => {
        const deadline = setTimeout(done, 1200);
        void ready.then(() => { clearTimeout(deadline); done(); });
      });
      if (active()) this.setData({ letter: reply, receiving: false, canResume: false, stream: "", error: "" }, top);
    };

    // Reopening is a single read of an already completed run, with no stream or polling.
    if (previous) {
      const reply = await readSavedLetter(connection.reads, previous, active);
      if (!active()) return;
      if (reply === "unavailable") return stop("暂时无法读取这封信，请检查电脑连接后重试。");
      if (!reply || reply === "incomplete") return stop("原会话中未找到完整的来信，可以请 AI 重新写信。");
      return showLetter(reply);
    }

    const paintStream = () => {
      if (!active() || !this.data.receiving) return;
      const current = currentRun();
      if (current?.conversationId !== id || current.status !== "running") return;
      const pending = runs.decisionsForConversation(id).some(item => item.runId === runId && item.status === "pending");
      const stream = letterPreview(streamedReplyText(current, 32_768));
      const progress = pending ? "请到写信会话确认授权" : stream ? "正在执笔" : "AI 正在回顾这一年…";
      if (stream !== this.data.stream) remaining = 48;
      if (stream !== this.data.stream || progress !== this.data.progress) {
        this.setData({ stream, progress, streamTop: this.data.followStream ? stream.length * 100 : this.data.streamTop });
      }
    };

    // The stream is for reading only. Re-read the completed, persisted message before enabling selection.
    const poll = async () => {
      if (!active() || !this.data.receiving) return;
      this.pollTimer = null;
      if (connection.getSnapshot().status !== "online") return stop("电脑已离线，重新连接后可以继续收信。");
      const recovered = currentRun() ? undefined : await recoverLetterStatus(connection.reads, id, runId);
      if (!active()) return;
      const current = currentRun();
      const status = current?.status ?? recovered;
      if ((current && current.conversationId !== id) || status === "failed" || status === "stopped") {
        return stop("这次写信没有完成，请打开写信会话查看。", false);
      }
      if (status === "running") {
        paintStream();
      } else if (status === "finished") {
        const page = await connection.reads.listMessages(id, { limit: 10 }).catch(() => null);
        if (!active()) return;
        if (!page?.ok) return stop("暂时无法读取这封信，请检查电脑连接后继续收信。");
        const reply = letterFromReply(page.value.items, id, runId, currentRun()?.status ?? status);
        if (reply === "incomplete") return stop("没能读到完整的信，请到写信会话查看。", false);
        if (reply) return showLetter(reply);
      }
      if (remaining-- <= 0) return stop("信还没送到，稍后可以继续收信，无需重新发送。");
      this.pollTimer = setTimeout(() => { void poll(); }, 2500);
    };

    const off = runs.subscribe(() => {
      if (!active() || !this.data.receiving) return;
      const current = currentRun();
      if (!current || current.conversationId !== id) return;
      if (current.status !== "running") {
        if (this.pollTimer !== null) {
          clearTimeout(this.pollTimer);
          void poll();
        }
      } else if (refreshTimer === null) {
        refreshTimer = setTimeout(() => { refreshTimer = null; paintStream(); }, 80);
      }
    });
    this.unwatchLetter = () => {
      off();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
    await poll();
  },

  toggleFollow() {
    const { stream, followStream } = this.data;
    this.setData({ followStream: !followStream, streamTop: stream.length * 100 });
  },

  toggleQuote(event: DatasetEventLike) {
    const { letter, poster } = this.data;
    if (!letter || poster) return;
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ letter: toggleLetterQuote(letter, index) });
  },

  openPicker() {
    const { style, loading, receiving, letter, picker, poster } = this.data;
    if (style !== "letter" || loading || receiving || letter || picker || poster) return;
    this.setData({ picker: quotePicker() }, top);
  },

  editSource(event: InputEventLike) {
    const { picker, poster } = this.data;
    if (!picker || poster) return;
    const selected = picker.options.filter(item => item.checked).map(item => item.text);
    this.setData({ picker: quotePicker(event.detail.value, selected) });
  },

  selectQuotes(event: { detail: { value: string[] } }) {
    const { picker, poster } = this.data;
    if (!picker || poster) return;
    this.setData({ picker: quotePicker(picker.draft, event.detail.value) });
  },

  openPoster() {
    const { year, picker, letter } = this.data;
    const selection = picker ?? letter;
    if (!selection || this.data.poster) return;
    const poster = letterPoster(year, selection.text);
    if (poster) this.renderPoster(poster);
  },

  previewSummary() {
    const { poster, evaluating, posterReady, drawing } = this.data;
    if (poster?.style !== "summary" || !evaluating || !posterReady || drawing) return;
    // Keep polling the same request. The preview can still receive the inscription.
    this.setData({ waitForSummary: false }, top);
  },

  renderPoster(poster: YearPoster, waitForSummary = false) {
    this.invalidate();
    const run = this.generation;
    this.setData({ poster, loading: false, drawing: true, waitForSummary }, () => {
      if (run !== this.generation) return;
      top();
      wx.createSelectorQuery().in(this).select("#year-poster").node().exec(results => {
        if (run !== this.generation) return;
        const canvas: WechatMiniprogram.Canvas | undefined = results[0]?.node;
        if (!canvas) {
          this.setData({ drawing: false, waitForSummary: false, posterError: "海报绘制失败，请返回后重新制作。" });
          return;
        }
        this.canvas = canvas;
        if (poster.style !== "summary") this.updatePoster(poster);
        const paint = (assets: PosterAssets) => {
          if (run !== this.generation || !this.data.poster) return;
          this.assets = assets;
          this.updatePoster(this.data.poster);
        };
        // The temporary LAN relay has no WeChat app credentials to generate a release code.
        const session = getAppSession();
        const codeSource = isDemoSessionActive() || isDevDesktopLanSession(session) ? null : session;
        void posterAssets(canvas, poster, codeSource, paint, this.data.writer.avatar).then(assets => {
          if (run !== this.generation) return;
          paint(assets);
          this.setData({ drawing: false, hasCode: !!assets.code });
        });
      });
    });
  },

  editPoster(event: InputEventLike) {
    const { poster, saving } = this.data;
    if (!poster || saving) return undefined;
    const limit = poster.style === "summary" ? SIGNATURE_LIMIT : this.data.quoteLimit;
    const text = Array.from(event.detail.value).slice(0, limit).join("");
    this.updatePoster({ ...poster, text });
    return event.detail.value === text ? undefined : text;
  },

  editPhrase(event: InputEventLike) {
    const { poster, saving } = this.data;
    if (poster?.style !== "summary" || !poster.word || saving) return;
    const phrase = Array.from(event.detail.value).slice(0, PHRASE_LIMIT).join("");
    this.updatePoster({ ...poster, phrase });
    return phrase === event.detail.value ? undefined : phrase;
  },

  editCredit(event: InputEventLike & DatasetEventLike) {
    const { poster, saving, credit } = this.data;
    const field = event.currentTarget.dataset.field;
    if (!poster || saving || (field !== "model" && field !== "agent")) return;
    const value = event.detail.value;
    const writer = this.data.writer;
    const avatar = field === "model" ? credit.avatar : value.trim() === writer.agent ? writer.avatar : "";
    this.updatePoster(poster, { ...credit, [field]: value, avatar });
  },

  updatePoster(poster: YearPoster, nextCredit?: typeof emptyPoster.credit) {
    const credit = nextCredit ?? this.data.credit;
    try {
      if (!this.canvas) throw new Error("canvas unavailable");
      drawPoster(this.canvas, poster, credit, this.assets);
      const posterReady = poster.style === "summary" || !!poster.text.trim();
      this.setData({ poster, credit, posterHeight: this.canvas.height, quoteLength: Array.from(poster.text).length,
        posterReady, posterError: this.data.saving ? this.data.posterError : "" });
    } catch {
      this.setData({ posterReady: false, waitForSummary: false, posterError: "海报绘制失败，请返回后重新制作。" });
    }
  },

  closePoster() {
    if (this.data.saving) return;
    if (this.data.poster?.style === "summary") return this.reset();
    this.invalidate();
    const picker = this.data.poster ? this.data.picker : null;
    const credit = picker || this.data.letter ? this.data.credit : emptyPoster.credit;
    this.setData({ ...emptyPoster, picker, credit }, top);
  },

  async savePoster() {
    if (!this.canvas || this.data.drawing || !this.data.posterReady || this.data.saving) return;
    const run = this.generation;
    const waitingForWord = this.data.evaluating;
    this.setData({ saving: true, posterError: "", needsAlbumPermission: false });
    try {
      const filePath = await exportPoster(this.canvas);
      if (run !== this.generation) return;
      await wx.saveImageToPhotosAlbum({ filePath });
      if (run === this.generation) getPageRuntime().showToast({ title: "已保存到相册", icon: "success" });
    } catch (error) {
      if (run !== this.generation) return;
      const message = (error as WechatMiniprogram.GeneralCallbackResult)?.errMsg ?? "";
      if (/cancel/i.test(message)) return;
      const denied = /auth deny|auth denied|authorize|permission|access denied/i.test(message);
      this.setData({
        needsAlbumPermission: denied,
        posterError: denied ? "请允许保存到相册，返回后再次点击保存。" : "未能保存海报，请稍后重试。"
      });
    } finally {
      if (run === this.generation) {
        // Keep the canvas stable while exporting the version the user chose.
        const { poster } = this.data;
        if (waitingForWord && poster?.style === "summary" && poster.word) this.updatePoster(poster);
        this.setData({ saving: false });
      }
    }
  },

  onShareAppMessage() {
    const { year } = this.data;
    return {
      title: `${year} 年度回顾 · AI 会用哪个字形容你的这一年？`,
      path: `/pages/year-review/year-review?year=${year}`,
      imageUrl: "/assets/icons/brand-app-icon.png"
    };
  }
});
