import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { createWechatPageRuntime } from "../miniprogram/platform/pageRuntime";
import { createWechatApi, type WechatApi } from "../miniprogram/platform/wechatApi";
import {
  THEME_STORAGE_KEY,
  attachPageTheme,
  createThemeStore,
  type ThemePageData
} from "../miniprogram/services/theme";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createFakeWechatApi } from "./helpers/fakeWechatApi";
import { createFakeWechatHost } from "./helpers/fakeWechatHost";
import { REPO_ROOT } from "./helpers/paths";

function themeApiFixture(options: {
  readonly systemTheme?: "light" | "dark";
  readonly storage?: Record<string, unknown>;
  readonly throwing?: boolean;
} = {}) {
  const base = createFakeWechatApi({
    storage: options.storage,
    failWith: options.throwing ? "storage unavailable" : undefined
  });
  let themeListener: ((theme: "light" | "dark") => void) | null = null;
  let unsubscribed = 0;

  const api: WechatApi = {
    ...base,
    getClientInfo() {
      if (options.throwing) {
        throw new Error("client info unavailable");
      }
      return {
        SDKVersion: "3.5.0",
        ...(options.systemTheme ? { theme: options.systemTheme } : {})
      };
    },
    onThemeChange(listener) {
      themeListener = listener;
      return () => {
        unsubscribed += 1;
        if (themeListener === listener) {
          themeListener = null;
        }
      };
    }
  };

  return {
    api,
    storage: base.storage,
    emitTheme(theme: "light" | "dark") {
      themeListener?.(theme);
    },
    unsubscribedCount: () => unsubscribed
  };
}

