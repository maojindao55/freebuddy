/**
 * Dedicated Daily Work Brief page controller (`pages/brief/brief`).
 */

import type { PageRuntime } from "../../platform/pageRuntime";
import type { AdminConnection } from "../../services/adminConnection";
import {
  buildBriefPageView,
  formatRemoteBriefMarkdown,
  formatRemoteBriefPlainText,
  localDateKeyFromMs,
  type BriefPageView
} from "../../services/briefView";
import { createChatNavigation } from "../../services/chatNavigation";
import { subscribeConnectionStatus } from "../../services/pageSubscriptions";
import { buildConnectionBanner, type ConnectionBanner } from "../../services/pageViews";

const BRIEF_DATE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

export interface BriefPageData extends BriefPageView {
  readonly banner: ConnectionBanner;
  readonly sourcesExpanded: boolean;
  readonly returnedItemId: string;
}

export interface BriefControllerOptions {
  readonly connection: AdminConnection;
  readonly runtime: PageRuntime;
  readonly initialDate?: string | null;
  readonly setData: (data: BriefPageData) => void;
  readonly nowMs?: () => number;
}

export interface BriefController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): Promise<void>;
  reloadDetail(): Promise<void>;
  selectDate(localDate: unknown): void;
  pickDate(localDate: unknown): void;
  toggleDone(): void;
  toggleSources(): void;
  copyPlainText(mode?: "short" | "full"): Promise<void>;
  copyMarkdown(): Promise<void>;
  generate(): Promise<void>;
  openItem(conversationId: unknown, messageId?: unknown, itemId?: unknown): void;
  reconnect(): void;
}

