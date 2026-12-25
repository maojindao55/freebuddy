import { create } from "zustand";
import i18next from "i18next";
import { cliClient } from "@/services/cli/client";
import { DEFAULT_CHAT_FONT_SIZE, normalizeChatFontSize } from "@/config/chatFontSize";
import {
  DEFAULT_PINNED_SIDEBAR_ITEMS,
  SIDEBAR_PINNED_ITEMS_SETTING_KEY,
  SIDEBAR_PINNED_MIGRATIONS_SETTING_KEY,
  migratePinnedSidebarItems,
  movePinnedSidebarItem,
  normalizePinnedSidebarItems,
  serializePinnedSidebarItems,
  togglePinnedSidebarItem,
  type PinnableSidebarNavId
} from "@/config/sidebarNavigation";
import {
  normalizeLanguagePreference,
  resolveLanguagePreference,
  type AppLocale,
  type LanguagePreference
} from "@/utils/detectLocale";
import {
  getSystemTheme,
  normalizeThemePreference,
  resolveThemePreference,
  type ResolvedTheme,
  type ThemePreference
} from "@/utils/detectTheme";

const SIDEBAR_PINNED_STORAGE_KEY = "freebuddy.ui.sidebarPinnedItems.v1";
const CHAT_FONT_SIZE_SETTING_KEY = "ui.chatFontSize";

function readLocalSidebarPinnedItems(): PinnableSidebarNavId[] {
  try {
    return normalizePinnedSidebarItems(
      globalThis.localStorage?.getItem(SIDEBAR_PINNED_STORAGE_KEY)
    );
  } catch {
    return [...DEFAULT_PINNED_SIDEBAR_ITEMS];
  }
}

