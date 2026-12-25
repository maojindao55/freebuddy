import { CaseSensitive, Minus, Plus } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  chatFontStyle,
  DEFAULT_CHAT_FONT_SIZE,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE
} from "@/config/chatFontSize";
import { useSettingsStore } from "@/store/settingsStore";

function ChatFontSizeControls() {
  const { t } = useTranslation();
  const size = useSettingsStore((s) => s.chatFontSize);
  const setSize = useSettingsStore((s) => s.setChatFontSize);
  const [saveFailed, setSaveFailed] = useState(false);
  const changeSize = (next: number) => {
    setSaveFailed(false);
    void setSize(next).catch(() => setSaveFailed(true));
  };

  return (
    <div className="chat-font-controls" role="group" aria-label={t("general.chatFontSize")}>
      <div className="chat-font-stepper">
        <button
          type="button"
          aria-label={t("general.chatFontDecrease")}
          disabled={size <= MIN_CHAT_FONT_SIZE}
          onClick={() => changeSize(size - 1)}
        >
          <Minus size={15} aria-hidden="true" />
        </button>
        <output>{size} px</output>
        <button
          type="button"
          aria-label={t("general.chatFontIncrease")}
          disabled={size >= MAX_CHAT_FONT_SIZE}
          onClick={() => changeSize(size + 1)}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      <button
        type="button"
        className="chat-font-reset"
        disabled={size === DEFAULT_CHAT_FONT_SIZE && !saveFailed}
        onClick={() => changeSize(DEFAULT_CHAT_FONT_SIZE)}
      >
        {t("general.chatFontReset")}
      </button>
      {saveFailed && <small role="alert">{t("general.chatFontSaveFailed")}</small>}
    </div>
  );
}

export function ChatFontSizeMenu() {
  const { t } = useTranslation();
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="titlebar-icon-button chat-font-trigger"
        title={t("general.chatFontSize")}
        aria-label={t("general.chatFontSize")}
        aria-haspopup="dialog"
        popoverTarget={id}
      >
        <CaseSensitive size={19} aria-hidden="true" />
      </button>
      <div
        className="chat-font-popover"
        popover="auto"
        id={id}
        role="dialog"
        aria-label={t("general.chatFontSize")}
      >
        <strong>{t("general.chatFontSize")}</strong>
        <ChatFontSizeControls />
      </div>
    </>
  );
}

export function ChatFontSizeSetting() {
  const { t } = useTranslation();
  const size = useSettingsStore((s) => s.chatFontSize);
  return (
    <>
      <div className="butler-settings-row general-preferences-row chat-font-setting">
        <span className="butler-settings-row-icon" aria-hidden="true">
          <CaseSensitive size={20} strokeWidth={1.8} />
        </span>
        <div className="butler-settings-copy">
          <strong>{t("general.chatFontSize")}</strong>
          <small>{t("general.chatFontDescription")}</small>
        </div>
        <ChatFontSizeControls />
      </div>
      <div className="chat-font-preview" style={chatFontStyle(size)}>
        <small>{t("general.chatFontPreview")}</small>
        <div lang="zh-CN">{t("general.chatFontSample", { lng: "zh-CN" })}</div>
        <div lang="en">{t("general.chatFontSample", { lng: "en" })}</div>
        <code>const message = "FreeBuddy";</code>
      </div>
    </>
  );
}
