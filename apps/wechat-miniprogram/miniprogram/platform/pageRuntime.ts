/**
 * Page/navigation seam.
 *
 * Pages need navigation, a toast and a confirmation. Keeping those calls
 * behind one small interface means a page controller can be unit-tested in Node with a recording
 * double, exactly like the transport and RPC layers, and the number of `wx` entry points stays
 * countable: `platform/wechatApi.ts` owns login/storage/request/socket/network, this file owns
 * navigation and user-facing UI.
 *
 * Nothing here is allowed to carry secret material: a confirmation or toast only ever receives
 * text a page already renders, and the interface has no "open arbitrary URL" or "navigate to a
 * caller-supplied host" method, so a page cannot be tricked into leaving the configured Relay.
 */

export type ToastIcon = "none" | "success" | "error";

export interface ToastOptions {
  readonly title: string;
  readonly icon?: ToastIcon;
}

export interface ConfirmOptions {
  readonly title: string;
  readonly content: string;
  readonly confirmText?: string;
  readonly cancelText?: string;
}

export interface ScrollToBottomOptions {
  readonly immediate?: boolean;
  readonly force?: boolean;
}

export interface PageRuntime {
  /** Pushes a mini-program route. Best effort: a full page stack fails quietly, as WeChat does. */
  navigateTo(url: string): void;
  navigateBack(delta?: number): void;
  reLaunch(url: string): void;
  switchTab(url: string): void;
  setTabBarBadge?(index: number, count: number): void;
  scrollToBottom?(options?: ScrollToBottomOptions): void;
  scrollToSelector?(selector: string): void;
  vibrateShort?(): void;
  showToast(options: ToastOptions): void;
  showConfirm(options: ConfirmOptions): Promise<boolean>;
  stopPullDownRefresh(): void;
  setNavigationBarTitle?(title: string): void;
  applyThemeChrome?(theme: "light" | "dark"): void;
  copyText?(text: string): Promise<boolean>;
}

