import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveEnvironment } from "../miniprogram/config/runtimeConfig";
import { createSettingsController, type SettingsPageData } from "../miniprogram/pages/settings/controller";
import { createWechatApi } from "../miniprogram/platform/wechatApi";
import {
  MAX_PROFILE_AVATAR_BYTES
} from "../miniprogram/protocol/index";
import { createOperatorTokenSession } from "../miniprogram/services/adminSession";
import { createAuthSession } from "../miniprogram/services/authSession";
import { createDevConnectController } from "../miniprogram/services/devConnect";
import {
  createProfileClient,
  fetchProfileWithAuth,
  saveProfileWithAuth
} from "../miniprogram/services/profileClient";
import { createWechatAuthTokenStore } from "../miniprogram/services/tokenStore";
import { AUTH_PATHS, authResponse, createFakeAuthApi } from "./helpers/fakeAuthApi";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";
import { createFakeWechatHost } from "./helpers/fakeWechatHost";
import { PAGE_HOST, createPageHarness, settle } from "./helpers/pageHarness";

describe("profileClient", () => {
  test("getProfile handles empty and populated responses and rejects missing credentials", async () => {
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const fakeApi = createFakeAuthApi();
    const profileUrl = `${environment.httpBaseUrl}/v1/profile`;
    const client = createProfileClient({ api: fakeApi, environment });

    const missing = await client.getProfile(null);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.failure.kind, "missing_credential");
    }

    fakeApi.route(profileUrl, { statusCode: 200, data: { profile: null } });
    const empty = await client.getProfile("access-token-123456");
    assert.equal(empty.ok, true);
    if (empty.ok) {
      assert.equal(empty.value.profile, null);
    }

    const updatedAt = "2026-12-06T08:00:00.000Z";
    const avatarDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
    fakeApi.route(profileUrl, {
      statusCode: 200,
      data: {
        profile: {
          nickname: "自由伙伴",
          avatarDataUrl,
          avatarStatus: "approved",
          updatedAt
        }
      }
    });
    const populated = await client.getProfile("access-token-123456");
    assert.equal(populated.ok, true);
    if (populated.ok) {
      assert.deepEqual(populated.value.profile, {
        nickname: "自由伙伴",
        avatarDataUrl,
        avatarStatus: "approved",
        updatedAt
      });
    }
    assert.equal(fakeApi.requests.at(-1)?.header?.Authorization, "Bearer access-token-123456");
  });

  test("updateProfile validates locally and classifies moderation and rate-limit errors", async () => {
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const fakeApi = createFakeAuthApi();
    const profileUrl = `${environment.httpBaseUrl}/v1/profile`;
    const client = createProfileClient({ api: fakeApi, environment });

    const badLocal = await client.updateProfile("access-token-123456", {
      nickname: "bad\ncontrol"
    });
    assert.equal(badLocal.ok, false);
    if (!badLocal.ok) {
      assert.equal(badLocal.failure.kind, "invalid_request");
    }
    assert.equal(fakeApi.requests.length, 0);

    const errorCases = [
      {
        statusCode: 400,
        data: {
          code: "invalid_request",
          message: "rejected",
          retryable: false,
          details: { field: "nickname", reason: "content_rejected" }
        },
        expectedKind: "content_rejected"
      },
      {
        statusCode: 400,
        data: {
          code: "invalid_request",
          message: "code needed",
          retryable: false,
          details: { reason: "wechat_code_required" }
        },
        expectedKind: "wechat_code_required"
      },
      {
        statusCode: 400,
        data: {
          code: "invalid_request",
          message: "code invalid",
          retryable: false,
          details: { reason: "wechat_code_invalid" }
        },
        expectedKind: "wechat_code_invalid"
      },
      {
        statusCode: 401,
        data: { code: "unauthorized", message: "expired", retryable: false },
        expectedKind: "unauthorized"
      },
      {
        statusCode: 429,
        data: { code: "backpressure", message: "slow down", retryable: true },
        expectedKind: "rate_limited"
      }
    ] as const;

    for (const tc of errorCases) {
      fakeApi.route(profileUrl, { statusCode: tc.statusCode, data: tc.data });
      const res = await client.updateProfile("access-token-123456", { nickname: "合规昵称" });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.failure.kind, tc.expectedKind);
      }
    }
  });

  test("fetchProfileWithAuth and saveProfileWithAuth attach wechatCode and retry once after 401", async () => {
    const environment = resolveEnvironment({ envVersion: "develop", override: "local" });
    const fakeApi = createFakeAuthApi();
    const profileUrl = `${environment.httpBaseUrl}/v1/profile`;
    const client = createProfileClient({ api: fakeApi, environment });

    let token = "stale-token";
    let refreshed = false;
    const auth = {
      getAccessToken: () => token,
      needsRefresh: () => false,
      async handleAuthRejected(code: "unauthorized" | "forbidden") {
        if (code !== "unauthorized" || refreshed) return false;
        refreshed = true;
        token = "fresh-token";
        return true;
      }
    };

    let getCount = 0;
    const authFetchApi = {
      ...fakeApi,
      request<T>(req: Parameters<typeof fakeApi.request>[0]) {
        fakeApi.requests.push(req);
        if (req.url === profileUrl && req.method === "GET") {
          getCount += 1;
          if (getCount === 1) {
            return Promise.resolve({
              statusCode: 401,
              data: { code: "unauthorized", message: "expired", retryable: false }
            }) as ReturnType<typeof fakeApi.request<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: { profile: null }
          }) as ReturnType<typeof fakeApi.request<T>>;
        }
        return fakeApi.request<T>(req);
      }
    };
    const fetchClient = createProfileClient({ api: authFetchApi, environment });
    const fetched = await fetchProfileWithAuth(auth, fetchClient);
    assert.equal(fetched.ok, true);
    assert.equal(getCount, 2);

    refreshed = false;
    token = "stale-token";
    let postCount = 0;
    const authSaveApi = {
      ...fakeApi,
      request<T>(req: Parameters<typeof fakeApi.request>[0]) {
        fakeApi.requests.push(req);
        if (req.url === profileUrl && req.method === "POST") {
          postCount += 1;
          if (postCount === 1) {
            return Promise.resolve({
              statusCode: 401,
              data: { code: "unauthorized", message: "expired", retryable: false }
            }) as ReturnType<typeof fakeApi.request<T>>;
          }
          return Promise.resolve({
            statusCode: 200,
            data: {
              profile: {
                nickname: "测试用户",
                avatarStatus: "none",
                updatedAt: "2026-12-06T08:00:00.000Z"
              }
            }
          }) as ReturnType<typeof fakeApi.request<T>>;
        }
        return fakeApi.request<T>(req);
      }
    };
    const saveClient = createProfileClient({ api: authSaveApi, environment });
    const saved = await saveProfileWithAuth(
      auth,
      { login: fakeApi.login },
      saveClient,
      { nickname: "测试用户" }
    );
    assert.equal(saved.ok, true);
    assert.equal(fakeApi.loginCalls(), 1);
    const lastPost = fakeApi.requests.at(-1);
    assert.deepEqual(lastPost?.data, {
      nickname: "测试用户",
      wechatCode: "wx-login-code-abcdef"
    });
    assert.equal(lastPost?.header?.Authorization, "Bearer fresh-token");
    assert.equal(client !== undefined, true);
  });
});

