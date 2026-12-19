import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, Modal } from "antd";
import { imCall } from "@/store/imStore";

export async function compressPhoto(file: File) {
  if (!/^image\/(?:jpeg|png|webp)$/i.test(file.type) || file.size > 16 * 1024 * 1024) throw new Error("badImage");
  const source = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(source.width, source.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.75, 0.55, 0.38]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.startsWith("data:image/jpeg;base64,") && data.length < 1398100) return data;
    }
    throw new Error("badImage");
  } finally {
    source.close();
  }
}

export function Photo({ uid, id, evidence = false }: { uid: string; id: number; evidence?: boolean }) {
  const { t } = useTranslation();
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void imCall<{ image: string }>(uid, evidence ? "evidence" : "image", { id }).then(result => {
        if (!result.image.startsWith("data:image/jpeg;base64,")) throw new Error();
        if (active) setSrc(result.image);
      }).catch(() => { if (active) setFailed(true); });
    });
    observer.observe(container.current!);
    return () => { active = false; observer.disconnect(); };
  }, [uid, id, evidence, attempt]);
  return <div className="im-photo" ref={container}>
    {src ? <button onClick={() => setZoom(true)}><img alt={t("im.image")} src={src} /></button>
      : failed ? <button onClick={() => { setFailed(false); setAttempt(a => a + 1); }}>{t("account.retry")}</button>
      : t("account.loading")}
    {zoom && <Modal open footer={null} centered width="80vw" onCancel={() => setZoom(false)}>
      <Image preview={false} src={src} alt={t("im.image")} style={{ maxHeight: "78vh", objectFit: "contain" }} />
    </Modal>}
  </div>;
}
