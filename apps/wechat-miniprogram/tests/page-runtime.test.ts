import assert from "node:assert/strict";
import { test } from "node:test";

import { createWechatPageRuntime, type WxPageLike } from "../miniprogram/platform/pageRuntime";

test("omits undefined button labels when calling the native confirmation dialog", async () => {
  type ModalOptions = Parameters<WxPageLike["showModal"]>[0];
  const opened: ModalOptions[] = [];
  const runtime = createWechatPageRuntime({
    navigateTo() {},
    navigateBack() {},
    reLaunch() {},
    switchTab() {},
    showToast() {},
    stopPullDownRefresh() {},
    showModal(options) {
      opened.push(options);
      for (const label of ["confirmText", "cancelText"] as const) {
        if (Object.hasOwn(options, label) && typeof options[label] !== "string") {
          options.fail?.({ errMsg: `showModal:fail parameter.${label} should be String` });
          return;
        }
      }
      options.success?.({ confirm: true, cancel: false });
    }
  });
  const dialog = { title: "删除电脑", content: "解除这台电脑的绑定？" };

  assert.equal(await runtime.showConfirm({ ...dialog, confirmText: "删除" }), true);
  assert.equal(opened[0].confirmText, "删除");
  assert.equal(Object.hasOwn(opened[0], "cancelText"), false);

  assert.equal(await runtime.showConfirm(dialog), true);
  assert.equal(Object.hasOwn(opened[1], "confirmText"), false);

  assert.equal(await runtime.showConfirm({ ...dialog, cancelText: "保留" }), true);
  assert.equal(opened[2].cancelText, "保留");
});
