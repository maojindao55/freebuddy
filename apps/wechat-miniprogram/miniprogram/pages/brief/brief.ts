/**
 * Dedicated Daily Work Brief page (`pages/brief/brief`).
 */

import {
  getPageRuntime,
  type DatasetEventLike,
  type InputEventLike
} from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { setChangedPageData } from "../../services/pagePatch";
import { readBriefDate } from "../../services/pageViews";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import {
  createBriefController,
  type BriefController,
  type BriefPageData
} from "./controller";

type PageData = BriefPageData & ThemePageData;

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    banner: {
      status: "signedOut",
      tone: "neutral",
      label: "",
      detail: "",
      canReconnect: false,
      needsCredential: true,
      terminal: true,
      floating: false
    },
    activeDate: "",
    activeDateLabel: "",
    todayDate: "",
    yesterdayDate: "",
    unsupported: false,
    offlineCached: false,
    offlineHint: "",
    datePills: [],
    viewMode: "loading",
    canReload: false,
    isGenerating: false,
    isRegenerating: false,
    showGenerate: false,
    canGenerate: false,
    generateLabel: "生成简报",
    canCopy: false,
    headline: "",
    summary: "",
    metrics: [],
    metricsLine: "",
    tokenHint: "",
    hasFootprint: false,
    agents: [],
    warningText: "",
    errorText: "",
    followUpItems: [],
    doneItems: [],
    doneCount: 0,
    extraDoneCount: 0,
    doneExpanded: false,
    hasSources: false,
    sourcesExpanded: false,
    returnedItemId: "",
    sourceLabel: "",
    updatedText: ""
  } as PageData,

  controller: null as BriefController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad(query: Record<string, unknown>) {
    const session = getAppSession();
    this.controller = createBriefController({
      connection: session.connection,
      runtime: getPageRuntime(),
      initialDate: readBriefDate(query),
      setData: (data) => setChangedPageData(this, data)
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => setChangedPageData(this, patch));
    this.controller?.start();
  },

  onHide() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onUnload() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onPullDownRefresh() {
    void this.controller?.refresh();
  },

  onReconnect() {
    this.controller?.reconnect();
  },

  onSelectDate(event: DatasetEventLike) {
    this.controller?.selectDate(event?.currentTarget?.dataset?.date);
  },

  onPickDate(event: InputEventLike) {
    this.controller?.pickDate(event?.detail?.value);
  },

  onCopyPlainText() {
    void this.controller?.copyPlainText();
  },

  onCopyFullText() {
    void this.controller?.copyPlainText("full");
  },

  onToggleDone() {
    this.controller?.toggleDone();
  },

  onToggleSources() {
    this.controller?.toggleSources();
  },

  onCopyMarkdown() {
    void this.controller?.copyMarkdown();
  },

  onGenerateBrief() {
    void this.controller?.generate();
  },

  onReloadBrief() {
    void this.controller?.reloadDetail();
  },

  onOpenItem(event: DatasetEventLike) {
    const dataset = event?.currentTarget?.dataset ?? {};
    this.controller?.openItem(dataset.conversation, dataset.message, dataset.item);
  }
});
