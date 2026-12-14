import type { PageRuntime } from "../platform/pageRuntime";
import { getPageRuntime } from "../platform/pageRuntime";
import type { WechatApi } from "../platform/wechatApi";
import { getWechatApi } from "../platform/wechatApiProvider";
import { createStore } from "../stores/createStore";

export const THEME_STORAGE_KEY = "freebuddy.theme.preference.v1";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export interface ThemeState {
  readonly preference: ThemePreference;
  readonly systemTheme: ResolvedTheme;
  readonly resolved: ResolvedTheme;
  readonly label: string;
}

export interface ThemePageData {
  readonly theme: ResolvedTheme;
  readonly themePreference: ThemePreference;
  readonly themeLabel: string;
}

export interface ThemeStore {
  getState(): ThemeState;
  subscribe(listener: (state: ThemeState) => void): () => void;
  start(): void;
  dispose(): void;
  setPreference(preference: ThemePreference): void;
  cyclePreference(): void;
  setSystemTheme(raw: unknown): void;
}

export function normalizeThemePreference(value: unknown): ThemePreference {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return "system";
}

export function normalizeResolvedTheme(value: unknown): ResolvedTheme {
  return value === "dark" ? "dark" : "light";
}

export function themePreferenceLabel(preference: ThemePreference): string {
  switch (preference) {
    case "light":
      return "浅色";
    case "dark":
      return "深色";
    case "system":
      return "跟随系统";
  }
}

export function nextThemePreference(preference: ThemePreference): ThemePreference {
  switch (preference) {
    case "system":
      return "light";
    case "light":
      return "dark";
    case "dark":
      return "system";
  }
}

export function resolveTheme(preference: ThemePreference, systemTheme: ResolvedTheme): ResolvedTheme {
  return preference === "system" ? systemTheme : preference;
}

function buildState(preference: ThemePreference, systemTheme: ResolvedTheme): ThemeState {
  return {
    preference,
    systemTheme,
    resolved: resolveTheme(preference, systemTheme),
    label: themePreferenceLabel(preference)
  };
}

function readStoredPreference(api: WechatApi): ThemePreference {
  try {
    return normalizeThemePreference(api.getStorageSync(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function readSystemTheme(api: WechatApi): ResolvedTheme {
  try {
    return normalizeResolvedTheme(api.getClientInfo()?.theme);
  } catch {
    return "light";
  }
}

export function createThemeStore(api: WechatApi): ThemeStore {
  const initialPreference = readStoredPreference(api);
  const initialSystemTheme = readSystemTheme(api);
  const store = createStore<ThemeState>(buildState(initialPreference, initialSystemTheme));
  let unsubscribeThemeChange: (() => void) | null = null;

  function setSystemTheme(raw: unknown): void {
    if (raw !== "light" && raw !== "dark") {
      return;
    }
    store.setState((previous) => {
      if (previous.systemTheme === raw) {
        return previous;
      }
      return buildState(previous.preference, raw);
    });
  }

  function setPreference(preference: ThemePreference): void {
    const next = normalizeThemePreference(preference);
    try {
      api.setStorageSync(THEME_STORAGE_KEY, next);
    } catch {
      // Theme persistence is best-effort; keep in-memory state updated.
    }
    store.setState((previous) => {
      if (previous.preference === next) {
        return previous;
      }
      return buildState(next, previous.systemTheme);
    });
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    start() {
      if (unsubscribeThemeChange !== null || typeof api.onThemeChange !== "function") {
        return;
      }
      unsubscribeThemeChange = api.onThemeChange((theme) => {
        setSystemTheme(theme);
      });
    },

    dispose() {
      if (unsubscribeThemeChange !== null) {
        try {
          unsubscribeThemeChange();
        } catch {
          // Best-effort listener cleanup.
        }
        unsubscribeThemeChange = null;
      }
    },

    setPreference,

    cyclePreference() {
      setPreference(nextThemePreference(store.getState().preference));
    },

    setSystemTheme
  };
}

let singleton: ThemeStore | null = null;

export function getThemeStore(): ThemeStore {
  if (!singleton) {
    singleton = createThemeStore(getWechatApi());
  }
  return singleton;
}

export function resetThemeStore(): void {
  singleton?.dispose();
  singleton = null;
}

function toPageData(state: ThemeState): ThemePageData {
  return {
    theme: state.resolved,
    themePreference: state.preference,
    themeLabel: state.label
  };
}

export function attachPageTheme(
  setData: (patch: ThemePageData) => void,
  runtime: PageRuntime = getPageRuntime(),
  themeStore: ThemeStore = getThemeStore()
): () => void {
  const apply = (state: ThemeState): void => {
    setData(toPageData(state));
    runtime.applyThemeChrome?.(state.resolved);
  };
  apply(themeStore.getState());
  return themeStore.subscribe(apply);
}
