import { getPageRuntime } from "../../platform/pageRuntime";

const WEBSITE_HOST = "freebuddy.si";

Component({
  options: { styleIsolation: "apply-shared" },
  properties: {
    prompt: { type: String, value: "还没安装 FreeBuddy？" },
    label: { type: String, value: "获取电脑端" },
    actionLabel: { type: String, value: "已安装，去连接电脑" },
    disabled: Boolean
  },
  data: {
    websiteHost: WEBSITE_HOST,
    downloadUrl: `https://${WEBSITE_HOST}/#download`,
    visible: false,
    copyState: "idle",
    opening: 0
  },
  methods: {
    open() {
      this.setData({ visible: true, copyState: "idle", opening: this.data.opening + 1 });
    },
    close() {
      this.setData({ visible: false });
    },
    blockScroll() {},
    async copyLink() {
      if (!this.data.visible || this.data.copyState === "copying") return;
      const { opening, downloadUrl } = this.data;
      this.setData({ copyState: "copying" });
      let copied = false;
      try {
        copied = (await getPageRuntime().copyText?.(downloadUrl)) ?? false;
      } catch {
        // The selectable link below is also available when the clipboard is unavailable.
      }
      // A delayed clipboard callback must not update a newly opened guide.
      if (this.data.visible && this.data.opening === opening) {
        this.setData({ copyState: copied ? "copied" : "failed" });
      }
    },
    connect() {
      if (!this.data.visible || this.data.disabled) return;
      this.close();
      this.triggerEvent("connect");
    }
  }
});