export function createBriefController(options: BriefControllerOptions): BriefController {
  const { connection, runtime } = options;
  const chatNavigation = createChatNavigation(runtime);
  const briefFlow = connection.brief;
  const nowMs = options.nowMs ?? Date.now;
  const initialToday = localDateKeyFromMs(nowMs());
  let activeDate =
    typeof options.initialDate === "string" &&
    BRIEF_DATE_PATTERN.test(options.initialDate) &&
    options.initialDate <= initialToday
      ? options.initialDate
      : initialToday;

  let started = false;
  let doneExpanded = false;
  let sourcesExpanded = false;
  let openedItemId = "";
  let returnedItemId = "";
  let readingHost = connection.getHostId();
  function resetReadingState(): void {
    doneExpanded = false;
    sourcesExpanded = false;
    openedItemId = "";
    returnedItemId = "";
  }
  let lastStatus = connection.stores.connection.getState().status;
  let unsubscribeBrief: (() => void) | null = null;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;

  function todayDate(): string {
    return localDateKeyFromMs(nowMs());
  }

  function build(): BriefPageData {
    const connState = connection.stores.connection.getState();
    const hostId = connection.getHostId();
    if (readingHost !== hostId) {
      readingHost = hostId;
      resetReadingState();
    }
    const today = todayDate();
    if (activeDate > today) {
      activeDate = today;
      resetReadingState();
    }
    const pageView = buildBriefPageView(briefFlow.getState(), {
      activeDate,
      todayDate: today,
      isOnline: connState.status === "online",
      canWrite: connection.canWrite(),
      hasHost: hostId !== null,
      doneExpanded
    });
    return {
      ...pageView,
      sourcesExpanded,
      returnedItemId,
      banner: buildConnectionBanner(connState)
    };
  }

  function render(): void {
    if (!started) {
      return;
    }
    options.setData(build());
  }

  async function loadCurrent(force: boolean): Promise<void> {
    await Promise.all([
      briefFlow.refreshList({ force }),
      briefFlow.refreshDetail(activeDate, { force })
    ]);
  }

  function setActiveDate(rawDate: unknown): void {
    if (typeof rawDate !== "string" || !BRIEF_DATE_PATTERN.test(rawDate)) {
      return;
    }
    const today = todayDate();
    if (rawDate > today) {
      runtime.showToast({ title: "不能查看未来日期的简报", icon: "none" });
      return;
    }
    if (rawDate === activeDate) {
      return;
    }
    activeDate = rawDate;
    resetReadingState();
    if (connection.stores.connection.getState().status === "online") {
      void briefFlow.refreshDetail(activeDate);
    }
    render();
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      void loadCurrent(false);
    }
    render();
  }

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      returnedItemId = openedItemId;
      openedItemId = "";
      lastStatus = connection.stores.connection.getState().status;
      unsubscribeBrief = briefFlow.subscribe(render);
      unsubscribeConnection = subscribeConnectionStatus(connection.stores.connection, handleConnectionChange);
      unsubscribeHost = connection.stores.host.subscribe(render);
      void loadCurrent(false);
      render();
    },

    stop() {
      started = false;
      chatNavigation.reset();
      unsubscribeBrief?.();
      unsubscribeBrief = null;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
    },

    render,

    async refresh() {
      try {
        await loadCurrent(true);
      } finally {
        runtime.stopPullDownRefresh();
      }
    },

    async reloadDetail() {
      if (started && build().canReload) {
        await briefFlow.refreshDetail(activeDate, { force: true });
      }
    },

    selectDate(localDate) {
      if (!started) return;
      setActiveDate(localDate);
    },

    pickDate(localDate) {
      if (!started) return;
      setActiveDate(localDate);
    },

    toggleDone() {
      if (!started || !build().extraDoneCount) return;
      doneExpanded = !doneExpanded;
      render();
    },

    toggleSources() {
      if (!started || !build().hasSources) return;
      sourcesExpanded = !sourcesExpanded;
      render();
    },

    async copyPlainText(mode = "short") {
      if (!started) return;
      const view = build();
      const detail = briefFlow.getState().details[view.activeDate];
      if (!view.canCopy || !detail) {
        return;
      }
      const text = formatRemoteBriefPlainText(detail, todayDate(), mode);
      const copied = runtime.copyText ? await runtime.copyText(text) : false;
      runtime.showToast({
        title: copied ? (mode === "full" ? "已复制完整简报" : "已复制精简日报") : "复制失败，请稍后重试",
        icon: copied ? "success" : "none"
      });
    },

    async copyMarkdown() {
      if (!started) return;
      const view = build();
      const detail = briefFlow.getState().details[view.activeDate];
      if (!view.canCopy || !detail) {
        return;
      }
      const markdown = formatRemoteBriefMarkdown(detail, todayDate());
      const copied = runtime.copyText ? await runtime.copyText(markdown) : false;
      runtime.showToast({
        title: copied ? "已复制 Markdown" : "复制失败，请稍后重试",
        icon: copied ? "success" : "none"
      });
    },

    async generate() {
      if (!started) return;
      const view = build();
      if (!view.canGenerate || view.isGenerating) {
        return;
      }
      const detail = briefFlow.getState().details[view.activeDate];
      const force = Boolean(detail && detail.status !== "idle");
      const outcome = await briefFlow.generate(view.activeDate, force);
      if (!outcome.ok && outcome.message) {
        runtime.showToast({ title: outcome.message, icon: "none" });
      }
      render();
    },

    openItem(conversationId, messageId, itemId) {
      if (!started || typeof conversationId !== "string" || conversationId.length === 0) {
        return;
      }
      const view = build();
      const allItems = [...view.followUpItems, ...view.doneItems];
      const item = allItems.find((entry) =>
        entry.canJump && entry.conversationId === conversationId &&
        (itemId ? entry.itemId === itemId : !messageId || entry.startMessageId === messageId)
      );
      if (!item) {
        return;
      }
      chatNavigation.open(item.conversationId, {
        messageId: item.startMessageId || undefined,
        beforeOpen: () => {
          openedItemId = item.itemId;
          returnedItemId = "";
          render();
          connection.markConversationRead(item.conversationId);
        },
        onFail: () => { openedItemId = ""; }
      });
    },

    reconnect() {
      if (!started) return;
      const view = build();
      if (view.banner.canReconnect) {
        connection.connect("用户手动重连");
      }
    }
  };
}
