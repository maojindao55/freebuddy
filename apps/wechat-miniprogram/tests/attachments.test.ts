import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import { MAX_ATTACHMENT_BYTES, type MessageAttachment, type MessageSummary } from "../miniprogram/protocol/remote.generated";
import { createChatController, EMPTY_CHAT_BUTLER_COMPANION, EMPTY_CHAT_SCHEDULED_SEND, EMPTY_DIGEST_RAIL, EMPTY_DIGEST_SHEET, type ChatPageData } from "../miniprogram/pages/chat/controller";
import { diffChatPageData } from "../miniprogram/pages/chat/chatPatch";
import { createAdminConnection, type AdminCredential } from "../miniprogram/services/adminConnection";
import { createAttachmentClient } from "../miniprogram/services/attachmentClient";
import { createDemoAttachmentClient, createDemoAuth, createDemoSandboxHost } from "../miniprogram/services/demoSandbox";
import { buildChatView } from "../miniprogram/services/pageViews";
import { createSendFlow } from "../miniprogram/services/sendFlow";
import { pickMessage, pickMessageAttachment } from "../miniprogram/stores/entityFields";
import { createWriteRpcApi, type SecureEntropy } from "../miniprogram/services/writeRpc";
import { createWechatApi, type WechatApi, type WechatLike } from "../miniprogram/platform/wechatApi";
import { createDefaultScheduler, nextIdFactory } from "../miniprogram/utils/scheduler";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { messageSummary } from "./helpers/fakeTransport";
import { createPageHarness, PAGE_HOST, PAGE_HOST_2 } from "./helpers/pageHarness";
import { createRealSocketTask } from "./helpers/realSocket";
import { createRealWechatApi } from "./helpers/realWechatApi";
import { cleanupRelayBuild, startRelay } from "./helpers/relayProcess";
import { waitFor } from "./helpers/wait";

after(() => {
  cleanupRelayBuild();
});

function deterministicEntropy(): SecureEntropy {
  let seq = 1;
  return {
    async randomBytes(length) {
      const buf = new Uint8Array(length);
      const stamp = seq++;
      for (let i = 0; i < length; i += 1) buf[i] = ((stamp * 31) + i) & 0xff;
      return buf;
    }
  };
}

describe("entityFields attachment whitelist", () => {
  test("pickMessageAttachment validates fields, strips control chars, and drops hostile extras", () => {
    const picked = pickMessageAttachment({
      attachmentId: "att_abc_123",
      kind: "document",
      name: "\u0007设计稿\tfinal.pdf",
      mimeType: "application/pdf",
      size: 2048,
      hostPath: "/Users/alice/secret.pdf",
      token: "leak"
    });
    assert.deepEqual(picked, {
      attachmentId: "att_abc_123",
      kind: "document",
      name: "设计稿final.pdf",
      mimeType: "application/pdf",
      size: 2048
    });

    assert.equal(pickMessageAttachment({ attachmentId: "att_1", kind: "exec", name: "a.sh", mimeType: "text/plain", size: 10 }), null);
    assert.equal(pickMessageAttachment({ attachmentId: "att_1", kind: "document", name: "big.bin", mimeType: "application/octet-stream", size: MAX_ATTACHMENT_BYTES + 1 }), null);
    assert.equal(pickMessageAttachment({ attachmentId: "att_1", kind: "image", name: "x.png", mimeType: "text/html; bad", size: 10 }), null);
  });

  test("pickMessage preserves valid attachments capped at 10", () => {
    const rawAttachments = Array.from({ length: 12 }, (_, i) => ({
      attachmentId: `att_${i}`,
      kind: "image",
      name: `img_${i}.png`,
      mimeType: "image/png",
      size: 100 + i
    }));
    const msg = pickMessage({
      messageId: "m1",
      conversationId: "c1",
      role: "assistant",
      content: "",
      createdAt: "2026-09-01T10:00:00.000Z",
      attachments: rawAttachments
    });
    assert.ok(msg);
    assert.equal(msg.attachments?.length, 10);
  });
});