describe("theme store and page binding", () => {
  test("defaults to system preference and resolves from client theme with light fallback", () => {
    const darkHost = themeApiFixture({ systemTheme: "dark" });
    const darkStore = createThemeStore(darkHost.api);
    assert.deepEqual(darkStore.getState(), {
      preference: "system",
      systemTheme: "dark",
      resolved: "dark",
      label: "跟随系统"
    });

    const lightHost = themeApiFixture({ systemTheme: "light" });
    const lightStore = createThemeStore(lightHost.api);
    assert.equal(lightStore.getState().resolved, "light");

    const missingThemeHost = themeApiFixture();
    const fallbackStore = createThemeStore(missingThemeHost.api);
    assert.equal(fallbackStore.getState().systemTheme, "light");
    assert.equal(fallbackStore.getState().resolved, "light");
  });

  test("setPreference overrides system theme, persists to storage, and restores on restart", () => {
    const first = themeApiFixture({ systemTheme: "light" });
    const store1 = createThemeStore(first.api);
    store1.setPreference("dark");
    assert.equal(first.storage.get(THEME_STORAGE_KEY), "dark");
    assert.equal(store1.getState().preference, "dark");
    assert.equal(store1.getState().resolved, "dark");
    assert.equal(store1.getState().label, "深色");

    const second = themeApiFixture({
      systemTheme: "dark",
      storage: { [THEME_STORAGE_KEY]: first.storage.get(THEME_STORAGE_KEY) }
    });
    const store2 = createThemeStore(second.api);
    assert.equal(store2.getState().preference, "dark");
    assert.equal(store2.getState().resolved, "dark");

    store2.setPreference("light");
    assert.equal(second.storage.get(THEME_STORAGE_KEY), "light");
    assert.equal(store2.getState().resolved, "light");
    assert.equal(store2.getState().label, "浅色");
  });

  test("cyclePreference rotates system -> light -> dark -> system", () => {
    const fixture = themeApiFixture({ systemTheme: "dark" });
    const store = createThemeStore(fixture.api);
    assert.equal(store.getState().preference, "system");

    store.cyclePreference();
    assert.equal(store.getState().preference, "light");
    assert.equal(store.getState().resolved, "light");

    store.cyclePreference();
    assert.equal(store.getState().preference, "dark");
    assert.equal(store.getState().resolved, "dark");

    store.cyclePreference();
    assert.equal(store.getState().preference, "system");
    assert.equal(store.getState().resolved, "dark");
  });

  test("system theme changes update resolved only when preference is system", () => {
    const fixture = themeApiFixture({ systemTheme: "light" });
    const store = createThemeStore(fixture.api);
    store.start();

    fixture.emitTheme("dark");
    assert.equal(store.getState().systemTheme, "dark");
    assert.equal(store.getState().resolved, "dark");

    store.setPreference("light");
    fixture.emitTheme("light");
    fixture.emitTheme("dark");
    assert.equal(store.getState().systemTheme, "dark");
    assert.equal(store.getState().resolved, "light");

    store.setSystemTheme("invalid-theme");
    assert.equal(store.getState().systemTheme, "dark");

    store.dispose();
    assert.equal(fixture.unsubscribedCount(), 1);
  });

  test("attachPageTheme syncs page data, invokes applyThemeChrome, and stops after unsubscribe", () => {
    const fixture = themeApiFixture({ systemTheme: "light" });
    const store = createThemeStore(fixture.api);
    const runtime = createRecordingPageRuntime();
    const chromeCalls: Array<"light" | "dark"> = [];
    runtime.applyThemeChrome = (theme) => chromeCalls.push(theme);
    const renders: ThemePageData[] = [];

    const detach = attachPageTheme((patch) => renders.push(patch), runtime, store);
    assert.deepEqual(renders, [
      { theme: "light", themePreference: "system", themeLabel: "跟随系统" }
    ]);
    assert.deepEqual(chromeCalls, ["light"]);

    store.setPreference("dark");
    assert.deepEqual(renders.at(-1), {
      theme: "dark",
      themePreference: "dark",
      themeLabel: "深色"
    });
    assert.deepEqual(chromeCalls, ["light", "dark"]);

    detach();
    store.setPreference("light");
    assert.equal(renders.length, 2);
    assert.equal(chromeCalls.length, 2);
  });

  test("corrupted or throwing storage and clientInfo never throw", () => {
    const corrupted = themeApiFixture({
      systemTheme: "dark",
      storage: { [THEME_STORAGE_KEY]: { bad: true } }
    });
    const store1 = createThemeStore(corrupted.api);
    assert.equal(store1.getState().preference, "system");
    assert.equal(store1.getState().resolved, "dark");

    const throwing = themeApiFixture({ throwing: true });
    const store2 = createThemeStore(throwing.api);
    assert.equal(store2.getState().preference, "system");
    assert.equal(store2.getState().resolved, "light");
    assert.doesNotThrow(() => store2.setPreference("dark"));
    assert.equal(store2.getState().resolved, "dark");
  });

  test("wechat adapter and page runtime bridge native theme change and chrome APIs", () => {
    const host = createFakeWechatHost();
    let rawListener: ((res: { theme?: string }) => void) | null = null;
    let offCalls = 0;
    const api = createWechatApi({
      ...host,
      onThemeChange(listener) {
        rawListener = listener;
      },
      offThemeChange(listener) {
        if (listener === rawListener) {
          offCalls += 1;
          rawListener = null;
        }
      }
    });
    const seen: Array<"light" | "dark"> = [];
    const unsubscribe = api.onThemeChange?.((theme) => seen.push(theme));
    const emit = (theme?: string): void => {
      rawListener?.({ theme });
    };
    emit("dark");
    emit("light");
    unsubscribe?.();
    assert.deepEqual(seen, ["dark", "light"]);
    assert.equal(offCalls, 1);

    const navCalls: Array<{ frontColor: string; backgroundColor: string }> = [];
    const bgCalls: Array<{ backgroundColor?: string }> = [];
    const textCalls: Array<{ textStyle: "dark" | "light" }> = [];
    const tabStyleCalls: Array<{ backgroundColor?: string; selectedColor?: string }> = [];
    const tabItemCalls: Array<{ index: number; iconPath?: string; selectedIconPath?: string }> = [];
    const runtime = createWechatPageRuntime({
      navigateTo: () => undefined,
      navigateBack: () => undefined,
      reLaunch: () => undefined,
      switchTab: () => undefined,
      showToast: () => undefined,
      showModal: () => undefined,
      stopPullDownRefresh: () => undefined,
      setNavigationBarColor: (option) => navCalls.push(option),
      setBackgroundColor: (option) => bgCalls.push(option),
      setBackgroundTextStyle: (option) => textCalls.push(option),
      setTabBarStyle: (option) => tabStyleCalls.push(option),
      setTabBarItem: (option) => tabItemCalls.push(option)
    });
    runtime.applyThemeChrome?.("light");
    runtime.applyThemeChrome?.("dark");
    assert.deepEqual(
      navCalls.map(({ frontColor, backgroundColor }) => ({ frontColor, backgroundColor })),
      [
        { frontColor: "#000000", backgroundColor: "#f8fafc" },
        { frontColor: "#ffffff", backgroundColor: "#0a0d14" }
      ]
    );
    assert.equal(bgCalls[0].backgroundColor, "#f8fafc");
    assert.equal(bgCalls[1].backgroundColor, "#0a0d14");
    assert.deepEqual(
      textCalls.map((entry) => entry.textStyle),
      ["dark", "light"]
    );
    assert.equal(tabStyleCalls[0].backgroundColor, "#ffffff");
    assert.equal(tabStyleCalls[1].backgroundColor, "#0f141f");
    assert.equal(tabItemCalls.length, 6);
    assert.equal(tabItemCalls[0].iconPath, "assets/tabbar/overview-light.png");
    assert.equal(tabItemCalls[5].selectedIconPath, "assets/tabbar/settings-active-dark.png");
  });

  test("app.json enables darkmode and theme.json defines every referenced token", () => {
    const mpRoot = join(REPO_ROOT, "apps", "wechat-miniprogram", "miniprogram");
    const appJson = JSON.parse(readFileSync(join(mpRoot, "app.json"), "utf8")) as {
      darkmode?: boolean;
      themeLocation?: string;
      window: Record<string, string>;
      tabBar?: {
        color?: string;
        selectedColor?: string;
        backgroundColor?: string;
        borderStyle?: string;
        list: Array<{
          pagePath: string;
          text: string;
          iconPath?: string;
          selectedIconPath?: string;
        }>;
      };
    };
    assert.equal(appJson.darkmode, true);
    assert.equal(appJson.themeLocation, "theme.json");

    const themePath = join(mpRoot, appJson.themeLocation);
    assert.equal(existsSync(themePath), true);
    const themeJson = JSON.parse(readFileSync(themePath, "utf8")) as {
      light: Record<string, string>;
      dark: Record<string, string>;
    };
    const tokens: string[] = [...Object.values(appJson.window)];
    if (appJson.tabBar) {
      for (const value of [
        appJson.tabBar.color,
        appJson.tabBar.selectedColor,
        appJson.tabBar.backgroundColor,
        appJson.tabBar.borderStyle
      ]) {
        if (typeof value === "string") tokens.push(value);
      }
      for (const item of appJson.tabBar.list) {
        if (item.iconPath) tokens.push(item.iconPath);
        if (item.selectedIconPath) tokens.push(item.selectedIconPath);
      }
    }
    for (const value of tokens) {
      if (!value.startsWith("@")) continue;
      const token = value.slice(1);
      assert.equal(typeof themeJson.light[token], "string", `light.${token} 必须定义`);
      assert.equal(typeof themeJson.dark[token], "string", `dark.${token} 必须定义`);
      if (token.endsWith("Icon")) {
        assert.equal(existsSync(join(mpRoot, themeJson.light[token])), true, `缺少图标 ${themeJson.light[token]}`);
        assert.equal(existsSync(join(mpRoot, themeJson.dark[token])), true, `缺少图标 ${themeJson.dark[token]}`);
      }
    }
  });
});
