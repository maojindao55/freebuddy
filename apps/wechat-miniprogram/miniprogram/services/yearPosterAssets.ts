import type { AppSession } from "./appSession";
import type { PosterAssets, YearPoster } from "./yearPoster";

function load(canvas: WechatMiniprogram.Canvas, path: string) {
  return new Promise<WechatMiniprogram.Image | undefined>(resolve => {
    const image = canvas.createImage();
    const timer = setTimeout(() => resolve(undefined), 2200);
    image.onload = () => { clearTimeout(timer); resolve(image); };
    image.onerror = () => { clearTimeout(timer); resolve(undefined); };
    image.src = path;
  });
}

export async function posterAssets(canvas: WechatMiniprogram.Canvas, poster: YearPoster, session: AppSession | null,
  onSummaryReady?: (assets: PosterAssets) => void, letterAvatar?: string) {
  const avatars: Record<string, WechatMiniprogram.Image> = {};
  const assets: PosterAssets = { avatars };
  async function loadAvatar() {
    if (poster.style !== "letter" || !letterAvatar || !/^\/assets\/agents\/[a-z0-9-]+\.png$/.test(letterAvatar)) return;
    const image = await load(canvas, letterAvatar);
    if (image) avatars[letterAvatar] = image;
  }
  async function loadSummary() {
    if (poster.style !== "summary") return;
    const paths = new Set([...(poster.lineup?.agents ?? []), ...(poster.lineup?.models ?? [])].map(row => row.src));
    [assets.landscape, assets.metrics] = await Promise.all([
      load(canvas, "/assets/year-review/night.jpg"),
      load(canvas, "/assets/year-review/metrics.png"),
      ...[...paths].map(async path => {
        const image = await load(canvas, path).catch(() => undefined);
        if (image) avatars[path] = image;
      })
    ]);
    // A slow code request should not hold up the local preview.
    if (!assets.code) onSummaryReady?.(assets);
  }
  // No credentials or personal parameters. Demo mode stays entirely offline.
  async function downloadCode() {
    if (!session?.api.downloadFile) return;
    const file = await session.api.downloadFile({
      url: session.environment.httpBaseUrl + "/v1/wechat/year-review-code", timeout: 4000
    });
    if (file.statusCode === 200 && file.tempFilePath) assets.code = await load(canvas, file.tempFilePath);
  }
  await Promise.all([loadAvatar(), loadSummary(), downloadCode()].map(promise => promise.catch(() => undefined)));
  return assets;
}