describe("attachmentClient unit behaviour", () => {
  function baseFakeApi(overrides: Partial<WechatApi> = {}): WechatApi {
    return {
      kind: "fake-att",
      login: async () => ({ code: "c" }),
      scanCode: async () => ({ result: "" }),
      getStorageSync: () => undefined,
      setStorageSync: () => undefined,
      removeStorageSync: () => undefined,
      request: async () => ({ statusCode: 200, data: {} as never }),
      connectSocket: () => {
        throw new Error("unused");
      },
      onNetworkStatusChange: () => () => undefined,
      getClientInfo: () => ({ SDKVersion: "3.5.0" }),
      getEnvVersion: () => "develop",
      ...overrides
    };
  }

  test("enforces 5 MiB upload guard, blocks videos, and retries once after 401 token refresh", async () => {
    let token = "tok_expired";
    let refreshCount = 0;
    const credential: AdminCredential = {
      getAccessToken: () => token,
      handleAuthRejected: async () => {
        refreshCount += 1;
        token = "tok_fresh";
        return true;
      },
      clear: () => {
        token = "";
      }
    };
    const seenAuthHeaders: string[] = [];
    const api = baseFakeApi({
      uploadFile: async (opts) => {
        seenAuthHeaders.push(opts.header?.Authorization ?? "");
        if (opts.header?.Authorization === "Bearer tok_expired") {
          return { statusCode: 401, data: JSON.stringify({ code: "unauthorized", message: "expired" }) };
        }
        return {
          statusCode: 200,
          data: JSON.stringify({
            attachment: {
              attachmentId: "att_up_1",
              kind: "image",
              name: "photo.png",
              mimeType: "image/png",
              size: 123
            }
          })
        };
      }
    });

    const client = createAttachmentClient({ api, httpBaseUrl: "https://relay.example/", credential });
    const tooBig = await client.upload({
      hostId: "host_1",
      file: { path: "/tmp/big.bin", name: "big.bin", size: MAX_ATTACHMENT_BYTES + 1 }
    });
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.equal(tooBig.message, "单个文件不能超过 5 MB");

    const videoRejected = await client.upload({
      hostId: "host_1",
      file: { path: "/tmp/clip.mp4", name: "clip.mp4", size: 1024, mimeType: "video/mp4" }
    });
    assert.equal(videoRejected.ok, false);
    if (!videoRejected.ok) assert.equal(videoRejected.message, "暂不支持视频文件，请选择图片或文档");
    assert.equal(seenAuthHeaders.length, 0);

    const ok = await client.upload({
      hostId: "host_1",
      file: { path: "/tmp/photo.png", name: "photo.png", size: 123, mimeType: "image/png" }
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.attachment.attachmentId, "att_up_1");
    assert.equal(client.imageSrc!("host_1", "att_up_1").src, "/tmp/photo.png");
    assert.equal(client.imageSrc!("host_2", "att_up_1").src, "");
    client.clear();
    assert.equal(client.imageSrc!("host_1", "att_up_1").src, "");
    assert.equal(refreshCount, 1);
    assert.deepEqual(seenAuthHeaders, ["Bearer tok_expired", "Bearer tok_fresh"]);
  });

  test("maps legacy desktop method_not_allowed on upload to user upgrade guidance", async () => {
    const api = baseFakeApi({
      uploadFile: async () => ({
        statusCode: 405,
        data: JSON.stringify({ code: "method_not_allowed", message: "host unsupported" })
      })
    });
    const client = createAttachmentClient({
      api,
      httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });
    const out = await client.upload({
      hostId: "host_old",
      file: { path: "/tmp/doc.pdf", name: "doc.pdf", size: 100 }
    });
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.code, "method_not_allowed");
      assert.match(out.message, /升级桌面端/);
    }
  });

  test("openAttachment opens Office/PDF via openDocument and falls back to shareFileMessage for markdown/code", async () => {
    const opened: Array<{ filePath: string; fileType?: string; showMenu?: boolean }> = [];
    const shared: Array<{ filePath: string; fileName?: string }> = [];
    const api = baseFakeApi({
      request: async () => ({
        statusCode: 200,
        data: {
          tickets: { att_pdf: "t_pdf", att_md: "t_md" },
          expiresAt: new Date(Date.now() + 300_000).toISOString()
        } as never
      }),
      downloadFile: async ({ url }) => ({
        statusCode: 200,
        tempFilePath: url.includes("t_pdf") ? "/wxtmp/spec.pdf" : "/wxtmp/notes.md"
      }),
      openDocument: async (opts) => {
        opened.push(opts);
      },
      shareFileMessage: async (opts) => {
        shared.push(opts);
      }
    });

    const client = createAttachmentClient({
      api,
      httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });

    await client.openAttachment("host_1", {
      attachmentId: "att_pdf",
      kind: "document",
      name: "spec.pdf",
      mimeType: "application/pdf",
      size: 1024
    });
    assert.deepEqual(opened, [{ filePath: "/wxtmp/spec.pdf", fileType: "pdf", showMenu: true }]);

    await client.openAttachment("host_1", {
      attachmentId: "att_md",
      kind: "document",
      name: "notes.md",
      mimeType: "text/markdown",
      size: 512
    });
    assert.deepEqual(shared, [{ filePath: "/wxtmp/notes.md", fileName: "notes.md" }]);

    await client.forwardAttachment("host_1", {
      attachmentId: "att_pdf",
      kind: "document",
      name: "spec.pdf",
      mimeType: "application/pdf",
      size: 1024
    });
    assert.deepEqual(shared[1], { filePath: "/wxtmp/spec.pdf", fileName: "spec.pdf" });
  });

  test("createWechatApi chooseMessageFiles accepts chat images, normalizes extensionless names, and auto-compresses > 5 MiB images", async () => {
    const chooseCalls: Array<{ count: number; type?: string }> = [];
    const compressCalls: Array<{ src: string; quality?: number }> = [];
    const mockHost: WechatLike = {
      login: () => {},
      scanCode: () => {},
      getStorageSync: () => undefined,
      setStorageSync: () => {},
      removeStorageSync: () => {},
      request: () => {},
      connectSocket: () => ({
        send: () => {},
        close: () => {},
        onOpen: () => {},
        onMessage: () => {},
        onError: () => {},
        onClose: () => {}
      }),
      onNetworkStatusChange: () => {},
      offNetworkStatusChange: () => {},
      getAppBaseInfo: () => ({ SDKVersion: "3.5.0" }),
      getAccountInfoSync: () => ({ miniProgram: { envVersion: "develop" } }),
      getFileSystemManager: () => ({
        getFileInfo: (opt) => {
          opt.success?.({ size: opt.filePath.includes("compressed_80") ? 2 * 1024 * 1024 : 7 * 1024 * 1024 });
        },
        readFile: () => {}
      }),
      compressImage: (opt) => {
        compressCalls.push({ src: opt.src, quality: opt.quality });
        opt.success?.({ tempFilePath: `/wxtmp/compressed_${opt.quality}.jpg` });
      },
      chooseMessageFile: (opt) => {
        chooseCalls.push({ count: opt.count, type: opt.type });
        opt.success?.({
          tempFiles: [
            { path: "/wxtmp/mmexport123", name: "mmexport123", size: MAX_ATTACHMENT_BYTES + 500_000, type: "image" },
            { path: "/wxtmp/spec.pdf", name: "spec.pdf", size: 120_000, type: "file" }
          ]
        });
      }
    };
    const wxApi = createWechatApi(mockHost);
    const picked = await wxApi.chooseMessageFiles!(5);
    assert.deepEqual(chooseCalls, [{ count: 5, type: "all" }]);
    assert.deepEqual(compressCalls, [{ src: "/wxtmp/mmexport123", quality: 80 }]);
    assert.deepEqual(picked, [
      {
        path: "/wxtmp/compressed_80.jpg",
        name: "mmexport123.jpg",
        size: 2 * 1024 * 1024,
        mimeType: "image/jpeg"
      },
      {
        path: "/wxtmp/spec.pdf",
        name: "spec.pdf",
        size: 120_000
      }
    ]);
  });

  test("fullscreen preview prioritizes queued images and upgrades only the requested slide, even across swipes", async t => {
    const previews: Array<{ current: string; urls: readonly string[] }> = [];
    const downloads: string[] = [];
    const finish = new Map<string, (status?: number) => void>();
    const api = baseFakeApi({
      request: async () => ({
        statusCode: 200,
        data: { tickets: { a: "a", b: "b", c: "c", d: "d" } } as never
      }),
      downloadFile: ({ url, timeout }) => new Promise(resolve => {
        const query = new URL(url).searchParams;
        const thumb = query.get("variant") === "thumb";
        const key = (thumb ? "thumb-" : "original-") + query.get("ticket");
        if (thumb) assert.ok(timeout && timeout < 60_000);
        downloads.push(key);
        finish.set(key, (statusCode = 200) => resolve({ statusCode, tempFilePath: "/wxtmp/" + key }));
      }),
      previewImage: async options => { previews.push(options); }
    });
    const attachments = createAttachmentClient({
      api, httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });
    const h = createPageHarness({ attachments });
    const images = ["a", "b", "c", "d"].map(attachmentId => ({
      attachmentId, kind: "image", name: attachmentId + ".jpg", mimeType: "image/jpeg", size: 4_000_000
    }));
    h.responders["message.list"] = () => ({
      items: [messageSummary({ role: "assistant", attachments: images })], nextCursor: null
    });
    await h.boot();
    const runtime = createRecordingPageRuntime();
    let view!: ChatPageData;
    const controller = createChatController({
      connection: h.connection, runtime, api, conversationId: "c1", setData: data => { view = data; }
    });
    t.after(() => { controller.stop(); h.connection.dispose(); });
    controller.start();
    await h.pump();
    const tap = (id: string, original = false) => controller.onPreviewMessageImage(id, "msg1", original);
    assert.deepEqual(downloads, ["thumb-a", "thumb-b"]);
    tap("d");
    tap("d");
    assert.deepEqual(downloads, ["thumb-a", "thumb-b", "thumb-d"], "a tap bypasses both stalled background downloads");
    finish.get("thumb-b")!();
    await h.settle();
    assert.deepEqual(downloads, ["thumb-a", "thumb-b", "thumb-d"]);
    finish.get("thumb-d")!();
    await h.settle();
    const gallery = () => view.imageGallery!;
    const current = () => gallery().items[gallery().current];
    assert.deepEqual(gallery().items.map(item => item.src), ["/wxtmp/thumb-b", "/wxtmp/thumb-d"]);
    assert.equal(current().attachmentId, "d");
    assert.equal(current().originalStatus, "available");
    assert.equal(current().sizeLabel, "3.8 MB");
    assert.deepEqual(previews, []);
    controller.onGalleryChange(0);
    controller.onGalleryChange(42);
    assert.equal(current().src, "/wxtmp/thumb-b");
    controller.onDownloadGalleryOriginal("d"); // stale tap after a swipe
    assert.deepEqual(downloads, ["thumb-a", "thumb-b", "thumb-d", "thumb-c"]);
    const before = view;
    controller.onDownloadGalleryOriginal("b");
    controller.onDownloadGalleryOriginal("b");
    assert.equal(current().originalStatus, "loading");
    assert.equal(view.messages[0].imageAttachments?.[1].originalStatus, "loading");
    assert.equal(diffChatPageData(before, view)?.imageGallery, gallery());
    assert.ok(diffChatPageData(before, view)?.["messages[0].imageAttachments"]);
    assert.equal(downloads.filter(id => id === "original-b").length, 1);
    controller.onGalleryChange(1);
    finish.get("thumb-c")!();
    finish.get("original-b")!();
    await h.settle();
    assert.equal(current().src, "/wxtmp/thumb-d");
    assert.deepEqual(gallery().items.map(item => item.src), ["/wxtmp/original-b", "/wxtmp/thumb-d"]);
    assert.equal(gallery().items[0].originalStatus, undefined);
    assert.equal(view.messages[0].imageAttachments?.[1].renderUrl, "/wxtmp/thumb-b");
    assert.equal(view.messages[0].imageAttachments?.[1].originalStatus, undefined);
    controller.onCloseImageGallery();
    assert.equal(view.imageGallery, null);
    tap("b");
    assert.equal(current().src, "/wxtmp/original-b");
    controller.onDownloadGalleryOriginal("b");
    assert.equal(downloads.length, 5);

    controller.onGalleryChange(2);
    controller.onDownloadGalleryOriginal("d");
    finish.get("original-d")!(503);
    await h.settle();
    assert.match(runtime.toasts.at(-1)!, /离线/);
    assert.equal(current().src, "/wxtmp/thumb-d");
    assert.equal(current().originalStatus, "available");
    controller.onDownloadGalleryOriginal("d");
    controller.onCloseImageGallery();
    finish.get("original-d")!();
    await h.settle();
    assert.equal(view.imageGallery, null);
    assert.equal(previews.length, 0);
    assert.equal(attachments.imageSrc!(PAGE_HOST, "d").originalSrc, "/wxtmp/original-d");

    tap("a");
    controller.stop();
    finish.get("thumb-a")!();
    await h.settle();
    assert.equal(view.imageGallery, null);
    controller.start();
    await h.pump();
    tap("a", true);
    tap("a", true);
    assert.equal(downloads.filter(id => id === "original-a").length, 1);
    finish.get("original-a")!();
    await h.settle();
    assert.equal(current().src, "/wxtmp/original-a");
    controller.onGalleryChange(2);
    controller.onDownloadGalleryOriginal("c");
    h.connection.setHostId(PAGE_HOST_2);
    finish.get("original-c")!();
    await h.settle();
    assert.equal(attachments.imageSrc!(PAGE_HOST, "c").src, "");
    assert.equal(view.imageGallery, null);
    assert.equal(previews.length, 0);
  });

  test("long threads do not cycle through evicted thumbnails on every attachment notification", async t => {
    const ids = Array.from({ length: 121 }, (_, i) => "img_" + i);
    const downloads: string[] = [];
    const client = createAttachmentClient({
      api: baseFakeApi({
        request: async ({ data }) => {
          const batch = (data as { attachmentIds: string[] }).attachmentIds;
          return { statusCode: 200, data: { tickets: Object.fromEntries(batch.map(id => [id, id])) } as never };
        },
        downloadFile: async ({ url }) => {
          const id = new URL(url).searchParams.get("ticket")!;
          downloads.push(id);
          return { statusCode: 200, tempFilePath: "/wxtmp/" + id };
        }
      }),
      httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });
    // Match the chat's render subscription, with a safety limit in case the loop returns.
    const render = () => { if (downloads.length < 150) client.ensureImagePreviews!(PAGE_HOST, ids); };
    const off = client.subscribe(render);
    t.after(() => { off(); client.clear(); });
    render();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(downloads, ids.slice(0, 120));
    assert.ok(client.imageSrc!(PAGE_HOST, ids[120]).deferred);
    client.retryImagePreview!(PAGE_HOST, ids[120]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(downloads, ids);
    assert.equal(client.imageSrc!(PAGE_HOST, ids[120]).src, "/wxtmp/img_120");
    assert.ok(client.imageSrc!(PAGE_HOST, ids[0]).deferred);
  });

  test("ensureImagePreviews bounds concurrency to 2, requests thumb variant, and retries 429", async () => {
    let active = 0;
    let maxActive = 0;
    const requestedUrls: string[] = [];
    let failedOnceForImg3 = false;

    const client = createAttachmentClient({
      api: {
        kind: "stub",
        login: async () => ({ code: "c" }),
        scanCode: async () => ({ result: "" }),
        getStorageSync: () => undefined,
        setStorageSync: () => undefined,
        removeStorageSync: () => undefined,
        request: async (opt) => {
          const ids = ((opt.data as { attachmentIds?: string[] })?.attachmentIds ?? []);
          const tickets: Record<string, string> = {};
          for (const id of ids) tickets[id] = `tk_${id}`;
          return { statusCode: 200, data: { tickets, expiresAt: "2099-01-01T00:00:00.000Z" } as never };
        },
        downloadFile: async (opt) => {
          requestedUrls.push(opt.url);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          if (opt.url.includes("tk_img_3") && !failedOnceForImg3) {
            failedOnceForImg3 = true;
            return { statusCode: 429, tempFilePath: "" };
          }
          const m = /tk_(img_\d+)/.exec(opt.url);
          return { statusCode: 200, tempFilePath: `/wxtmp/thumb_${m?.[1] ?? "x"}.jpg` };
        },
        connectSocket: () => {
          throw new Error("unused");
        },
        onNetworkStatusChange: () => () => undefined,
        getClientInfo: () => ({ SDKVersion: "3.5.0" }),
        getEnvVersion: () => "develop"
      },
      httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });

    client.ensureImagePreviews!("host_1", ["img_5", "img_4", "img_3", "img_2", "img_1"]);
    await waitFor(
      () => ["img_5", "img_4", "img_3", "img_2", "img_1"].every((id) => Boolean(client.imageSrc!("host_1", id).src)),
      5_000,
      "all 5 queued image previews downloaded including 429 retry"
    );

    assert.ok(maxActive <= 2, `expected max concurrency <= 2, got ${maxActive}`);
    assert.ok(requestedUrls.every((url) => url.includes("variant=thumb")));
    assert.equal(client.imageSrc!("host_1", "img_5").src, "/wxtmp/thumb_img_5.jpg");
    assert.equal(client.imageSrc!("host_1", "img_3").src, "/wxtmp/thumb_img_3.jpg");
    assert.equal(client.imageSrc!("host_1", "img_3").failed, false);
    client.clear();
  });
});

