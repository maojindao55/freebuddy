import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const external = ["react", "react/jsx-runtime", "lucide-react", "react-i18next"];
const bundle = buildSync({
  stdin: {
    contents: `
      export * from "./src/config/chatFontSize";
      export { useSettingsStore } from "./src/store/settingsStore";
      export { ChatFontSizeMenu, ChatFontSizeSetting } from "./src/components/CLI/ChatFontSize";
      export { default as i18n } from "./src/i18n";
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  external,
  write: false,
  format: "esm",
  platform: "browser",
  define: { "process.env.NODE_ENV": '"production"' }
});
let source = bundle.outputFiles[0].text;
for (const name of external) {
  source = source.replaceAll(JSON.stringify(name), JSON.stringify(import.meta.resolve(name)));
}
const { normalizeChatFontSize, chatFontStyle, useSettingsStore, ChatFontSizeMenu, ChatFontSizeSetting, i18n } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

test("font popover is recognized by the chat stop shortcut guard and both controls show the default", async () => {
  await i18n.changeLanguage("zh-CN");
  const menu = renderToStaticMarkup(createElement(ChatFontSizeMenu));
  const setting = renderToStaticMarkup(createElement(ChatFontSizeSetting));
  assert.match(menu, /<div[^>]*popover="auto"[^>]*role="dialog"/);
  for (const html of [menu, setting]) {
    assert.match(html, /<output>14 px<\/output>/);
    assert.match(html, /aria-label="减小对话字号"/);
    assert.match(html, /aria-label="增大对话字号"/);
    assert.match(html, /disabled="">恢复默认/);
  }
  assert.match(setting, /--fb-chat-font-size:14px/);
  assert.match(setting, /你好.*Hello/);
});

test("chat font size defaults to 14, rounds to whole pixels and stays within 12–24", () => {
  for (const value of [null, undefined, "", "  ", "16px", NaN, Infinity]) {
    assert.equal(normalizeChatFontSize(value), 14);
  }
  assert.equal(normalizeChatFontSize("18"), 18);
  assert.equal(normalizeChatFontSize(15.8), 16);
  assert.equal(normalizeChatFontSize(11), 12);
  assert.equal(normalizeChatFontSize(25), 24);
  assert.deepEqual(chatFontStyle(18), { "--fb-chat-font-size": "18px" });
  assert.equal(chatFontStyle(undefined), undefined);
});

test("desktop font changes apply immediately, persist, reload and reset", async (t) => {
  const saved = new Map();
  globalThis.window = {
    freebuddy: {
      cli: {},
      settings: {
        getSetting: async (key) => saved.get(key) ?? null,
        setSetting: async (key, value) => { saved.set(key, value); }
      }
    }
  };
  t.after(() => { delete globalThis.window; });
  const { load, setChatFontSize } = useSettingsStore.getState();
  await load();
  assert.equal(useSettingsStore.getState().chatFontSize, 14);
  const pending = setChatFontSize(18);
  assert.equal(useSettingsStore.getState().chatFontSize, 18);
  await pending;
  assert.equal(saved.get("ui.chatFontSize"), "18");
  useSettingsStore.setState({ chatFontSize: 14 });
  await load();
  assert.equal(useSettingsStore.getState().chatFontSize, 18);
  await setChatFontSize(14);
  assert.equal(saved.get("ui.chatFontSize"), "14");
  saved.set("ui.chatFontSize", "invalid");
  await load();
  assert.equal(useSettingsStore.getState().chatFontSize, 14);
});