describe("readAvatarDataUrl", () => {
  test("compresses avatars, detects JPEG/PNG/WebP MIME prefixes, retries if oversized, and fails above 48 KiB", async () => {
    const baseHost = createFakeWechatHost();
    const compressCalls: Array<{ quality?: number; compressedWidth?: number }> = [];
    const fileDataByPath = new Map<string, string>();
    let nextTag = 0;

    const host = {
      ...baseHost,
      compressImage(option: {
        src: string;
        quality?: number;
        compressedWidth?: number;
        compressedHeight?: number;
        success?: (res: { tempFilePath: string }) => void;
      }) {
        compressCalls.push({ quality: option.quality, compressedWidth: option.compressedWidth });
        nextTag += 1;
        option.success?.({ tempFilePath: `${option.src}#q${option.quality}` });
      },
      getFileSystemManager() {
        return {
          readFile(option: {
            filePath: string;
            encoding?: string;
            success?: (res: { data: string }) => void;
            fail?: (err: { errMsg: string }) => void;
          }) {
            const data = fileDataByPath.get(option.filePath);
            if (!data) {
              option.fail?.({ errMsg: "readFile:fail not found" });
              return;
            }
            option.success?.({ data });
          }
        };
      }
    };

    const api = createWechatApi(host);
    assert.ok(api.readAvatarDataUrl);

    fileDataByPath.set("/tmp/jpeg.img#q72", "/9j/4AAQSkZJRg==");
    assert.equal(await api.readAvatarDataUrl("/tmp/jpeg.img"), "data:image/jpeg;base64,/9j/4AAQSkZJRg==");

    fileDataByPath.set("/tmp/png.img#q72", "iVBORw0KGgoAAAANSUhEUg==");
    assert.equal(await api.readAvatarDataUrl("/tmp/png.img"), "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");

    fileDataByPath.set("/tmp/webp.img#q72", "UklGRh4AAABXRUJQ");
    assert.equal(await api.readAvatarDataUrl("/tmp/webp.img"), "data:image/webp;base64,UklGRh4AAABXRUJQ");

    // First pass > 48 KiB triggers second compression pass (quality: 40, width: 128).
    const oversizedBase64 = "iVBORw0KGgo" + "A".repeat(Math.ceil(((MAX_PROFILE_AVATAR_BYTES + 128) * 4) / 3));
    fileDataByPath.set("/tmp/big.img#q72", oversizedBase64);
    fileDataByPath.set("/tmp/big.img#q40", "iVBORw0KGgoSMALL");
    compressCalls.length = 0;
    const shrunk = await api.readAvatarDataUrl("/tmp/big.img");
    assert.equal(shrunk, "data:image/png;base64,iVBORw0KGgoSMALL");
    assert.deepEqual(compressCalls, [
      { quality: 72, compressedWidth: 160 },
      { quality: 40, compressedWidth: 128 }
    ]);

    // Still oversized after second pass -> descriptive error.
    fileDataByPath.set("/tmp/huge.img#q72", oversizedBase64);
    fileDataByPath.set("/tmp/huge.img#q40", oversizedBase64);
    await assert.rejects(api.readAvatarDataUrl("/tmp/huge.img"), /头像图片过大/);
  });
});

