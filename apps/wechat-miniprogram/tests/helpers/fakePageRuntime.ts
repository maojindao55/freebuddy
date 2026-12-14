/** Recording `PageRuntime` double. Lives under `tests/` so it can never reach a bundle. */

import type { ConfirmOptions, PageRuntime, ToastOptions } from "../../miniprogram/platform/pageRuntime";

export interface RecordedRuntime extends PageRuntime {
  readonly toasts: readonly string[];
  readonly toastOptions: readonly ToastOptions[];
  readonly navigations: readonly string[];
  readonly backs: readonly number[];
  readonly relaunches: readonly string[];
  readonly tabSwitches: readonly string[];
  readonly tabBadges: ReadonlyArray<{ readonly index: number; readonly count: number }>;
  readonly scrolledSelectors: readonly string[];
  readonly confirms: readonly ConfirmOptions[];
  readonly copiedTexts: readonly string[];
  pullDownStops(): number;
  scrollToBottomCount(): number;
  vibrateShortCount(): number;
  /** Answer used by `showConfirm`. Defaults to `true` so destructive flows can be exercised. */
  confirmResult: boolean;
}

export function createRecordingPageRuntime(): RecordedRuntime {
  const toasts: ToastOptions[] = [];
  const navigations: string[] = [];
  const backs: number[] = [];
  const relaunches: string[] = [];
  const tabSwitches: string[] = [];
  const tabBadges: Array<{ index: number; count: number }> = [];
  const scrolledSelectors: string[] = [];
  const confirms: ConfirmOptions[] = [];
  const copiedTexts: string[] = [];
  let pullDownStopCount = 0;
  let scrollBottomCount = 0;
  let vibrateCount = 0;
  let confirmResult = true;

  return {
    toastOptions: toasts,
    navigations,
    backs,
    relaunches,
    tabSwitches,
    tabBadges,
    scrolledSelectors,
    confirms,
    copiedTexts,

    get toasts() {
      return toasts.map((toast) => toast.title);
    },

    get confirmResult() {
      return confirmResult;
    },

    set confirmResult(value: boolean) {
      confirmResult = value;
    },

    navigateTo(url) {
      navigations.push(url);
    },

    navigateBack(delta) {
      backs.push(delta ?? 1);
    },

    reLaunch(url) {
      relaunches.push(url);
    },

    switchTab(url) {
      tabSwitches.push(url);
    },

    setTabBarBadge(index, count) {
      tabBadges.push({ index, count });
    },

    scrollToBottom() {
      scrollBottomCount += 1;
    },

    scrollToSelector(selector) {
      scrolledSelectors.push(selector);
    },

    vibrateShort() {
      vibrateCount += 1;
    },

    showToast(options) {
      toasts.push(options);
    },

    async showConfirm(options) {
      confirms.push(options);
      return confirmResult;
    },

    stopPullDownRefresh() {
      pullDownStopCount += 1;
    },

    pullDownStops() {
      return pullDownStopCount;
    },

    scrollToBottomCount() {
      return scrollBottomCount;
    },

    vibrateShortCount() {
      return vibrateCount;
    },

    async copyText(text) {
      copiedTexts.push(text);
      return true;
    }
  };
}
