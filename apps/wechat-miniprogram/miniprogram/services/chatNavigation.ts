import type { PageRuntime } from "../platform/pageRuntime";
import type { RemoteId } from "../protocol/remote.generated";
import { chatRoute } from "./pageViews";

interface ChatNavigationOptions {
  readonly messageId?: RemoteId;
  readonly beforeOpen?: () => void;
  readonly onFail?: () => void;
}

/** One push per visible page. Queued taps can arrive even after WeChat accepts the push. */
export function createChatNavigation(runtime: PageRuntime) {
  let pending: (() => void) | null = null;

  return {
    open(conversationId: RemoteId, options: ChatNavigationOptions = {}) {
      if (pending) return;
      const url = chatRoute(conversationId, options.messageId);
      const fail = () => {
        // An old page transition can fail after the user has returned and tapped again.
        if (pending !== fail) return;
        pending = null;
        options.onFail?.();
        runtime.showToast({ title: "打开会话失败，请重试" });
      };
      pending = fail;
      options.beforeOpen?.();
      runtime.navigateTo(url, fail);
    },

    reset() {
      pending = null;
    }
  };
}