describe("settings controller profile management", () => {
  test("loads existing profile, preserves draft on moderation failure, and saves approved or pending updates", async () => {
    const devSession = createOperatorTokenSession();
    const authApi = createFakeAuthApi();
    const env = resolveEnvironment({ envVersion: "develop", override: "local" });
    const auth = createAuthSession({
      api: authApi,
      environment: env,
      clientVersion: "0.9.10",
      tokenStore: createWechatAuthTokenStore(authApi),
      devSession
    });
    authApi.route(AUTH_PATHS.wechat, { statusCode: 200, data: authResponse("settings-profile", 600, 3_600) });
    await auth.loginWithWeChat();

    const profileUrl = `${env.httpBaseUrl}/v1/profile`;
    const initialAvatar = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
    authApi.route(profileUrl, {
      statusCode: 200,
      header: { "X-Freebuddy-Uid": "9CA456789DEF" },
      data: {
        profile: {
          nickname: "微信助手",
          avatarDataUrl: initialAvatar,
          avatarStatus: "approved",
          updatedAt: "2026-12-06T00:00:00.000Z"
        }
      }
    });

    const h = createPageHarness({ credential: auth.credential, devSession });
    const dev = createDevConnectController({
      target: h.connection,
      envName: "local",
      envVersion: "develop",
      httpBaseUrl: env.httpBaseUrl,
      wsBaseUrl: env.wsBaseUrl
    });
    const runtime = createRecordingPageRuntime();
    const renders: SettingsPageData[] = [];

    const controller = createSettingsController({
      connection: h.connection,
      dev,
      auth,
      runtime,
      environmentName: "local",
      api: authApi,
      environment: env,
      listComputers: () =>
        Promise.resolve({
          ok: true,
          value: { hosts: [{ hostId: PAGE_HOST, displayName: "Office Mac", online: true }] }
        }),
      profileClient: createProfileClient({ api: authApi, environment: env }),
      setData: (data) => renders.push(data)
    });

    controller.start();
    await settle();

    const loaded = renders.at(-1)!;
    assert.equal(loaded.canEditProfile, true);
    assert.equal(loaded.identityLabel, "微信助手");
    assert.equal(loaded.profileNickname, "微信助手");
    assert.equal(loaded.accountUid, "9CA456789DEF");
    assert.equal(loaded.profileAvatarUrl, initialAvatar);
    assert.equal(loaded.profileAvatarStatus, "approved");
    assert.equal(loaded.profileDirty, false);

    // Edit draft.
    const nextAvatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    controller.setNicknameDraft("新昵称");
    controller.setAvatarDraft(nextAvatar);
    assert.equal(renders.at(-1)!.profileDirty, true);

    // Moderation failure keeps draft intact so user can edit and retry.
    authApi.route(profileUrl, {
      statusCode: 400,
      data: {
        code: "invalid_request",
        message: "rejected",
        retryable: false,
        details: { field: "nickname", reason: "content_rejected" }
      }
    });
    await controller.saveProfile();
    const rejected = renders.at(-1)!;
    assert.match(rejected.profileError, /未通过安全审核/);
    assert.equal(rejected.profileDirty, true);
    assert.equal(rejected.profileNickname, "新昵称");
    assert.equal(rejected.profileAvatarUrl, nextAvatar);

    // Save with pending avatar moderation status.
    authApi.route(profileUrl, {
      statusCode: 200,
      data: {
        profile: {
          nickname: "新昵称",
          avatarDataUrl: nextAvatar,
          avatarStatus: "pending",
          updatedAt: "2026-12-06T01:00:00.000Z"
        }
      }
    });
    await controller.saveProfile();
    const pendingState = renders.at(-1)!;
    assert.equal(pendingState.profileDirty, false);
    assert.equal(pendingState.profileError, "");
    assert.equal(pendingState.profileAvatarStatus, "pending");
    assert.equal(pendingState.identityLabel, "新昵称");
    assert.match(pendingState.profileNotice, /正在等待微信审核/);
    assert.deepEqual(authApi.requests.at(-1)?.data, {
      nickname: "新昵称",
      avatarDataUrl: nextAvatar,
      wechatCode: "wx-login-code-abcdef"
    });

    // Update nickname again returning approved notice.
    controller.setNicknameDraft("正式昵称");
    authApi.route(profileUrl, {
      statusCode: 200,
      data: {
        profile: {
          nickname: "正式昵称",
          avatarDataUrl: nextAvatar,
          avatarStatus: "approved",
          updatedAt: "2026-12-06T02:00:00.000Z"
        }
      }
    });
    await controller.saveProfile();
    const approvedState = renders.at(-1)!;
    assert.equal(approvedState.profileDirty, false);
    assert.equal(approvedState.profileAvatarStatus, "approved");
    assert.equal(approvedState.identityLabel, "正式昵称");
    assert.match(approvedState.profileNotice, /将同步到电脑端个人中心/);

    controller.stop();
  });
});
