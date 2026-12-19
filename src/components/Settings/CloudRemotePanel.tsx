import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QRCode } from "antd";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Globe,
  KeyRound,
  Laptop,
  Link2,
  Loader2,
  Lock,
  Moon,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Trash2,
  Unplug,
  User,
  Wifi,
  X
} from "lucide-react";
import { useAccountStore } from "@/store/accountStore";
import { copyToClipboard } from "@/utils/clipboard";

type CloudState = CloudRemoteStatus["state"];
type StatusTone = "online" | "pending" | "danger" | "neutral";
type CopyField = "hostId" | "pairingId" | "secret";

const DEFAULT_CLOUD_RELAY_ENDPOINT = "wss://fb.okrd.cn/v1/ws/host";

function getStatusTone(state: CloudState): StatusTone {
  if (state === "online") return "online";
  if (
    state === "pairing" ||
    state === "connecting" ||
    state === "authenticating" ||
    state === "backoff"
  ) {
    return "pending";
  }
  if (
    state === "revoked" ||
    state === "protocol_incompatible" ||
    state === "auth_failed"
  ) {
    return "danger";
  }
  return "neutral";
}

function extractSecret(qrPayload: string): string | null {
  try {
    return new URL(qrPayload).searchParams.get("secret");
  } catch {
    return null;
  }
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** Cloud Relay settings for pairing this desktop host with the WeChat Mini Program. */
export function CloudRemotePanel() {
  const { t } = useTranslation();
  const status = useAccountStore((s) => s.phone);
  const setStatus = useAccountStore((s) => s.setPhone);
  const [endpoint, setEndpoint] = useState(DEFAULT_CLOUD_RELAY_ENDPOINT);
  const [displayName, setDisplayName] = useState("FreeBuddy desktop");
  const [pairing, setPairing] = useState<CloudRemotePairing | null>(null);
  const [pairingConfig, setPairingConfig] = useState<{
    displayName: string;
    endpoint: string;
  } | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const displayNameEditedRef = useRef(false);
  const endpointEditedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const currentState: CloudState = status?.state ?? "disabled";
  const fastPoll =
    Boolean(pairing) ||
    currentState === "pairing" ||
    currentState === "connecting" ||
    currentState === "authenticating" ||
    currentState === "backoff";

  useEffect(() => {
    const api = window.freebuddy?.cloudRemote;
    if (!api) return;
    let alive = true;
    const refresh = () =>
      void api
        .status()
        .then((next) => {
          if (!alive) return;
          setStatus(next);
          if (!endpointEditedRef.current && next.endpoint) {
            setEndpoint(next.endpoint);
          }
          if (!displayNameEditedRef.current && next.displayName) {
            setDisplayName(next.displayName);
          }
          setPairing((current) =>
            current?.pairingId === next.pendingPairingId ? current : null
          );
        })
        .catch(() => {});
    refresh();
    const interval = window.setInterval(refresh, fastPoll ? 2_000 : 5_000);
    return () => {
      alive = false;
      window.clearInterval(interval);
    };
  }, [fastPoll, setStatus]);

  useEffect(() => {
    if (!pairing) {
      setRemainingMs(0);
      setManualOpen(false);
      setPairingConfig(null);
      return;
    }
    const updateRemaining = () => {
      const remaining = Date.parse(pairing.expiresAt) - Date.now();
      if (remaining <= 0) {
        setRemainingMs(0);
        setPairing(null);
        return false;
      }
      setRemainingMs(remaining);
      return true;
    };
    if (!updateRemaining()) return;
    const interval = window.setInterval(() => {
      if (!updateRemaining()) {
        window.clearInterval(interval);
      }
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [pairing]);

  useEffect(() => {
    if (!status?.hostId) {
      setConfirmForget(false);
    }
  }, [status?.hostId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const api = window.freebuddy?.cloudRemote;
  if (!api) return null;

  const secret = pairing ? extractSecret(pairing.qrPayload) : null;
  const qrConfigDirty = Boolean(
    pairing &&
      pairingConfig &&
      (displayName.trim() !== pairingConfig.displayName ||
        endpoint.trim() !== pairingConfig.endpoint)
  );
  const waitingForPairing =
    status?.state === "pairing" && Boolean(status.pendingPairingId);
  const isConnected = Boolean(status?.enabled);
  const tone = getStatusTone(currentState);
  const canStartPairing =
    !busy && !isConnected && Boolean(endpoint.trim()) && Boolean(displayName.trim());
  const canConnect =
    !busy &&
    !isConnected &&
    !waitingForPairing &&
    Boolean(status?.hostId) &&
    Boolean(displayName.trim()) &&
    currentState !== "protocol_incompatible" &&
    currentState !== "revoked";
  const showConnectPrimary =
    !isConnected &&
    !waitingForPairing &&
    Boolean(status?.hostId) &&
    currentState !== "protocol_incompatible" &&
    currentState !== "revoked";
  const isSpinningState =
    currentState === "connecting" ||
    currentState === "authenticating" ||
    currentState === "backoff";

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t("remote.cloudError")
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (field: CopyField, value: string) => {
    await copyToClipboard(value);
    setCopiedField(field);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedField((current) => (current === field ? null : current));
    }, 2_000);
  };

  const handleStartPairing = () =>
    void run(async () => {
      setConfirmForget(false);
      const trimmedDisplayName = displayName.trim();
      const trimmedEndpoint = endpoint.trim();
      try {
        const nextPairing = await api.startPairing({
          endpoint: trimmedEndpoint,
          displayName: trimmedDisplayName
        });
        if (nextPairing) {
          displayNameEditedRef.current = false;
          endpointEditedRef.current = false;
          setDisplayName(trimmedDisplayName);
          setEndpoint(trimmedEndpoint);
          setPairing(nextPairing);
          setPairingConfig({
            displayName: trimmedDisplayName,
            endpoint: trimmedEndpoint
          });
        } else {
          setPairing(null);
          setPairingConfig(null);
        }
      } finally {
        const next = await api.status().catch(() => null);
        if (next) {
          setStatus(next);
          setPairing((current) =>
            current?.pairingId === next.pendingPairingId ? current : null
          );
        }
      }
    });

  const handleCancelPairing = () =>
    void run(async () => {
      setStatus(await api.cancelPairing());
      setPairing(null);
    });

  const handleConnect = () =>
    void run(async () => {
      setConfirmForget(false);
      const trimmedDisplayName = displayName.trim();
      const next = await api.connect(
        trimmedDisplayName ? { displayName: trimmedDisplayName } : undefined
      );
      displayNameEditedRef.current = false;
      if (next.displayName) {
        setDisplayName(next.displayName);
      }
      setStatus(next);
      setPairing(null);
    });

  const handleDisconnect = () =>
    void run(async () => {
      setConfirmForget(false);
      setStatus(await api.disconnect());
      setPairing(null);
    });

  const handleForgetCredentials = () =>
    void run(async () => {
      setConfirmForget(false);
      setStatus(await api.clearLocalCredentials());
      setPairing(null);
    });

  const handleSetPreventSleep = (enabled: boolean) =>
    void run(async () => {
      setStatus(await api.setPreventSleep(enabled));
    });

  const recoveryText =
    status && status.recovery !== "none"
      ? t(`remote.cloudRecovery.${status.recovery}`)
      : null;

  return (
    <div className="cloud-remote-page">
      <header className="cloud-remote-header">
        <span className="cloud-remote-header-icon" aria-hidden="true">
          <Smartphone size={18} strokeWidth={1.9} />
        </span>
        <div className="cloud-remote-header-copy">
          <h3>{t("remote.cloudTitle")}</h3>
          <p>{t("remote.cloudDescription")}</p>
        </div>
      </header>

      {error && (
        <div className="cloud-remote-alert" role="alert">
          <AlertCircle size={15} className="cloud-remote-alert-icon" aria-hidden="true" />
          <span className="cloud-remote-alert-text">{error}</span>
          <button
            type="button"
            className="cloud-remote-alert-close"
            onClick={() => setError("")}
            aria-label={t("common.close")}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Status & primary controls */}
      <section className={`cloud-remote-card cloud-remote-hero is-${tone}`}>
        <div className="cloud-remote-hero-main">
          <div className="cloud-remote-hero-left">
            <span className={`cloud-remote-status-avatar is-${tone}`} aria-hidden="true">
              {currentState === "online" ? (
                <Wifi size={18} strokeWidth={2} />
              ) : isSpinningState ? (
                <Loader2 size={18} strokeWidth={2} className="cloud-remote-spin" />
              ) : currentState === "pairing" ? (
                <QrCode size={18} strokeWidth={1.9} />
              ) : tone === "danger" ? (
                <AlertCircle size={18} strokeWidth={2} />
              ) : (
                <Smartphone size={18} strokeWidth={1.9} />
              )}
            </span>

            <div className="cloud-remote-status-meta">
              <div className="cloud-remote-status-row">
                <span className="cloud-remote-status-label">
                  {t("remote.cloudState")}
                </span>
                <span className={`cloud-remote-badge is-${tone}`}>
                  <span className="cloud-remote-badge-dot" aria-hidden="true" />
                  <span>{t(`remote.cloudStates.${currentState}`)}</span>
                </span>
              </div>
              {recoveryText && (
                <p className="cloud-remote-recovery" role="status">
                  {recoveryText}
                </p>
              )}
            </div>
          </div>

          <div className="cloud-remote-hero-actions">
            {isConnected ? (
              <button
                type="button"
                className="secondary-btn cloud-remote-btn"
                disabled={busy}
                onClick={handleDisconnect}
              >
                {busy ? (
                  <Loader2 size={14} className="cloud-remote-spin" aria-hidden="true" />
                ) : (
                  <Unplug size={14} aria-hidden="true" />
                )}
                <span>{busy ? t("remote.cloudWorking") : t("remote.cloudDisconnect")}</span>
              </button>
            ) : waitingForPairing ? (
              <>
                <button
                  type="button"
                  className="secondary-btn cloud-remote-btn"
                  disabled={!canStartPairing}
                  onClick={handleStartPairing}
                >
                  <RefreshCw size={14} className={busy ? "cloud-remote-spin" : undefined} aria-hidden="true" />
                  <span>{t("remote.cloudRefreshPairing")}</span>
                </button>
                <button
                  type="button"
                  className="cloud-remote-ghost-btn cloud-remote-btn"
                  disabled={busy}
                  onClick={handleCancelPairing}
                >
                  <X size={14} aria-hidden="true" />
                  <span>{t("remote.cloudCancelPairing")}</span>
                </button>
              </>
            ) : showConnectPrimary ? (
              <>
                <button
                  type="button"
                  className="secondary-btn cloud-remote-btn"
                  disabled={!canStartPairing}
                  onClick={handleStartPairing}
                >
                  <QrCode size={14} aria-hidden="true" />
                  <span>{t("remote.cloudShowQrAgain")}</span>
                </button>
                <button
                  type="button"
                  className="primary-btn cloud-remote-btn"
                  disabled={!canConnect}
                  onClick={handleConnect}
                >
                  {busy ? (
                    <Loader2 size={14} className="cloud-remote-spin" aria-hidden="true" />
                  ) : (
                    <Link2 size={14} aria-hidden="true" />
                  )}
                  <span>{busy ? t("remote.cloudWorking") : t("remote.cloudConnect")}</span>
                </button>
              </>
            ) : (
              <>
                {status?.pendingPairingId && (
                  <button
                    type="button"
                    className="cloud-remote-ghost-btn cloud-remote-btn"
                    disabled={busy}
                    onClick={handleCancelPairing}
                  >
                    <X size={14} aria-hidden="true" />
                    <span>{t("remote.cloudCancelPairing")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="primary-btn cloud-remote-btn"
                  disabled={!canStartPairing}
                  onClick={handleStartPairing}
                >
                  {busy ? (
                    <Loader2 size={14} className="cloud-remote-spin" aria-hidden="true" />
                  ) : (
                    <QrCode size={14} aria-hidden="true" />
                  )}
                  <span>
                    {t(
                      status?.pendingPairingId
                        ? "remote.cloudRefreshPairing"
                        : "remote.cloudStartPairing"
                    )}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>

        {status?.hostId &&
          currentState !== "unpaired" &&
          currentState !== "pairing" &&
          currentState !== "revoked" && (
            <>
              <div className="cloud-remote-divider" />
              <div className="cloud-remote-owner-row">
                <span className="cloud-remote-meta-label">
                  {t("remote.cloudOwnerLabel")}
                </span>
                <div className="cloud-remote-owner-info">
                  {status.ownerProfile?.avatarDataUrl ? (
                    <img
                      className="cloud-remote-owner-avatar"
                      src={status.ownerProfile.avatarDataUrl}
                      alt=""
                    />
                  ) : (
                    <span
                      className="cloud-remote-owner-avatar-fallback"
                      aria-hidden="true"
                    >
                      <User size={14} strokeWidth={1.9} />
                    </span>
                  )}
                  <span
                    className={`cloud-remote-owner-name${
                      status.ownerProfile?.nickname ? "" : " is-muted"
                    }`}
                  >
                    {status.ownerProfile?.nickname || t("remote.cloudOwnerUnset")}
                  </span>
                  {status.ownerProfile?.avatarStatus === "pending" && (
                    <span className="cloud-remote-owner-pill">
                      {t("remote.cloudOwnerAvatarPending")}
                    </span>
                  )}
                </div>
              </div>
            </>
          )}

        {status?.hostId && (
          <>
            <div className="cloud-remote-divider" />
            <div className="cloud-remote-host-row">
              <span className="cloud-remote-meta-label">{t("remote.cloudHostId")}</span>
              <div className="cloud-remote-host-value">
                <code>{status.hostId}</code>
                <button
                  type="button"
                  className={`cloud-remote-copy-btn${copiedField === "hostId" ? " is-copied" : ""}`}
                  onClick={() => void handleCopy("hostId", status.hostId!)}
                  title={t("remote.cloudCopyHostId")}
                  aria-label={t("remote.cloudCopyHostId")}
                >
                  {copiedField === "hostId" ? (
                    <>
                      <Check size={12} aria-hidden="true" />
                      <span>{t("remote.cloudCopied")}</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} aria-hidden="true" />
                      <span>{t("common.copy")}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Pairing QR code card */}
      {pairing && secret && (
        <section className="cloud-remote-card cloud-remote-qr-card">
          <div className="cloud-remote-qr-layout">
            <div className={`cloud-remote-qr-frame${qrConfigDirty ? " is-stale" : ""}`}>
              <QRCode
                value={pairing.qrPayload}
                size={184}
                bordered={false}
                color="#0f172a"
                bgColor="#ffffff"
              />
            </div>

            <div className="cloud-remote-qr-info">
              {qrConfigDirty && pairingConfig && (
                <div className="cloud-remote-qr-stale-banner" role="status">
                  <div className="cloud-remote-qr-stale-text">
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>
                      {t("remote.cloudQrConfigChanged", {
                        name: pairingConfig.displayName
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="primary-btn cloud-remote-btn cloud-remote-qr-stale-btn"
                    disabled={!canStartPairing}
                    onClick={handleStartPairing}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>{t("remote.cloudQrApplyAndRefresh")}</span>
                  </button>
                </div>
              )}

              <p className="cloud-remote-qr-desc">
                {t(
                  pairing.qrPayload.startsWith("https://fb.okrd.cn/pair/v1?")
                    ? "remote.cloudQrStepsWeChatDirect"
                    : "remote.cloudQrSteps"
                )}
              </p>

              <div className="cloud-remote-code-grid">
                <div className="cloud-remote-code-box">
                  <span className="cloud-remote-code-label">
                    {t("remote.cloudDisplayCode")}
                  </span>
                  <strong className="cloud-remote-display-code">
                    {pairing.displayCode}
                  </strong>
                </div>

                <div
                  className="cloud-remote-expiry-chip"
                  title={`${t("remote.cloudExpires")}: ${new Date(pairing.expiresAt).toLocaleString()}`}
                >
                  <Clock size={13} aria-hidden="true" />
                  <span>
                    {t("remote.cloudExpiresIn", {
                      time: formatCountdown(remainingMs)
                    })}
                  </span>
                </div>
              </div>

              <div className="cloud-remote-manual">
                <button
                  type="button"
                  className={`cloud-remote-manual-toggle${manualOpen ? " is-open" : ""}`}
                  aria-expanded={manualOpen}
                  onClick={() => setManualOpen((open) => !open)}
                >
                  <span>{t("remote.cloudManualToggle")}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>

                {manualOpen && (
                  <div className="cloud-remote-manual-body">
                    <div className="cloud-remote-manual-row">
                      <span className="cloud-remote-meta-label">
                        {t("remote.cloudPairingId")}
                      </span>
                      <div className="cloud-remote-host-value">
                        <code>{pairing.pairingId}</code>
                        <button
                          type="button"
                          className={`cloud-remote-copy-btn${copiedField === "pairingId" ? " is-copied" : ""}`}
                          onClick={() => void handleCopy("pairingId", pairing.pairingId)}
                          title={t("remote.cloudCopyPairingId")}
                          aria-label={t("remote.cloudCopyPairingId")}
                        >
                          {copiedField === "pairingId" ? (
                            <>
                              <Check size={12} aria-hidden="true" />
                              <span>{t("remote.cloudCopied")}</span>
                            </>
                          ) : (
                            <>
                              <Copy size={12} aria-hidden="true" />
                              <span>{t("common.copy")}</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="cloud-remote-manual-row">
                      <span className="cloud-remote-meta-label">
                        {t("remote.cloudSecret")}
                      </span>
                      <div className="cloud-remote-host-value">
                        <code className="cloud-remote-secret-preview">
                          {"•".repeat(12)}
                        </code>
                        <button
                          type="button"
                          className={`cloud-remote-copy-btn${copiedField === "secret" ? " is-copied" : ""}`}
                          onClick={() => void handleCopy("secret", secret)}
                          title={t("remote.cloudCopySecret")}
                          aria-label={t("remote.cloudCopySecret")}
                        >
                          {copiedField === "secret" ? (
                            <>
                              <Check size={12} aria-hidden="true" />
                              <span>{t("remote.cloudCopied")}</span>
                            </>
                          ) : (
                            <>
                              <Copy size={12} aria-hidden="true" />
                              <span>{t("common.copy")}</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    <p className="cloud-remote-secret-note">
                      <ShieldAlert size={13} aria-hidden="true" />
                      <span>{t("remote.cloudSecretWarning")}</span>
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Connection configuration */}
      <section className="cloud-remote-card">
        <div className="cloud-remote-card-head">
          <h4>{t("remote.cloudConfigTitle")}</h4>
          {isConnected && (
            <span className="cloud-remote-lock-pill">
              <Lock size={11} aria-hidden="true" />
              <span>{t("remote.cloudConfigLockedHint")}</span>
            </span>
          )}
        </div>

        <div className="cloud-remote-form">
          <label className="cloud-remote-field">
            <span className="cloud-remote-field-label">
              <Laptop size={13} aria-hidden="true" />
              <span>{t("remote.cloudHostName")}</span>
            </span>
            <input
              className="cloud-remote-input"
              value={displayName}
              maxLength={120}
              disabled={busy || isConnected}
              onChange={(event) => {
                displayNameEditedRef.current = true;
                setDisplayName(event.target.value);
              }}
              placeholder="FreeBuddy desktop"
            />
          </label>

          <label className="cloud-remote-field">
            <span className="cloud-remote-field-label">
              <Globe size={13} aria-hidden="true" />
              <span>{t("remote.cloudEndpoint")}</span>
            </span>
            <input
              className="cloud-remote-input is-mono"
              type="url"
              value={endpoint}
              disabled={busy || isConnected}
              onChange={(event) => {
                endpointEditedRef.current = true;
                setEndpoint(event.target.value);
              }}
              placeholder={DEFAULT_CLOUD_RELAY_ENDPOINT}
            />
          </label>
        </div>
      </section>

      {/* Sleep prevention setting (applies live even while connected) */}
      <section className="cloud-remote-card">
        <div className="cloud-remote-toggle-row">
          <div className="cloud-remote-toggle-copy">
            <span className="cloud-remote-field-label">
              <Moon size={13} aria-hidden="true" />
              <span>{t("remote.cloudPreventSleep")}</span>
            </span>
            <small>{t("remote.cloudPreventSleepHint")}</small>
          </div>
          <div className="cloud-remote-toggle-side">
            {status?.sleepBlockerActive && (
              <span className="cloud-remote-awake-pill">
                <Wifi size={11} aria-hidden="true" />
                <span>{t("remote.cloudPreventSleepActive")}</span>
              </span>
            )}
            <label className="cloud-remote-switch">
              <input
                type="checkbox"
                checked={Boolean(status?.preventSleep)}
                disabled={busy || !status}
                onChange={(event) => handleSetPreventSleep(event.target.checked)}
                aria-label={t("remote.cloudPreventSleep")}
              />
              <span aria-hidden="true" />
            </label>
          </div>
        </div>
      </section>

      {/* Local pairing credentials / danger zone */}
      {status?.hostId && (
        <section className="cloud-remote-card cloud-remote-danger-card">
          <div className="cloud-remote-danger-row">
            <span className="cloud-remote-danger-icon" aria-hidden="true">
              <KeyRound size={16} strokeWidth={1.9} />
            </span>
            <div className="cloud-remote-danger-copy">
              <strong>{t("remote.cloudDangerTitle")}</strong>
              <p>{t("remote.cloudDangerDescription")}</p>
            </div>
            {!confirmForget && (
              <button
                type="button"
                className="cloud-remote-danger-btn cloud-remote-btn"
                disabled={busy || Boolean(status.pendingPairingId)}
                onClick={() => setConfirmForget(true)}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{t("remote.cloudForgetCredentials")}</span>
              </button>
            )}
          </div>

          {confirmForget && (
            <div className="cloud-remote-confirm-bar">
              <p>{t("remote.cloudForgetConfirmation")}</p>
              <div className="cloud-remote-confirm-actions">
                <button
                  type="button"
                  className="secondary-btn cloud-remote-btn"
                  disabled={busy}
                  onClick={() => setConfirmForget(false)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="cloud-remote-danger-solid-btn cloud-remote-btn"
                  disabled={busy}
                  onClick={handleForgetCredentials}
                >
                  {busy ? (
                    <Loader2 size={13} className="cloud-remote-spin" aria-hidden="true" />
                  ) : (
                    <Trash2 size={13} aria-hidden="true" />
                  )}
                  <span>{t("remote.cloudForgetConfirmAction")}</span>
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
