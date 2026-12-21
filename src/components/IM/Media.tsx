import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, ZoomIn } from "lucide-react";
import { useImageLightbox } from "@/components/CLI/ImageLightbox";
import { imCall } from "@/store/imStore";

const MAX_PHOTO_CACHE_ENTRIES = 48;
const photoCache = new Map<string, string>();

function readPhotoCache(key: string): string {
  const hit = photoCache.get(key);
  if (!hit) return "";
  photoCache.delete(key);
  photoCache.set(key, hit);
  return hit;
}

function writePhotoCache(key: string, dataUrl: string) {
  photoCache.delete(key);
  photoCache.set(key, dataUrl);
  while (photoCache.size > MAX_PHOTO_CACHE_ENTRIES) {
    const oldest = photoCache.keys().next().value;
    if (oldest === undefined) break;
    photoCache.delete(oldest);
  }
}

function renderAt(source: ImageBitmap, maxEdge: number, qualities: number[], maxChars: number): string {
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  for (const quality of qualities) {
    const data = canvas.toDataURL("image/jpeg", quality);
    if (data.startsWith("data:image/jpeg;base64,") && data.length < maxChars) return data;
  }
  return "";
}

export async function compressPhoto(file: File) {
  if (!/^image\/(?:jpeg|png|webp)$/i.test(file.type) || file.size > 16 * 1024 * 1024) throw new Error("badImage");
  const source = await createImageBitmap(file);
  try {
    const preferred = renderAt(source, 1280, [0.82, 0.7, 0.58, 0.45, 0.35], 480_000);
    if (preferred) return preferred;
    const compact = renderAt(source, 960, [0.72, 0.58, 0.45], 700_000);
    if (compact) return compact;
    throw new Error("badImage");
  } finally {
    source.close();
  }
}

export function Photo({ uid, id, evidence = false }: { uid: string; id: number; evidence?: boolean }) {
  const { t } = useTranslation();
  const cacheKey = `${uid}:${evidence ? "e" : "m"}:${id}`;
  const [src, setSrc] = useState(() => readPhotoCache(cacheKey));
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { open: openLightbox } = useImageLightbox();
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const cached = readPhotoCache(cacheKey);
    if (cached && attempt === 0) {
      setSrc(cached);
      setFailed(false);
      return;
    }
    if (!cached) setSrc("");
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void imCall<{ image: string }>(uid, evidence ? "evidence" : "momentImage", { id }).then(result => {
        if (!result.image.startsWith("data:image/jpeg;base64,")) throw new Error();
        writePhotoCache(cacheKey, result.image);
        if (active) { setFailed(false); setSrc(result.image); }
      }).catch(() => {
        photoCache.delete(cacheKey);
        if (active) setFailed(true);
      });
    });
    observer.observe(container.current!);
    return () => { active = false; observer.disconnect(); };
  }, [uid, id, evidence, attempt, cacheKey]);
  return <div className="im-photo" ref={container}>
    {src ? (
      <button type="button" className="im-photo-trigger" onClick={() => openLightbox({ src, alt: t("im.image") })} aria-label={t("im.image")}>
        <img alt={t("im.image")} src={src} />
        <span className="im-photo-zoom" aria-hidden="true"><ZoomIn size={15} /></span>
      </button>
    ) : failed ? (
      <button type="button" className="im-photo-retry" onClick={() => { setFailed(false); setAttempt(a => a + 1); }}>
        <RefreshCw size={13} aria-hidden="true" />
        {t("account.retry")}
      </button>
    ) : (
      <div className="im-photo-skeleton" role="status" aria-label={t("account.loading")} />
    )}
  </div>;
}
