import { useEffect, useState } from "react";
import { QRCode } from "antd";
import { ArrowLeft, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAccountStore } from "@/store/accountStore";

export function AccountLogin({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [qr, setQr] = useState<DesktopLogin | null>(null);
  const [error, setError] = useState<"expired" | "failed" | null>(null);
  const signedIn = useAccountStore((s) => s.signedIn);

  useEffect(() => {
    const api = window.freebuddy?.account;
    if (!api) return;
    let active = true;
    let timer: number;
    setQr(null);
    setError(null);
    const poll = async (login: DesktopLogin) => {
      if (!active) return;
      if (Date.now() >= login.expiresAt) {
        setError("expired");
        void api.cancel().catch(() => {});
        return;
      }
      try {
        const result = await api.poll();
        if (!active) return;
        if (result === "expired") return setError("expired");
        if (result !== "pending") {
          signedIn(result);
          onBack();
          return;
        }
      } catch {
        // A temporary network interruption must not invalidate a scanned QR.
      }
      if (active) timer = window.setTimeout(() => void poll(login), 2000);
    };
    void api.start().then((login) => {
      if (!active) return;
      if (!login) return setError("failed");
      setQr(login);
      timer = window.setTimeout(() => void poll(login), 1500);
    }).catch(() => {
      if (active) setError("failed");
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      void api.cancel().catch(() => {});
    };
  }, [attempt, onBack, signedIn]);

  return (
    <div className="account-login">
      <button type="button" className="sidebar-user-item" onClick={onBack}>
        <ArrowLeft size={15} />{t("account.wechatLogin")}
      </button>
      <div className="account-qr" aria-live="polite">
        {error ? (
          <>
            <span>{t("account." + error)}</span>
            <button type="button" className="secondary-btn" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw size={14} /> {t("account.retry")}
            </button>
          </>
        ) : qr ? (
          <>
            <QRCode value={qr.qrPayload} size={166} color="#0f172a" bgColor="#fff" bordered={false} />
            <span>{t("account.check")} <strong>{qr.check}</strong></span>
          </>
        ) : <LoaderCircle size={20} className="cloud-remote-spin" aria-label={t("account.loading")} />}
      </div>
      <p className="account-note">{t("account.scanHint")}</p>
    </div>
  );
}
