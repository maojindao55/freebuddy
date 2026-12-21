import { useEffect, useRef, useState } from "react";
import { QRCode } from "antd";
import { ArrowLeft, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAccountStore } from "@/store/accountStore";

export function AccountLogin({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [qr, setQr] = useState<DesktopLogin | null>(null);
  const [error, setError] = useState<"expired" | "failed" | null>(null);
  const [confirming, setConfirming] = useState<"admin" | "member" | null>(null);
  const [devError, setDevError] = useState(false);
  const pollNowRef = useRef<(() => void) | null>(null);
  const signedIn = useAccountStore((s) => s.signedIn);

  useEffect(() => {
    const api = window.freebuddy?.account;
    if (!api) return;
    let active = true;
    let timer: number | undefined;
    let inFlight = false;
    let retryImmediately = false;
    let currentLogin: DesktopLogin | null = null;
    setQr(null);
    setError(null);
    setConfirming(null);
    setDevError(false);

    const schedule = (login: DesktopLogin, delay: number) => {
      if (!active) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void poll(login), delay);
    };

    const poll = async (login: DesktopLogin) => {
      if (!active) return;
      if (inFlight) {
        retryImmediately = true;
        return;
      }
      if (Date.now() >= login.expiresAt) {
        setError("expired");
        void api.cancel().catch(() => {});
        return;
      }
      inFlight = true;
      let done = false;
      try {
        const result = await api.poll();
        if (!active) return;
        if (result === "expired") {
          setError("expired");
          done = true;
          return;
        }
        if (result !== "pending") {
          signedIn(result);
          onBack();
          done = true;
          return;
        }
      } catch {
        // A temporary network interruption must not invalidate a scanned QR.
      } finally {
        inFlight = false;
      }
      if (!active || done) return;
      if (retryImmediately) {
        retryImmediately = false;
        void poll(login);
        return;
      }
      schedule(login, 2000);
    };

    pollNowRef.current = () => {
      if (!active || !currentLogin) return;
      window.clearTimeout(timer);
      void poll(currentLogin);
    };

    void api.start().then((login) => {
      if (!active) return;
      if (!login) return setError("failed");
      currentLogin = login;
      setQr(login);
      schedule(login, 1500);
    }).catch(() => {
      if (active) setError("failed");
    });

    return () => {
      active = false;
      pollNowRef.current = null;
      window.clearTimeout(timer);
      void api.cancel().catch(() => {});
    };
  }, [attempt, onBack, signedIn]);

  const confirmDev = async (persona: "admin" | "member") => {
    const devConfirm = window.freebuddy?.account?.devConfirm;
    if (!devConfirm || confirming) return;
    setConfirming(persona);
    setDevError(false);
    try {
      const ok = await devConfirm(persona);
      if (!ok) {
        setDevError(true);
        setConfirming(null);
        return;
      }
      pollNowRef.current?.();
    } catch {
      setDevError(true);
      setConfirming(null);
    }
  };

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
      {!error && qr?.devPersonas && qr.devPersonas.length > 0 && (
        <div className="account-dev-confirm">
          <div className="account-dev-label">{t("account.devConfirmTitle")}</div>
          <div className="account-dev-actions">
            {qr.devPersonas.map((persona) => (
              <button
                key={persona.id}
                type="button"
                className="secondary-btn"
                disabled={confirming !== null}
                onClick={() => void confirmDev(persona.id)}
              >
                {confirming === persona.id ? <LoaderCircle size={13} className="cloud-remote-spin" /> : null}
                {persona.name} · {t(persona.role === "admin" ? "account.devRoleAdmin" : "account.devRoleMember")}
              </button>
            ))}
          </div>
          {devError && <div className="account-dev-error" role="alert">{t("account.devConfirmFailed")}</div>}
        </div>
      )}
      <p className="account-note">{t("account.scanHint")}</p>
    </div>
  );
}