describe("sendFlow, view models, controller & demo sandbox attachments", () => {
  test("sendFlow allows attachment-only send, guards uploading/error states, and clears on submit", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const writes = createWriteRpcApi({
      client: {
        request: async (_method, _hostId, params) => {
          sentPayloads.push(params as Record<string, unknown>);
          return {
            ok: true,
            value: { conversationId: "c1", messageId: "m_user_1", runId: "r_att_1" } as never
          };
        },
        pendingCount: () => 0,
        settle: () => true,
        settleError: () => true,
        rejectAll: () => {},
        rejectAllForHost: () => {},
        dispose: () => {}
      },
      getHostId: () => "host_1",
      entropy: deterministicEntropy(),
      canWrite: () => true,
      isoNow: () => "2026-09-01T10:00:00.000Z"
    });

    let failFirst = true;
    const stubAttachments = createAttachmentClient({
      api: {
        kind: "stub",
        login: async () => ({ code: "c" }),
        scanCode: async () => ({ result: "" }),
        getStorageSync: () => undefined,
        setStorageSync: () => undefined,
        removeStorageSync: () => undefined,
        request: async () => ({ statusCode: 200, data: {} as never }),
        connectSocket: () => {
          throw new Error("unused");
        },
        onNetworkStatusChange: () => () => undefined,
        getClientInfo: () => ({ SDKVersion: "3.5.0" }),
        getEnvVersion: () => "develop",
        uploadFile: async () => {
          if (failFirst) {
            failFirst = false;
            return { statusCode: 500, data: JSON.stringify({ code: "internal_error" }) };
          }
          return {
            statusCode: 200,
            data: JSON.stringify({
              attachment: {
                attachmentId: "att_ready_1",
                kind: "image",
                name: "diagram.png",
                mimeType: "image/png",
                size: 4096
              }
            })
          };
        }
      },
      httpBaseUrl: "https://relay.example",
      credential: { getAccessToken: () => "tok", handleAuthRejected: async () => false, clear: () => {} }
    });

    const flow = createSendFlow({
      writes,
      attachments: stubAttachments,
      getHostId: () => "host_1",
      getLatestRunId: () => null,
      loadMessages: async () => ({ ok: true })
    });

    await flow.addAttachments("c1", [{ path: "/tmp/diagram.png", name: "diagram.png", size: 4096 }]);
    assert.equal(flow.attachments("c1").length, 1);
    assert.equal(flow.attachments("c1")[0].status, "error");

    const blocked = await flow.send("c1");
    assert.equal(blocked.started, false);

    await flow.retryAttachment("c1", flow.attachments("c1")[0].localId);
    assert.equal(flow.attachments("c1")[0].status, "ready");

    // Empty text + ready attachment must be allowed
    const ok = await flow.send("c1");
    assert.equal(ok.started, true);
    assert.deepEqual(sentPayloads, [{ conversationId: "c1", content: "", attachmentIds: ["att_ready_1"] }]);
    assert.equal(flow.attachments("c1").length, 0);
  });

  test("buildChatView, diffChatPageData, and demo sandbox handle attachment rendering and diffs", async () => {
    const demoApi: WechatApi = {
      kind: "demo-wx",
      login: async () => ({ code: "c" }),
      scanCode: async () => ({ result: "" }),
      getStorageSync: () => undefined,
      setStorageSync: () => undefined,
      removeStorageSync: () => undefined,
      request: async () => ({ statusCode: 200, data: {} as never }),
      connectSocket: () => {
        throw new Error("unused");
      },
      onNetworkStatusChange: () => () => undefined,
      getClientInfo: () => ({ SDKVersion: "3.5.0" }),
      getEnvVersion: () => "develop"
    };
    const host = createDemoSandboxHost({ streamIntervalMs: 5 });
    const demoClient = createDemoAttachmentClient(demoApi, host);
    const up = await demoClient.upload({
      hostId: host.hostId,
      file: { path: "/wxtmp/shot.png", name: "shot.png", size: 2048, mimeType: "image/png" }
    });
    assert.equal(up.ok, true);
    if (up.ok) {
      assert.equal(demoClient.mediaUrl(host.hostId, up.attachment.attachmentId), "/wxtmp/shot.png");
    }

    const msg: MessageSummary = {
      messageId: "m_att",
      conversationId: "c1",
      role: "assistant",
      content: "",
      attachments: [
        { attachmentId: "att_img", kind: "image", name: "chart.png", mimeType: "image/png", size: 1500 }
      ],
      createdAt: "2026-09-01T10:00:00.000Z"
    };
    const thread = {
      conversationId: "c1",
      items: [msg],
      cursor: null,
      hasMore: false,
      fetchSeq: 1,
      loading: false,
      loaded: true,
      loadedOlder: false,
      error: null,
      truncated: false
    };
    const conn = {
      status: "online" as const,
      reasonCode: null,
      reasonMessage: "",
      attempt: 0,
      nextRetryInMs: null,
      connectionId: "conn_1",
      serverTime: null,
      limits: null,
      suspended: false,
      violations: 0,
      droppedFrames: 0,
      heartbeatMissed: 0,
      resyncRequired: false,
      resumeFrom: null,
      lastViolation: null,
      diagnostics: []
    };
    const before = buildChatView("c1", "Test", thread, conn, { enabled: true, draft: "", state: null }, {
      run: null,
      decisions: [],
      stopState: null,
      decisionState: () => null,
      resolveMediaUrl: () => ""
    });
    assert.equal(before.messages.length, 1);
    assert.equal(before.messages[0].hasBubble, false);
    assert.equal(before.messages[0].imageAttachments?.length, 1);
    assert.equal(before.messages[0].fileAttachments?.length, 0);
    assert.equal(before.messages[0].attachments[0].mediaUrl, "");

    const afterView = buildChatView("c1", "Test", thread, conn, { enabled: true, draft: "", state: null }, {
      run: null,
      decisions: [],
      stopState: null,
      decisionState: () => null,
      resolveMediaUrl: (id) => `https://relay.example/v1/media?ticket=t_${id}`
    });
    const toPage = (v: ReturnType<typeof buildChatView>): ChatPageData => ({
      ...v,
      showComposer: v.canSend,
      modelPicker: { open: false, loading: false, saving: false, current: null, models: [], error: "" },
      canPickModel: true,
      attachmentPickerOpen: false,
      imageGallery: null,
      usagePill: null,
      usageSheetOpen: false,
      digestRail: EMPTY_DIGEST_RAIL,
      digestSheet: EMPTY_DIGEST_SHEET,
      butlerCompanion: EMPTY_CHAT_BUTLER_COMPANION,
      scheduledSend: EMPTY_CHAT_SCHEDULED_SEND,
      highlightedMessageId: ""
    });
    const patch = diffChatPageData(toPage(before), toPage(afterView));
    assert.ok(patch);
    assert.equal(Array.isArray(patch["messages[0].attachments"]), true);
    assert.equal(Array.isArray(patch["messages[0].imageAttachments"]), true);

    host.dispose();
  });

  test("buildChatView renders assistant generated images outside bubble and clears finished run on image-only replies", () => {
    const conn = {
      status: "online" as const,
      reasonCode: null,
      reasonMessage: "",
      attempt: 0,
      nextRetryInMs: null,
      connectionId: "conn_gen",
      serverTime: null,
      limits: null,
      suspended: false,
      violations: 0,
      droppedFrames: 0,
      heartbeatMissed: 0,
      resyncRequired: false,
      resumeFrom: null,
      lastViolation: null,
      diagnostics: []
    };
    const imgOnlyThread = {
      conversationId: "c_gen",
      items: [
        {
          messageId: "m_asst_img_only",
          conversationId: "c_gen",
          role: "assistant" as const,
          runId: "r_gen_1",
          content: "",
          attachments: [
            {
              attachmentId: "att_gen_1",
              kind: "image" as const,
              name: "gen-diagram.png",
              mimeType: "image/png",
              size: 42_000
            },
            {
              attachmentId: "att_gen_svg",
              kind: "image" as const,
              name: "architecture.svg",
              mimeType: "image/svg+xml",
              size: 1_800
            }
          ],
          createdAt: "2026-09-01T10:00:02.000Z"
        }
      ],
      cursor: null,
      fetchSeq: 1,
      hasMore: false,
      loading: false,
      loadingOlder: false,
      loaded: true,
      loadedOlder: false,
      error: null,
      truncated: false
    };

    const finishedRun = {
      runId: "r_gen_1",
      conversationId: "c_gen",
      status: "finished" as const,
      items: [],
      lastIndex: -1,
      revision: 1,
      errorMessage: null,
      updatedAt: "2026-09-01T10:00:03.000Z"
    };

    const view = buildChatView("c_gen", "Gen", imgOnlyThread, conn, { enabled: true, draft: "", state: null }, {
      run: finishedRun,
      decisions: [],
      stopState: null,
      decisionState: () => null,
      resolveMediaUrl: (id) => `https://relay.example/v1/media?ticket=tk_${id}`
    });
    assert.equal(view.messages.length, 1);
    assert.equal(view.messages[0].role, "assistant");
    assert.equal(view.messages[0].hasBubble, false);
    assert.equal(view.messages[0].waiting, false);
    assert.equal(view.messages[0].imageAttachments?.length, 2);
    assert.equal(view.messages[0].fileAttachments?.length, 0);
    assert.equal(view.messages[0].imageAttachments?.[0].mediaUrl, "https://relay.example/v1/media?ticket=tk_att_gen_1");
    assert.equal(view.messages[0].imageAttachments?.[1].mediaUrl, "https://relay.example/v1/media?ticket=tk_att_gen_svg");
    // Finished run clears cleanly even when the assistant reply has no text and only generated images
    assert.equal(view.activeRun, null);
  });

  test("ChatController dispatches image picker and attachment preview/open/forward actions", async (t) => {
    const previewed: Array<{ current: string; urls: readonly string[] }> = [];
    const openedDocs: Array<{ filePath: string; fileType?: string }> = [];
    const host = createDemoSandboxHost({ streamIntervalMs: 5 });
    t.after(() => host.dispose());
    const runtime = createRecordingPageRuntime();
    const api: WechatApi = {
      kind: "ctrl-wx",
      login: async () => ({ code: "c" }),
      scanCode: async () => ({ result: "" }),
      getStorageSync: () => undefined,
      setStorageSync: () => undefined,
      removeStorageSync: () => undefined,
      request: async () => ({ statusCode: 200, data: {} as never }),
      connectSocket: (opts) => host.createSocket(opts.url),
      onNetworkStatusChange: () => () => undefined,
      getClientInfo: () => ({ SDKVersion: "3.5.0" }),
      getEnvVersion: () => "develop",
      chooseImageAttachments: async () => [{ path: "/wxtmp/pic.png", name: "pic.png", size: 321, mimeType: "image/png" }],
      previewImage: async (opts) => {
        previewed.push(opts);
      },
      openDocument: async (opts) => {
        openedDocs.push(opts);
      }
    };
    const connection = createAdminConnection({
      adminSocketUrl: "wss://demo.freebuddy.local/v1/ws/admin",
      clientVersion: "0.0.0-test",
      createSocket: (url) => host.createSocket(url),
      scheduler: createDefaultScheduler(),
      isoNow: () => new Date().toISOString(),
      nextId: nextIdFactory,
      credential: createDemoAuth().credential,
      entropy: deterministicEntropy(),
      canWrite: () => true,
      attachments: createDemoAttachmentClient(api, host)
    });
    t.after(() => connection.dispose());
    connection.setHostId(host.hostId);
    connection.connect("test");
    await waitFor(
      () => connection.stores.connection.getState().status === "online" && connection.stores.conversations.getState().items.length > 0,
      5_000,
      "demo online and conversations loaded"
    );

    let latestData: ChatPageData | null = null;
    const convId = "conv-docs";
    const controller = createChatController({
      connection,
      runtime,
      api,
      conversationId: convId,
      isDemo: () => true,
      setData: (d) => {
        latestData = d;
      }
    });
    t.after(() => controller.stop());
    controller.start();
    await waitFor(() => latestData !== null && latestData.canAttach, 5_000, "controller ready with canAttach");

    controller.onOpenAttachPicker();
    assert.equal(latestData!.attachmentPickerOpen, true);
    controller.onPickImageAttachment();
    await waitFor(
      () => (latestData?.draftAttachments.length ?? 0) === 1 && latestData?.draftAttachments[0].status === "ready",
      5_000,
      "draft attachment uploaded"
    );
    assert.equal(latestData!.canSubmit, true);

    controller.onSend();
    await waitFor(
      () => connection.stores.messages.thread(convId).items.some((m) => (m.attachments?.length ?? 0) > 0),
      5_000,
      "user message with attachment appended"
    );
    const userMsgWithAtt = connection.stores.messages.thread(convId).items.find((m) => (m.attachments?.length ?? 0) > 0)!;
    controller.onPreviewMessageImage(userMsgWithAtt.attachments![0].attachmentId, userMsgWithAtt.messageId);
    assert.deepEqual(previewed, [{ current: "/wxtmp/pic.png", urls: ["/wxtmp/pic.png"] }]);

    controller.stop();
    connection.dispose();
    host.dispose();
  });
});