/** Structural subset of the global `wx` object this module calls. */
export interface WxPageLike {
  navigateTo(option: { url: string; fail?: (error: { errMsg: string }) => void }): void;
  navigateBack(option?: { delta?: number }): void;
  reLaunch(option: { url: string }): void;
  switchTab(option: { url: string; fail?: (error: { errMsg: string }) => void }): void;
  setTabBarStyle?(option: {
    color?: string;
    selectedColor?: string;
    backgroundColor?: string;
    borderStyle?: "black" | "white";
    fail?: (error: { errMsg: string }) => void;
  }): void;
  setTabBarItem?(option: {
    index: number;
    text?: string;
    iconPath?: string;
    selectedIconPath?: string;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  setTabBarBadge?(option: {
    index: number;
    text: string;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  removeTabBarBadge?(option: {
    index: number;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  pageScrollTo?(option: {
    scrollTop?: number;
    selector?: string;
    duration?: number;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  vibrateShort?(option?: {
    type?: "heavy" | "medium" | "light";
    fail?: (error: { errMsg: string }) => void;
  }): void;
  showToast(option: { title: string; icon?: string; duration?: number }): void;
  showModal(option: {
    title?: string;
    content?: string;
    confirmText?: string;
    cancelText?: string;
    success?: (result: { confirm: boolean; cancel: boolean }) => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  stopPullDownRefresh(option?: { fail?: (error: { errMsg: string }) => void }): void;
  setNavigationBarTitle?(option: { title: string; fail?: (error: { errMsg: string }) => void }): void;
  setNavigationBarColor?(option: {
    frontColor: string;
    backgroundColor: string;
    animation?: { duration?: number; timingFunc?: string };
    fail?: (error: { errMsg: string }) => void;
  }): void;
  setBackgroundColor?(option: {
    backgroundColor?: string;
    backgroundColorTop?: string;
    backgroundColorBottom?: string;
    fail?: (error: { errMsg: string }) => void;
  }): void;
  setBackgroundTextStyle?(option: {
    textStyle: "dark" | "light";
    fail?: (error: { errMsg: string }) => void;
  }): void;
  setClipboardData?(option: {
    data: string;
    success?: () => void;
    fail?: (error: { errMsg: string }) => void;
  }): void;
}

const DEFAULT_TOAST_DURATION_MS = 2_000;

/** Minimal structural shapes for the page events the read-only pages actually handle. */
export interface InputEventLike {
  readonly detail: { readonly value: string };
}

export interface DatasetEventLike {
  readonly currentTarget: { readonly dataset: Record<string, unknown> };
}

export function createWechatPageRuntime(host: WxPageLike): PageRuntime {
  return {
    navigateTo(url) {
      // A navigation failure must not throw inside an event handler: WeChat already surfaces its
      // own error to the operator (usually the 10-level page stack limit).
      host.navigateTo({ url, fail: () => undefined });
    },

    navigateBack(delta) {
      host.navigateBack(delta === undefined ? {} : { delta });
    },

    reLaunch(url) {
      host.reLaunch({ url });
    },

    switchTab(url) {
      host.switchTab({ url, fail: () => undefined });
    },

    setTabBarBadge(index, count) {
      try {
        if (count > 0) {
          host.setTabBarBadge?.({
            index,
            text: count > 99 ? "99+" : String(count),
            fail: () => undefined
          });
        } else {
          host.removeTabBarBadge?.({
            index,
            fail: () => undefined
          });
        }
      } catch {
        // Best-effort native tab bar badge update.
      }
    },

    scrollToBottom(options) {
      host.pageScrollTo?.({
        scrollTop: 999999,
        duration: options?.immediate ? 0 : 120,
        fail: () => undefined,
      });
    },

    scrollToSelector(selector) {
      host.pageScrollTo?.({
        selector,
        duration: 220,
        fail: () => undefined
      });
    },

    vibrateShort() {
      try {
        host.vibrateShort?.({ type: "light", fail: () => undefined });
      } catch {
        // Best-effort haptic tick feedback.
      }
    },

    showToast(options) {
      host.showToast({
        title: options.title,
        icon: options.icon ?? "none",
        duration: DEFAULT_TOAST_DURATION_MS
      });
    },

    showConfirm(options) {
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean): void => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        try {
          // WeChat rejects explicitly undefined values for optional button labels.
          host.showModal({
            title: options.title,
            content: options.content,
            ...(options.confirmText === undefined ? {} : { confirmText: options.confirmText }),
            ...(options.cancelText === undefined ? {} : { cancelText: options.cancelText }),
            success: (result) => settle(result.confirm === true),
            // A modal that cannot be shown must not approve a destructive action.
            fail: () => settle(false)
          });
        } catch {
          settle(false);
        }
      });
    },

    stopPullDownRefresh() {
      host.stopPullDownRefresh({ fail: () => undefined });
    },

    setNavigationBarTitle(title) {
      try {
        host.setNavigationBarTitle?.({ title, fail: () => undefined });
      } catch {
        // Unsupported in older runtimes.
      }
    },

    applyThemeChrome(theme) {
      const dark = theme === "dark";
      const backgroundColor = dark ? "#0a0d14" : "#f8fafc";
      try {
        host.setNavigationBarColor?.({
          frontColor: dark ? "#ffffff" : "#000000",
          backgroundColor,
          fail: () => undefined
        });
      } catch {
        // Best-effort native navigation chrome update.
      }
      try {
        host.setBackgroundColor?.({
          backgroundColor,
          backgroundColorTop: backgroundColor,
          backgroundColorBottom: backgroundColor,
          fail: () => undefined
        });
      } catch {
        // Best-effort native background color update.
      }
      try {
        host.setBackgroundTextStyle?.({
          textStyle: dark ? "light" : "dark",
          fail: () => undefined
        });
      } catch {
        // Best-effort native background text style update.
      }
      try {
        host.setTabBarStyle?.({
          color: dark ? "#8b95a7" : "#64748b",
          selectedColor: dark ? "#34d399" : "#059669",
          backgroundColor: dark ? "#0f141f" : "#ffffff",
          borderStyle: dark ? "white" : "black",
          fail: () => undefined
        });
      } catch {
        // Best-effort native tab bar chrome update.
      }
      const suffix = dark ? "dark" : "light";
      (["overview", "conversations", "settings"] as const).forEach((name, index) => {
        try {
          host.setTabBarItem?.({
            index,
            iconPath: `assets/tabbar/${name}-${suffix}.png`,
            selectedIconPath: `assets/tabbar/${name}-active-${suffix}.png`,
            fail: () => undefined
          });
        } catch {
          // Best-effort native tab bar icon update.
        }
      });
    },

    copyText(text) {
      return new Promise<boolean>((resolve) => {
        if (typeof host.setClipboardData !== "function") {
          resolve(false);
          return;
        }
        try {
          host.setClipboardData({
            data: text,
            success: () => resolve(true),
            fail: () => resolve(false)
          });
        } catch {
          resolve(false);
        }
      });
    }
  };
}

let injected: PageRuntime | null = null;

function resolveGlobalWx(): WxPageLike {
  const globalWithWx = globalThis as unknown as { wx?: WxPageLike };
  if (!globalWithWx.wx) {
    throw new Error("wx is unavailable; inject a PageRuntime implementation instead");
  }
  return globalWithWx.wx;
}

export function setPageRuntime(runtime: PageRuntime | null): void {
  injected = runtime;
}

export function getPageRuntime(): PageRuntime {
  if (!injected) {
    injected = createWechatPageRuntime(resolveGlobalWx());
  }
  return injected;
}

export function resetPageRuntime(): void {
  injected = null;
}
