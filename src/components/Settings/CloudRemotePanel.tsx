import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { QRCode } from "antd";
import { copyToClipboard } from "@/utils/clipboard";

/** Cloud Relay settings are separate from the existing LAN WebUI controls. */
export function CloudRemotePanel() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<CloudRemoteStatus | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [displayName, setDisplayName] = useState("FreeBuddy desktop");
  const [pairing, setPairing] = useState<CloudRemotePairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const api = window.freebuddy?.cloudRemote;
    if (!api) return;
    let alive = true;
    const refresh = () => void api.status().then(next => {
      if (!alive) return;
      setStatus(next);
      setEndpoint(current => current || next.endpoint);
      setPairing(current => current?.pairingId === next.pendingPairingId ? current : null);
    }).catch(() => {});
    refresh();
    const interval = window.setInterval(refresh, 5_000);
    return () => { alive = false; window.clearInterval(interval); };
  }, []);

  useEffect(() => {
    if (!pairing) return;
    const remaining = Date.parse(pairing.expiresAt) - Date.now();
    if (remaining <= 0) { setPairing(null); return; }
    const timer = window.setTimeout(() => setPairing(null), remaining);
    return () => window.clearTimeout(timer);
  }, [pairing]);

  const api = window.freebuddy?.cloudRemote;
  if (window.freebuddy?.platform === "web" || !api) return null;
  const secret = pairing ? new URL(pairing.qrPayload).searchParams.get("secret") : null;
  const waitingForPairing = status?.state === "pairing" && !!status.pendingPairingId;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("remote.cloudError")); }
    finally { setBusy(false); }
  };

  return (
    <section className="settings-section">
      <h3>{t("remote.cloudTitle")}</h3>
      <p className="settings-hint">{t("remote.cloudDescription")}</p>
      <p>{t("remote.cloudState")}: {t(`remote.cloudStates.${status?.state ?? "disabled"}`)}</p>
      {status && status.recovery !== "none" && (
        <p className="settings-hint" role="status">{t(`remote.cloudRecovery.${status.recovery}`)}</p>
      )}
      {status?.hostId && <p>{t("remote.cloudHostId")}: <code>{status.hostId}</code></p>}
      <label className="remote-field">
        <span>{t("remote.cloudEndpoint")}</span>
        <input className="remote-input" type="url" value={endpoint} disabled={busy || status?.enabled}
          onChange={event => setEndpoint(event.target.value)} placeholder="wss://example.com/v1/ws/host" />
      </label>
      <label className="remote-field">
        <span>{t("remote.cloudHostName")}</span>
        <input className="remote-input" value={displayName} maxLength={120} disabled={busy || status?.enabled}
          onChange={event => setDisplayName(event.target.value)} />
      </label>
      <div className="remote-actions">
        <button type="button" className="permission-btn" disabled={busy || status?.enabled || !endpoint || !displayName.trim()}
          onClick={() => void run(async () => {
            try {
              setPairing(await api.startPairing({ endpoint, displayName }));
            } finally {
              const next = await api.status().catch(() => null);
              if (next) {
                setStatus(next);
                setPairing(current => current?.pairingId === next.pendingPairingId ? current : null);
              }
            }
          })}>{t(status?.pendingPairingId ? "remote.cloudRefreshPairing" : "remote.cloudStartPairing")}</button>
        {status?.pendingPairingId && (
          <button type="button" className="permission-btn" disabled={busy}
            onClick={() => void run(async () => { setStatus(await api.cancelPairing()); setPairing(null); })}>
            {t("remote.cloudCancelPairing")}
          </button>
        )}
        {!waitingForPairing && (
          <button type="button" className="permission-btn" disabled={busy || status?.enabled || !status?.hostId || status?.state === "protocol_incompatible" || status?.state === "revoked"}
            onClick={() => void run(async () => { setStatus(await api.connect()); setPairing(null); })}>
            {t("remote.cloudConnect")}
          </button>
        )}
        <button type="button" className="permission-btn" disabled={busy || !status?.enabled}
          onClick={() => void run(async () => { setStatus(await api.disconnect()); setPairing(null); })}>
          {t("remote.cloudDisconnect")}</button>
        {status?.hostId && (
          <button type="button" className="permission-btn" disabled={busy || !!status.pendingPairingId}
            onClick={() => {
              if (!window.confirm(t("remote.cloudForgetConfirmation"))) return;
              void run(async () => { setStatus(await api.clearLocalCredentials()); setPairing(null); });
            }}>
            {t("remote.cloudForgetCredentials")}
          </button>
        )}
      </div>
      {pairing && secret && (
        <div className="remote-access-body">
          <p>{t("remote.cloudPairingHint")}</p>
          <QRCode value={pairing.qrPayload} size={224} bordered={false} />
          <p>{t("remote.cloudPairingId")}: <code>{pairing.pairingId}</code></p>
          <p>{t("remote.cloudDisplayCode")}: <code>{pairing.displayCode}</code></p>
          <p>{t("remote.cloudExpires")}: {new Date(pairing.expiresAt).toLocaleString()}</p>
          <button type="button" className="permission-btn" onClick={() => void copyToClipboard(pairing.pairingId)}>
            {t("remote.cloudCopyPairingId")}</button>
          <button type="button" className="permission-btn" onClick={() => void copyToClipboard(secret)}>
            {t("remote.cloudCopySecret")}</button>
          <p className="settings-hint">{t("remote.cloudSecretWarning")}</p>
        </div>
      )}
      {error && <p role="alert" className="settings-hint">{error}</p>}
    </section>
  );
}