describe("E2E with real Go remote-relay streaming pipe (zero Relay persistence)", () => {
  test("upload -> send attachmentIds -> deliverable -> media ticket -> download", { timeout: 30_000 }, async (t) => {
    const relay = await startRelay();
    t.after(() => relay.stop());
    const { hostId, adminToken, hostToken } = relay;

    const workDir = mkdtempSync(join(tmpdir(), "fb-mp-att-e2e-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));
    const uploadFile = join(workDir, "capture.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x41, 0x42, 0x43]);
    writeFileSync(uploadFile, pngBytes);
    const reportBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "utf8");
    const genChartBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x55, 0x66, 0x77, 0x88]);
    const thumbnailBytes = genChartBytes.subarray(0, 8);
    const imageTransfers: string[] = [];

    const storedOnHost = new Map<string, { attachment: MessageAttachment; bytes: Buffer }>();
    const sentTurns: Array<{ conversationId: string; content: string; attachmentIds?: string[] }> = [];
    const openedDocs: Array<{ filePath: string; fileType?: string }> = [];

    // Connect attachment-capable host WS to real Go Relay
    const hostSocket = createRealSocketTask(relay.hostSocketUrl, {
      headers: {
        Authorization: `Bearer ${hostToken}`,
        "X-Host-Id": hostId,
        "X-FreeBuddy-Capabilities": "att1"
      }
    });
    t.after(() => hostSocket.close(1000, "done"));
    let hostOnline = false;
    hostSocket.onMessage(async (event) => {
      if (typeof event.data !== "string") return;
      const frame = JSON.parse(event.data) as {
        type: string;
        id: string;
        hostId?: string;
        payload: Record<string, unknown>;
      };
      if (frame.type === "auth.ok") {
        hostOnline = true;
        return;
      }
      if (frame.type !== "rpc.request") return;
      const method = String(frame.payload.method ?? "");
      const params = (frame.payload.params ?? {}) as Record<string, unknown>;
      const reply = (ok: boolean, resultOrErr: unknown) => {
        hostSocket.send(
          JSON.stringify({
            v: 1,
            type: "rpc.response",
            id: `msg_host_${Date.now()}`,
            hostId,
            sentAt: new Date().toISOString(),
            payload: ok
              ? { requestId: frame.id, ok: true, result: resultOrErr }
              : { requestId: frame.id, ok: false, error: resultOrErr }
          })
        );
      };

      if (method === "sync.snapshot") {
        reply(true, {
          baseSeq: 0,
          host: {
            hostId,
            online: true,
            appVersion: "0.11.6",
            protocolVersion: 1,
            remoteEnabled: true,
            activeRunCount: 0,
            pendingDecisionCount: 0,
            activeTerminalCount: 0,
            serverTime: new Date().toISOString()
          },
          projects: [],
          agents: [],
          conversations: [
            { conversationId: "conv_att_e2e", title: "Att E2E", archived: false, updatedAt: new Date().toISOString() }
          ],
          activeRuns: [],
          pendingDecisions: [],
          activeTasks: []
        });
        return;
      }

      if (method === "attachment.transfer") {
        if (params.direction === "upload") {
          const transferId = String(params.transferId);
          const transferToken = String(params.transferToken);
          const pulled = await new Promise<Buffer>((resolve, reject) => {
            const target = new URL(`${relay.httpBaseUrl}/v1/transfers/upload`);
            const req = httpRequest(
              {
                hostname: target.hostname,
                port: target.port,
                path: target.pathname,
                method: "GET",
                agent: false,
                headers: { "X-Transfer-Id": transferId, "X-Transfer-Token": transferToken }
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () =>
                  res.statusCode === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error(`status ${res.statusCode}`))
                );
              }
            );
            req.on("error", reject);
            req.end();
          });
          const att: MessageAttachment = {
            attachmentId: "att_e2e_up_1",
            kind: "image",
            name: String(params.name || "capture.png"),
            mimeType: "image/png",
            size: pulled.byteLength
          };
          storedOnHost.set(att.attachmentId, { attachment: att, bytes: pulled });
          reply(true, { direction: "upload", attachment: att });
          return;
        }
        if (params.direction === "download") {
          const transferId = String(params.transferId);
          const transferToken = String(params.transferToken);
          const attId = String(params.attachmentId);
          if (attId !== "att_e2e_report_1") imageTransfers.push(String(params.variant ?? "original"));
          const entry = attId === "att_e2e_report_1"
            ? {
                attachment: {
                  attachmentId: "att_e2e_report_1",
                  kind: "document" as const,
                  name: "deliverable.pdf",
                  mimeType: "application/pdf",
                  size: reportBytes.byteLength
                },
                bytes: reportBytes
              }
            : attId === "att_e2e_gen_img_1"
              ? {
                  attachment: {
                    attachmentId: "att_e2e_gen_img_1",
                    kind: "image" as const,
                    name: "gen-chart.png",
                    mimeType: "image/png",
                    size: genChartBytes.byteLength
                  },
                  bytes: params.variant === "thumb" ? thumbnailBytes : genChartBytes
                }
              : storedOnHost.get(attId);
          if (!entry) {
            reply(false, { code: "not_found", message: "missing", retryable: false });
            return;
          }
          await new Promise<void>((resolve, reject) => {
            const target = new URL(`${relay.httpBaseUrl}/v1/transfers/download`);
            const req = httpRequest(
              {
                hostname: target.hostname,
                port: target.port,
                path: target.pathname,
                method: "POST",
                agent: false,
                headers: {
                  "X-Transfer-Id": transferId,
                  "X-Transfer-Token": transferToken,
                  "Content-Type": entry.attachment.mimeType,
                  "Content-Length": String(entry.bytes.byteLength),
                  "X-Content-Length": String(entry.bytes.byteLength),
                  "X-File-Name": encodeURIComponent(entry.attachment.name)
                }
              },
              (res) => {
                res.resume();
                res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`status ${res.statusCode}`))));
              }
            );
            req.on("error", reject);
            req.end(entry.bytes);
          });
          reply(true, { direction: "download", streamed: true });
          return;
        }
      }

      if (method === "conversation.send") {
        sentTurns.push({
          conversationId: String(params.conversationId),
          content: String(params.content ?? ""),
          attachmentIds: Array.isArray(params.attachmentIds) ? (params.attachmentIds as string[]) : undefined
        });
        reply(true, { conversationId: "conv_att_e2e", messageId: "m_user_e2e", runId: "r_att_e2e" });
        return;
      }

      if (method === "message.list") {
        const upAtt = storedOnHost.get("att_e2e_up_1")?.attachment;
        reply(true, {
          items: [
            ...(upAtt
              ? [
                  {
                    messageId: "m_user_e2e",
                    conversationId: "conv_att_e2e",
                    role: "user",
                    content: "",
                    attachments: [upAtt],
                    createdAt: "2026-09-01T10:00:00.000Z"
                  }
                ]
              : []),
            {
              messageId: "m_asst_e2e",
              conversationId: "conv_att_e2e",
              role: "assistant",
              runId: "r_att_e2e",
              content: "已生成交付报告，请查看附件。",
              attachments: [
                {
                  attachmentId: "att_e2e_report_1",
                  kind: "document",
                  name: "deliverable.pdf",
                  mimeType: "application/pdf",
                  size: reportBytes.byteLength
                },
                {
                  attachmentId: "att_e2e_gen_img_1",
                  kind: "image",
                  name: "gen-chart.png",
                  mimeType: "image/png",
                  size: genChartBytes.byteLength
                }
              ],
              createdAt: "2026-09-01T10:00:01.000Z"
            }
          ],
          nextCursor: null
        });
        return;
      }
    });

    await waitFor(() => hostOnline, 10_000, "e2e fake host online");

    const wxApi = createRealWechatApi({ loginCode: () => "unused" });
    const previews: string[] = [];
    wxApi.previewImage = async ({ current }) => { previews.push(current); };
    wxApi.openDocument = async (opts) => {
      openedDocs.push(opts);
    };
    const credential: AdminCredential = {
      getAccessToken: () => adminToken,
      handleAuthRejected: async () => false,
      clear: () => {}
    };
    const attachmentClient = createAttachmentClient({
      api: wxApi,
      httpBaseUrl: relay.httpBaseUrl,
      credential
    });
    const connection = createAdminConnection({
      adminSocketUrl: relay.adminSocketUrl,
      clientVersion: "0.0.0-e2e",
      createSocket: (url) => wxApi.connectSocket({ url }),
      scheduler: createDefaultScheduler(),
      isoNow: () => new Date().toISOString(),
      nextId: nextIdFactory,
      credential,
      entropy: deterministicEntropy(),
      canWrite: () => true,
      attachments: attachmentClient
    });
    t.after(() => connection.dispose());
    connection.setHostId(hostId);
    connection.connect("att-e2e");
    await waitFor(() => connection.stores.connection.getState().status === "online", 10_000, "e2e admin online");

    // 1. Upload PNG through Relay streaming pipe -> host
    await connection.sends.addAttachments("conv_att_e2e", [
      { path: uploadFile, name: "capture.png", size: pngBytes.byteLength, mimeType: "image/png" }
    ]);
    assert.equal(connection.sends.attachments("conv_att_e2e").length, 1);
    assert.equal(connection.sends.attachments("conv_att_e2e")[0].status, "ready");
    assert.deepEqual(storedOnHost.get("att_e2e_up_1")?.bytes, pngBytes);

    // 2. Send attachment-only turn (content: "")
    const sendRes = await connection.sends.send("conv_att_e2e");
    assert.equal(sendRes.started, true);
    assert.deepEqual(sentTurns, [
      { conversationId: "conv_att_e2e", content: "", attachmentIds: ["att_e2e_up_1"] }
    ]);
    await waitFor(
      () => connection.stores.messages.thread("conv_att_e2e").items.length === 2,
      10_000,
      "e2e thread messages loaded"
    );

    // 3. Mint ticket & download uploaded PNG and assistant PDF report
    const assistantMsg = connection.stores.messages.thread("conv_att_e2e").items[1];
    assert.equal(assistantMsg.attachments?.[0]?.attachmentId, "att_e2e_report_1");
    const openOut = await connection.attachments.openAttachment(hostId, assistantMsg.attachments![0]);
    assert.equal(openOut.ok, true);
    assert.equal(openedDocs.length, 1);
    assert.equal(openedDocs[0].fileType, "pdf");
    assert.deepEqual(readFileSync(openedDocs[0].filePath), reportBytes);
    rmSync(dirname(openedDocs[0].filePath), { recursive: true, force: true });

    // 3b. ChatController automatically mints a media ticket for the assistant's generated image
    // and exposes its mediaUrl on imageAttachments outside the bubble.
    let controllerView: ChatPageData | null = null;
    const ctrl = createChatController({
      connection,
      runtime: createRecordingPageRuntime(),
      api: wxApi,
      conversationId: "conv_att_e2e",
      setData: (view) => {
        controllerView = view;
      }
    });
    t.after(() => ctrl.stop());
    ctrl.start();
    await waitFor(
      () => {
        const asstView = controllerView?.messages.find((m) => m.id === "m_asst_e2e");
        return Boolean(asstView?.imageAttachments?.[0]?.renderUrl);
      },
      10_000,
      "ChatController downloaded a local preview for the assistant generated image"
    );
    const asstView = controllerView!.messages.find((m) => m.id === "m_asst_e2e")!;
    assert.equal(asstView.fileAttachments?.length, 1);
    assert.equal(asstView.imageAttachments?.length, 1);
    const genImgUrl = asstView.imageAttachments![0].mediaUrl;
    assert.match(genImgUrl, /\/v1\/media\?ticket=/);
    const thumb = asstView.imageAttachments![0].renderUrl;
    assert.ok(thumb.startsWith(join(tmpdir(), "fb-wx-dl-")));
    t.after(() => rmSync(dirname(thumb), { recursive: true, force: true }));
    assert.deepEqual(readFileSync(thumb), thumbnailBytes);
    ctrl.onPreviewMessageImage("att_e2e_up_1", "m_user_e2e");
    ctrl.onPreviewMessageImage("att_e2e_gen_img_1", "m_asst_e2e");
    assert.deepEqual(previews, [uploadFile]);
    const fullscreenImage = () => controllerView?.imageGallery?.items[0];
    assert.equal(fullscreenImage()?.src, thumb);
    assert.equal(fullscreenImage()?.originalStatus, "available");
    assert.deepEqual(imageTransfers, ["thumb"]);
    ctrl.onDownloadGalleryOriginal("att_e2e_gen_img_1");
    await waitFor(() => !!fullscreenImage() && !fullscreenImage()?.originalStatus, 10_000, "requested original was delivered");
    const original = fullscreenImage()!.src;
    assert.ok(original.startsWith(join(tmpdir(), "fb-wx-dl-")));
    t.after(() => rmSync(dirname(original), { recursive: true, force: true }));
    assert.deepEqual(readFileSync(original), genChartBytes);
    ctrl.onCloseImageGallery();
    ctrl.onPreviewMessageImage("att_e2e_gen_img_1", "m_asst_e2e");
    assert.deepEqual(previews, [uploadFile, original]);
    assert.deepEqual(imageTransfers, ["thumb", "original"]);

    // 4. Verify Relay tempDir only contains SQLite files (zero attachment artifacts on disk)
    const relayFiles = readdirSync(relay.tempDir);
    assert.equal(relayFiles.some((name) => name.includes("capture") || name.includes("deliverable")), false);
  });
});
