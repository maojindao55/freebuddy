import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { drawPoster, exportPoster, makePoster, quotePicker, QUOTE_LIMIT, type YearPoster } from "../../services/yearPoster";
import { getAppSession } from "../../services/appSession";
import { chatRoute } from "../../services/pageViews";
import { attachPageTheme } from "../../services/theme";
import { buildYearReview, yearLetterPrompt, type YearReview } from "../../services/yearReview";

const cover = "/assets/icons/brand-app-icon.png";
const emptyPoster = {
  picker: null as ReturnType<typeof quotePicker> | null,
  poster: null as YearPoster | null,
  posterReady: false,
  quoteLength: 0,
  credit: { model: "", agent: "" },
  saving: false,
  posterError: "",
  needsAlbumPermission: false
};

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    year: new Date().getFullYear(),
    style: "roast" as "roast" | "letter",
    prompt: "",
    showPrompt: false,
    letterChat: "",
    loading: false,
    progress: "",
    error: "",
    report: null as YearReview | null,
    preview: false,
    ...emptyPoster,
    quoteLimit: QUOTE_LIMIT,
    cover
  },
  canvas: null as WechatMiniprogram.Canvas | null,
  generation: 0,
  unsubscribe: null as (() => void) | null,

  onShow() {
    const session = getAppSession();
    const { auth, connection } = session;
    let host = connection.getHostId();
    const check = () => {
      const state = auth.getState();
      const nextHost = connection.getHostId();
      if (session !== getAppSession() || host !== nextHost || state.mode !== "wechat" || !state.hasCredential || state.status !== "signedIn") {
        host = nextHost;
        this.reset();
      }
    };
    const offTheme = attachPageTheme(patch => this.setData(patch));
    const offAuth = auth.subscribe(check);
    const offHost = connection.stores.host.subscribe(check);
    this.unsubscribe = () => { offTheme(); offAuth(); offHost(); };
    const year = new Date().getFullYear();
    this.setData({ year, prompt: yearLetterPrompt(year) });
  },

  onHide() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.reset();
  },

  onUnload() {
    this.generation++;
    this.unsubscribe?.();
    this.unsubscribe = null;
  },

  reset() {
    this.generation++;
    this.canvas = null;
    this.setData({ ...emptyPoster, loading: false, progress: "", error: "", preview: false, report: null, showPrompt: false, letterChat: "" });
  },

  selectStyle(event: DatasetEventLike) {
    const style = event.currentTarget.dataset.style;
    if (this.data.loading || this.data.style === style || (style !== "letter" && style !== "roast")) return;
    this.reset();
    this.setData({ style });
  },

  togglePrompt() {
    this.setData({ showPrompt: !this.data.showPrompt });
  },

  openLetter() {
    const run = this.generation;
    getPageRuntime().navigateTo(chatRoute(this.data.letterChat), () => {
      if (run === this.generation) this.setData({ loading: false, error: "未能打开会话，请重试。不会重复发送写信请求。" });
    });
  },

  async generate() {
    if (this.data.loading) return;
    const letter = this.data.style === "letter";
    if (letter && this.data.letterChat) {
      this.openLetter();
      return;
    }
    this.reset();
    const session = getAppSession();
    const { auth, connection } = session;
    const state = auth.getState();
    if (state.mode !== "wechat" || !state.hasCredential || state.status !== "signedIn") {
      this.setData({ error: letter ? "请先用微信登录，再请管家写信。" : "请先用微信登录，再生成真实会话画像。" });
      return;
    }
    const host = connection.getHostId();
    if (!host || connection.getSnapshot().status !== "online") {
      this.setData({ error: "请在「我的」连接电脑后重试。" });
      return;
    }
    const run = this.generation;
    const active = () => {
      const current = auth.getState();
      return run === this.generation && session === getAppSession() && connection.getHostId() === host &&
        current.mode === "wechat" && current.hasCredential && current.status === "signedIn";
    };
    if (letter) {
      if (!connection.canWrite()) {
        this.setData({ error: "当前电脑暂时不能发送消息，请检查连接和权限。" });
        return;
      }
      this.setData({ loading: true, progress: "正在打开管家会话…" });
      try {
        const chat = await connection.butler.ensureSession({ createNew: true });
        if (!active()) return;
        if (!chat.ok || !chat.created || !connection.canWrite()) {
          this.setData({ loading: false, error: chat.ok ? "无法在新会话写信，请稍后重试。" : chat.message });
          return;
        }
        const id = chat.conversationId;
        this.setData({ letterChat: id, progress: "正在发送写信请求…" });
        connection.sends.setDraft(id, this.data.prompt);
        const outcome = await connection.sends.send(id);
        if (!active()) return;
        if (!outcome.started) {
          this.setData({ loading: false, error: outcome.reason || "请求未发送，请在管家会话中确认。" });
          return;
        }
        void connection.state.loadConversations(true);
        this.openLetter();
      } catch {
        if (active()) this.setData({ loading: false, error: this.data.letterChat
          ? "发送结果未确认，请打开会话查看。" : "无法连接管家，请稍后重试。" });
      }
      return;
    }
    this.setData({ loading: true, progress: "正在整理会话…" });
    try {
      const report = await buildYearReview(connection.reads, new Date(), active, (done, total) => {
        if (active()) this.setData({ progress: `已查看 ${done} / ${total} 个会话` });
      });
      if (active() && report) {
        this.setData({ report, loading: false, year: report.year });
        return;
      }
    } catch {
      if (active()) this.setData({ error: "没有读完会话，请检查电脑连接后重试。" });
    }
    if (this.generation === run) {
      this.generation++;
      this.setData({ loading: false });
    }
  },

  openPicker() {
    const { style, report, loading, picker } = this.data;
    if (loading || picker || (style === "roast" && !report?.ready)) return;
    this.setData({ picker: quotePicker(style, report), preview: false }, () => {
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    });
  },

  editSource(event: InputEventLike) {
    const { style, report, picker, poster } = this.data;
    if (!picker || poster) return;
    const selected = picker.options.filter(item => item.checked).map(item => item.text);
    this.setData({ picker: quotePicker(style, report, event.detail.value, selected) });
  },

  selectQuotes(event: { detail: { value: string[] } }) {
    const { style, report, picker, poster } = this.data;
    if (!picker || poster) return;
    this.setData({ picker: quotePicker(style, report, picker.draft, event.detail.value) });
  },

  openPoster() {
    const { style, year, report, picker } = this.data;
    if (!picker || this.data.poster) return;
    const poster = makePoster(style, year, report, picker.text);
    if (!poster) return;
    const run = ++this.generation;
    this.setData({ poster }, () => {
      if (run !== this.generation) return;
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      wx.createSelectorQuery().in(this).select("#year-poster").node().exec(results => {
        if (run !== this.generation) return;
        this.canvas = results[0]?.node ?? null;
        this.updatePoster(poster);
      });
    });
  },

  editPoster(event: InputEventLike) {
    const { poster, saving } = this.data;
    if (!poster || saving) return;
    const text = Array.from(event.detail.value).slice(0, QUOTE_LIMIT).join("");
    this.updatePoster({ ...poster, text });
  },

  editCredit(event: InputEventLike & DatasetEventLike) {
    const { poster, saving, credit } = this.data;
    const field = event.currentTarget.dataset.field;
    if (!poster || saving || (field !== "model" && field !== "agent")) return;
    this.updatePoster(poster, { ...credit, [field]: event.detail.value });
  },

  updatePoster(poster: YearPoster, nextCredit?: typeof emptyPoster.credit) {
    const credit = nextCredit ?? this.data.credit;
    try {
      if (!this.canvas) throw new Error("canvas unavailable");
      drawPoster(this.canvas, poster, credit);
      this.setData({ poster, credit, quoteLength: Array.from(poster.text).length, posterReady: !!poster.text.trim(), posterError: "" });
    } catch {
      this.setData({ posterReady: false, posterError: "海报绘制失败，请返回后重新制作。" });
    }
  },

  closePoster() {
    if (this.data.saving) return;
    this.generation++;
    this.canvas = null;
    const picker = this.data.poster ? this.data.picker : null;
    const credit = picker ? this.data.credit : emptyPoster.credit;
    this.setData({ ...emptyPoster, picker, credit }, () => wx.pageScrollTo({ scrollTop: 0, duration: 0 }));
  },

  async savePoster() {
    if (!this.canvas || !this.data.posterReady || this.data.saving) return;
    const run = this.generation;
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
      if (run === this.generation) this.setData({ saving: false });
    }
  },

  previewShare() {
    if (this.data.report?.ready && !this.data.picker) this.setData({ preview: true });
  },

  cancelShare() {
    this.setData({ preview: false });
  },

  onShareAppMessage(event) {
    const title = event.from === "button" && this.data.preview && this.data.report?.shareTitle;
    return { title: title || "FreeBuddy · 这一年，AI 眼里的你", path: "/pages/index/index", imageUrl: cover };
  }
});