function writeLocalSidebarPinnedItems(items: readonly PinnableSidebarNavId[]) {
  try {
    globalThis.localStorage?.setItem(
      SIDEBAR_PINNED_STORAGE_KEY,
      serializePinnedSidebarItems(items)
    );
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

interface SettingsState {
  loaded: boolean;
  language: LanguagePreference;
  resolvedLanguage: AppLocale;
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  chatFontSize: number;
  telemetryEnabled: boolean;
  sidebarPinnedItems: PinnableSidebarNavId[];
  butlerBuddyVisible: boolean;
  butlerBuddyShortcutEnabled: boolean;
  butlerBuddyShortcut: string;
  butlerBuddyShortcutRegistered: boolean;
  butlerBuddyShortcutError?: "shortcutUnavailable";
  butlerBuddyMainWindowShortcutEnabled: boolean;
  butlerBuddyMainWindowShortcut: string;
  butlerBuddyMainWindowShortcutRegistered: boolean;
  butlerBuddyMainWindowShortcutError?: "shortcutUnavailable";
  load(): Promise<void>;
  setLanguage(lng: LanguagePreference): Promise<void>;
  setChatFontSize(size: number): Promise<void>;
  setTheme(
    theme: ThemePreference,
    options?: { syncPeers?: boolean }
  ): Promise<void>;
  setTelemetryEnabled(enabled: boolean): Promise<void>;
  setSidebarPinnedItems(items: readonly PinnableSidebarNavId[]): Promise<void>;
  setSidebarNavPinned(id: PinnableSidebarNavId, pinned: boolean): Promise<void>;
  toggleSidebarNavPinned(id: PinnableSidebarNavId): Promise<void>;
  moveSidebarNavPinned(
    id: PinnableSidebarNavId,
    direction: "up" | "down"
  ): Promise<void>;
  updateButlerBuddyPreferences(input: {
    visible?: boolean;
    shortcutEnabled?: boolean;
    shortcut?: string;
    mainWindowShortcutEnabled?: boolean;
    mainWindowShortcut?: string;
  }): Promise<void>;
  applyButlerBuddyPreferences(prefs: {
    visible: boolean;
    shortcutEnabled: boolean;
    shortcut: string;
    shortcutRegistered: boolean;
    error?: "shortcutUnavailable";
    mainWindowShortcutEnabled: boolean;
    mainWindowShortcut: string;
    mainWindowShortcutRegistered: boolean;
    mainWindowShortcutError?: "shortcutUnavailable";
  }): void;
  refreshSystemTheme(): void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  loaded: false,
  language: "system",
  resolvedLanguage: "en",
  theme: "system",
  resolvedTheme: getSystemTheme(),
  chatFontSize: DEFAULT_CHAT_FONT_SIZE,
  telemetryEnabled: true,
  sidebarPinnedItems: [...DEFAULT_PINNED_SIDEBAR_ITEMS],
  butlerBuddyVisible: false,
  butlerBuddyShortcutEnabled: true,
  butlerBuddyShortcut: "CommandOrControl+Shift+Space",
  butlerBuddyShortcutRegistered: false,
  butlerBuddyShortcutError: undefined,
  butlerBuddyMainWindowShortcutEnabled: true,
  butlerBuddyMainWindowShortcut: "CommandOrControl+Shift+M",
  butlerBuddyMainWindowShortcutRegistered: false,
  butlerBuddyMainWindowShortcutError: undefined,

  async load() {
    const systemLanguage =
      typeof navigator !== "undefined" ? navigator.language : undefined;
    const systemTheme = getSystemTheme();
    if (!cliClient.isAvailable()) {
      const resolved = resolveLanguagePreference("system", systemLanguage);
      const localPinned = readLocalSidebarPinnedItems();
      await i18next.changeLanguage(resolved);
      set({
        loaded: true,
        language: "system",
        resolvedLanguage: resolved,
        theme: "system",
        resolvedTheme: resolveThemePreference("system", systemTheme),
        telemetryEnabled: true,
        sidebarPinnedItems: localPinned,
        butlerBuddyVisible: false,
        butlerBuddyShortcutEnabled: true,
        butlerBuddyShortcut: "CommandOrControl+Shift+Space",
        butlerBuddyShortcutRegistered: false,
        butlerBuddyShortcutError: undefined,
        butlerBuddyMainWindowShortcutEnabled: true,
        butlerBuddyMainWindowShortcut: "CommandOrControl+Shift+M",
        butlerBuddyMainWindowShortcutRegistered: false,
        butlerBuddyMainWindowShortcutError: undefined
      });
      return;
    }
    const stored = await cliClient.getSetting("language");
    const preference = normalizeLanguagePreference(stored);
    const resolved = resolveLanguagePreference(preference, systemLanguage);
    const storedTheme = await cliClient.getSetting("theme");
    const storedChatFontSize = await cliClient.getSetting(CHAT_FONT_SIZE_SETTING_KEY).catch(() => null);
    const storedTelemetryEnabled = await cliClient.getSetting("telemetry.enabled");
    const storedSidebarPinned = await cliClient
      .getSetting(SIDEBAR_PINNED_ITEMS_SETTING_KEY)
      .catch(() => null);
    const storedSidebarMigrations = await cliClient
      .getSetting(SIDEBAR_PINNED_MIGRATIONS_SETTING_KEY)
      .catch(() => null);
    const migration = migratePinnedSidebarItems(
      storedSidebarPinned,
      storedSidebarMigrations
    );
    const sidebarPinnedItems = migration.items;
    writeLocalSidebarPinnedItems(sidebarPinnedItems);
    if (migration.changed) {
      void Promise.all([
        cliClient.setSetting(
          SIDEBAR_PINNED_MIGRATIONS_SETTING_KEY,
          JSON.stringify(migration.migrations)
        ),
        sidebarPinnedItems.length > 0 && storedSidebarPinned
          ? cliClient.setSetting(
              SIDEBAR_PINNED_ITEMS_SETTING_KEY,
              serializePinnedSidebarItems(sidebarPinnedItems)
            )
          : Promise.resolve()
      ]).catch(() => {
        // Retried on next launch if host persistence is unavailable.
      });
    }
    const butlerPreferences =
      typeof window.freebuddy?.butlerBuddy?.getPreferences === "function"
        ? await window.freebuddy.butlerBuddy.getPreferences().catch(() => undefined)
        : undefined;
    const themePreference = normalizeThemePreference(storedTheme);
    const resolvedTheme = resolveThemePreference(themePreference, systemTheme);
    await i18next.changeLanguage(resolved);
    set({
      loaded: true,
      language: preference,
      resolvedLanguage: resolved,
      theme: themePreference,
      resolvedTheme,
      chatFontSize: normalizeChatFontSize(storedChatFontSize),
      telemetryEnabled: storedTelemetryEnabled !== "false",
      sidebarPinnedItems,
      butlerBuddyVisible: butlerPreferences?.visible ?? false,
      butlerBuddyShortcutEnabled: butlerPreferences?.shortcutEnabled ?? true,
      butlerBuddyShortcut:
        butlerPreferences?.shortcut ?? "CommandOrControl+Shift+Space",
      butlerBuddyShortcutRegistered:
        butlerPreferences?.shortcutRegistered ?? false,
      butlerBuddyShortcutError: butlerPreferences?.error,
      butlerBuddyMainWindowShortcutEnabled:
        butlerPreferences?.mainWindowShortcutEnabled ?? true,
      butlerBuddyMainWindowShortcut:
        butlerPreferences?.mainWindowShortcut ?? "CommandOrControl+Shift+M",
      butlerBuddyMainWindowShortcutRegistered:
        butlerPreferences?.mainWindowShortcutRegistered ?? false,
      butlerBuddyMainWindowShortcutError:
        butlerPreferences?.mainWindowShortcutError
    });
  },

  async setLanguage(lng) {
    const systemLanguage =
      typeof navigator !== "undefined" ? navigator.language : undefined;
    const resolved = resolveLanguagePreference(lng, systemLanguage);
    await i18next.changeLanguage(resolved);
    set({ language: lng, resolvedLanguage: resolved });
    if (cliClient.isAvailable()) {
      await cliClient.setSetting("language", lng);
    }
  },

  async setTheme(theme, options) {
    const resolvedTheme = resolveThemePreference(theme, getSystemTheme());
    set({ theme, resolvedTheme });
    if (cliClient.isAvailable()) {
      await cliClient.setSetting("theme", theme);
    }
    if (options?.syncPeers !== false) {
      window.freebuddy?.window?.broadcastTheme?.(theme);
    }
  },

  async setChatFontSize(size) {
    const chatFontSize = normalizeChatFontSize(size);
    set({ chatFontSize });
    if (cliClient.isAvailable()) {
      await cliClient.setSetting(CHAT_FONT_SIZE_SETTING_KEY, String(chatFontSize));
    }
  },

  async setTelemetryEnabled(enabled) {
    set({ telemetryEnabled: enabled });
    if (cliClient.isAvailable()) {
      await cliClient.setSetting("telemetry.enabled", enabled ? "true" : "false");
    }
  },

  async setSidebarPinnedItems(items) {
    const normalized = normalizePinnedSidebarItems(items);
    set({ sidebarPinnedItems: normalized });
    writeLocalSidebarPinnedItems(normalized);
    if (cliClient.isAvailable()) {
      await cliClient
        .setSetting(
          SIDEBAR_PINNED_ITEMS_SETTING_KEY,
          serializePinnedSidebarItems(normalized)
        )
        .catch(() => {
          // Keep optimistic UI state if remote/host persistence is unavailable.
        });
    }
  },

  async setSidebarNavPinned(id, pinned) {
    const next = togglePinnedSidebarItem(get().sidebarPinnedItems, id, pinned);
    await get().setSidebarPinnedItems(next);
  },

  async toggleSidebarNavPinned(id) {
    const next = togglePinnedSidebarItem(get().sidebarPinnedItems, id);
    await get().setSidebarPinnedItems(next);
  },

  async moveSidebarNavPinned(id, direction) {
    const next = movePinnedSidebarItem(get().sidebarPinnedItems, id, direction);
    await get().setSidebarPinnedItems(next);
  },

  async updateButlerBuddyPreferences(input) {
    const api = window.freebuddy?.butlerBuddy;
    if (!api) {
      set({
        ...(input.visible === undefined
          ? {}
          : { butlerBuddyVisible: input.visible }),
        ...(input.shortcutEnabled === undefined
          ? {}
          : { butlerBuddyShortcutEnabled: input.shortcutEnabled }),
        ...(input.shortcut === undefined
          ? {}
          : { butlerBuddyShortcut: input.shortcut }),
        ...(input.mainWindowShortcutEnabled === undefined
          ? {}
          : { butlerBuddyMainWindowShortcutEnabled: input.mainWindowShortcutEnabled }),
        ...(input.mainWindowShortcut === undefined
          ? {}
          : { butlerBuddyMainWindowShortcut: input.mainWindowShortcut }),
      });
      return;
    }
    const result = await api.updatePreferences(input);
    set({
      butlerBuddyVisible: result.visible,
      butlerBuddyShortcutEnabled: result.shortcutEnabled,
      butlerBuddyShortcut: result.shortcut,
      butlerBuddyShortcutRegistered: result.shortcutRegistered,
      butlerBuddyShortcutError: result.error,
      butlerBuddyMainWindowShortcutEnabled: result.mainWindowShortcutEnabled,
      butlerBuddyMainWindowShortcut: result.mainWindowShortcut,
      butlerBuddyMainWindowShortcutRegistered: result.mainWindowShortcutRegistered,
      butlerBuddyMainWindowShortcutError: result.mainWindowShortcutError
    });
  },
  refreshSystemTheme() {
    const systemTheme = getSystemTheme();
    set((state) => ({
      resolvedTheme: resolveThemePreference(state.theme, systemTheme)
    }));
  },
  applyButlerBuddyPreferences(prefs) {
    set({
      butlerBuddyVisible: prefs.visible,
      butlerBuddyShortcutEnabled: prefs.shortcutEnabled,
      butlerBuddyShortcut: prefs.shortcut,
      butlerBuddyShortcutRegistered: prefs.shortcutRegistered,
      butlerBuddyShortcutError: prefs.error,
      butlerBuddyMainWindowShortcutEnabled: prefs.mainWindowShortcutEnabled,
      butlerBuddyMainWindowShortcut: prefs.mainWindowShortcut,
      butlerBuddyMainWindowShortcutRegistered: prefs.mainWindowShortcutRegistered,
      butlerBuddyMainWindowShortcutError: prefs.mainWindowShortcutError
    });
  }
}));
