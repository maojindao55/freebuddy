import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Sparkles, Check, ChevronRight, ChevronsUpDown, Copy, Dog, LogOut, QrCode, Settings, Smartphone, UserRound } from "lucide-react";
import { OFFICIAL_PAIRING_QR_ORIGIN, isOfficialCloudRelayEndpoint } from "@freebuddy/protocol/remote";
import { pairedIdentity, useAccountStore } from "@/store/accountStore";
import { useConversationStore } from "@/store/conversationStore";
import { useSettingsStore } from "@/store/settingsStore";
import { copyToClipboard } from "@/utils/clipboard";
import { AccountLogin } from "./AccountLogin";

export function SidebarUserMenu({
  onOpenSettings, onOpenPhone
}: {
  onOpenSettings: () => void;
  onOpenPhone: () => void;
}) {
  const { t } = useTranslation();
  const me = useConversationStore((s) => s.currentUser);
  const butlerVisible = useSettingsStore((s) => s.butlerBuddyVisible);
  const updateButler = useSettingsStore((s) => s.updateButlerBuddyPreferences);
  const canTogglePet = Boolean(window.freebuddy?.butlerBuddy?.updatePreferences);
  const canUseAccount = me?.isOwner !== false && Boolean(window.freebuddy?.account);
  const canUsePhone = me?.isOwner !== false && Boolean(window.freebuddy?.cloudRemote);
  const { session, phone, unavailable, refresh, setPhone, signInFromPairedHost, logout } = useAccountStore();
  const paired = canUsePhone ? pairedIdentity(phone) : null;
  const account = canUseAccount ? session : null;
  const canPairedSignIn = Boolean(
    canUseAccount &&
    !account &&
    paired &&
    phone?.endpoint &&
    isOfficialCloudRelayEndpoint(phone.endpoint) &&
    window.freebuddy?.account?.signInFromPairedHost
  );
  const identity = account ?? paired;
  const username = identity
    ? identity.profile?.nickname?.trim() || t("account.wechatUser")
    : me?.username?.trim() || t("sidebar.hostAccount");
  const uid = identity?.uid;
  const [open, setOpen] = useState(false);
  const [yearReview, setYearReview] = useState(false);
  const [codeFailed, setCodeFailed] = useState(false);
  const [login, setLogin] = useState(false);
  const [pairedSigningIn, setPairedSigningIn] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const back = useCallback(() => setLogin(false), []);

  useEffect(() => {
    let active = true;
    const sync = () => {
      if (document.hidden) return;
      if (canUseAccount && !login) void refresh();
      if (canUsePhone) {
        void window.freebuddy?.cloudRemote.status().then((next) => {
          if (active) setPhone(next);
        }).catch(() => {});
      }
    };
    sync();
    const timer = window.setInterval(sync, open ? 15000 : 60000);
    window.addEventListener("focus", sync);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", sync);
    };
  }, [canUseAccount, canUsePhone, refresh, setPhone, open, login]);

  useEffect(() => {
    if (!open) {
      setLogin(false);
      setYearReview(false);
      setNotice("");
      return;
    }
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const avatar = (
    <span className="sidebar-user-avatar" aria-hidden="true">
      {identity?.profile?.avatarDataUrl ? <img src={identity.profile.avatarDataUrl} alt="" />
        : identity?.profile?.nickname ? Array.from(username)[0]?.toUpperCase() : <UserRound size={16} />}
    </span>
  );
  const mismatch = account && paired?.uid && account.uid !== paired.uid;
  return (
    <div className="sidebar-user-menu" ref={ref}>
      <button
        ref={trigger}
        type="button"
        className={`footer-action sidebar-user-trigger${open ? " open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("account.center") + " · " + username}
        title={t("account.center") + " · " + username}
      >
        {avatar}
        <span className="sidebar-user-name">{!identity && canUseAccount ? t("account.signIn") : username}</span>
        <ChevronsUpDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="sidebar-user-dropdown" role="dialog" aria-label={t("account.center")}>
          {yearReview ? (
            <div className="account-login">
              <button type="button" className="sidebar-user-item" onClick={() => setYearReview(false)}>
                <ArrowLeft size={15} />{t("account.yearReview")}
              </button>
              <div className="account-qr">
                {codeFailed ? <p className="account-note">{t("account.reviewFallback")}</p> : (
                  <img width="168" height="168" referrerPolicy="no-referrer"
                    src={OFFICIAL_PAIRING_QR_ORIGIN + "/v1/wechat/year-review-code"}
                    onError={() => setCodeFailed(true)} alt={t("account.reviewScan")} />
                )}
                {!codeFailed && <p className="account-note">{t("account.reviewScan")}</p>}
              </div>
              <button type="button" className="sidebar-user-item" onClick={() => { setOpen(false); onOpenPhone(); }}>
                <Smartphone size={15} />{t("account.phone")}<ChevronRight size={14} />
              </button>
            </div>
          ) : login && canUseAccount && !account ? <AccountLogin onBack={back} /> : (
            <>
              <div className="account-header">
                {avatar}
                <div className="account-details">
                  <strong title={username}>{username}</strong>
                  {uid ? (
                    <button
                      type="button"
                      className="account-uid"
                      title={t("account.copy")}
                      aria-label={t("account.copy") + " " + uid}
                      onClick={() => void copyToClipboard(uid).then(() => setCopied(true), () => setNotice(t("account.copyFailed")))}
                    >
                      {copied ? t("remote.cloudCopied") : "ID " + uid}
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  ) : <small>{identity ? t("remote.cloudOwnerLabel") : t("account.local")}</small>}
                </div>
              </div>
              {identity && (
                <p className="account-note">{identity.profile?.avatarStatus === "pending"
                  ? t("remote.cloudOwnerAvatarPending") : t("account.editHint")}</p>
              )}
              {canUseAccount && !account && !unavailable && (
                <>
                  {canPairedSignIn && (
                    <button
                      type="button"
                      className="sidebar-user-item account-sign-in"
                      disabled={pairedSigningIn}
                      onClick={async () => {
                        setPairedSigningIn(true);
                        setNotice("");
                        try {
                          const ok = await signInFromPairedHost();
                          if (!ok) setNotice(t("account.pairedLoginFailed"));
                        } finally {
                          setPairedSigningIn(false);
                        }
                      }}
                    >
                      <Smartphone size={16} />{t("account.pairedLogin")}<ChevronRight size={14} />
                    </button>
                  )}
                  <button type="button" className="sidebar-user-item account-sign-in" onClick={() => setLogin(true)}>
                    <QrCode size={16} />{t("account.wechatLogin")}<ChevronRight size={14} />
                  </button>
                </>
              )}
              {(notice || unavailable) && (
                <p className="account-note" role="status">{notice || t("account.unavailable")}</p>
              )}
              <div className="account-rule" />
              {canUsePhone && (
                <button type="button" className="sidebar-user-item" onClick={() => { setCodeFailed(false); setYearReview(true); }}>
                  <Sparkles size={15} />{t("account.yearReview")}<ChevronRight size={14} />
                </button>
              )}
              {canUsePhone && (
                <button type="button" className="sidebar-user-item" onClick={() => { setOpen(false); onOpenPhone(); }}>
                  <Smartphone size={15} strokeWidth={1.8} />
                  {t("account.phone")}
                  <span className={phone?.state === "online" ? "account-status online" : "account-status"}>
                    {mismatch ? t("account.otherAccount") : phone && t(`remote.cloudStates.${phone.state}`)}
                  </span>
                </button>
              )}
              <button type="button" className="sidebar-user-item" onClick={() => { setOpen(false); onOpenSettings(); }}>
                <Settings size={15} strokeWidth={1.8} />
                {t("common.settings")}
              </button>
              {canTogglePet && (
                <button type="button" className="sidebar-user-item" onClick={() => {
                  setOpen(false);
                  void updateButler({ visible: !butlerVisible });
                }}>
                  <Dog size={15} strokeWidth={1.8} />
                  {butlerVisible ? t("sidebar.hidePet") : t("sidebar.showPet")}
                </button>
              )}
              {canUseAccount && (account || unavailable) && (
                <>
                  <div className="account-rule" />
                  <button type="button" className="sidebar-user-item danger" onClick={async () => {
                    try {
                      const revoked = await logout();
                      setNotice(!revoked ? t("account.localLogout") : paired ? t("account.phoneKept") : "");
                    } catch { setNotice(t("account.logoutFailed")); }
                  }}>
                    <LogOut size={15} />{t("account.logout")}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
