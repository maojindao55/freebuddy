import { useCallback, useEffect, useRef, useState } from "react";
import { isOfficialCloudRelayEndpoint } from "@freebuddy/protocol/remote";
import { Bell, Compass, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { pairedIdentity, useAccountStore } from "@/store/accountStore";
import { selectSocialView, setSharingMode, syncIM, useIM, type SharingMode } from "@/store/imStore";
import { AccountLogin } from "../AccountLogin";
import { ActivityEditor, ActivityStrip, SharingChoice, SharingSettings } from "./Activity";
import { ActivityList } from "./ActivityList";
import { Avatar } from "./Avatar";
import { Members, type Sheet } from "./Members";
import { MomentEditor } from "./MomentEditor";
import { MomentStream } from "./MomentStream";
import "./im.css";
import "./moments.css";

interface PageProps {
  briefDraftDate?: string;
  onClearBriefDraft?: () => void;
  sessionDraftId?: string;
  onClearSessionDraft?: () => void;
}

export function IMPage(props: PageProps) {
  const { t } = useTranslation();
  const session = useAccountStore(s => s.session);
  const phone = useAccountStore(s => s.phone);
  const refresh = useAccountStore(s => s.refresh);
  const signInFromPairedHost = useAccountStore(s => s.signInFromPairedHost);
  const { uid, ready, joined, pending, error, momentUnread } = useIM();
  const [sharing, change] = useState<SharingMode>("off");
  useEffect(() => change("off"), [uid]);
  const [login, setLogin] = useState(false);
  const [pairedSigningIn, setPairedSigningIn] = useState(false);
  const [pairedError, setPairedError] = useState(false);
  const attemptedHostRef = useRef<string | null>(null);
  const back = useCallback(() => setLogin(false), []);
  const paired = pairedIdentity(phone);
  const pairedHostId = phone?.hostId ?? null;
  const canPairedSignIn = Boolean(
    !session &&
    paired &&
    phone?.endpoint &&
    isOfficialCloudRelayEndpoint(phone.endpoint) &&
    window.freebuddy?.account?.signInFromPairedHost
  );
  useEffect(() => {
    if (session) {
      attemptedHostRef.current = null;
      setPairedError(false);
      return;
    }
    if (canPairedSignIn && pairedHostId && attemptedHostRef.current !== pairedHostId) {
      attemptedHostRef.current = pairedHostId;
      void refresh();
    }
  }, [session, canPairedSignIn, pairedHostId, refresh]);
  if (session && uid === session.uid && joined) return <Community key={uid} {...props} />;
  return <div className="fb-im im-welcome">
    {login && !session ? <AccountLogin onBack={back} /> : <>
      <div className="im-mark"><Compass size={32} /></div>
      <h2>{t("im.social.title")}</h2>
      <p>{t("im.welcome")}</p>
      {!session ? (
        canPairedSignIn ? <>
          {pairedError && <small role="alert">{t("account.pairedLoginFailed")}</small>}
          <button
            className="im-primary"
            disabled={pairedSigningIn}
            onClick={async () => {
              setPairedSigningIn(true);
              setPairedError(false);
              try {
                const ok = await signInFromPairedHost();
                if (!ok) setPairedError(true);
              } finally {
                setPairedSigningIn(false);
              }
            }}
          >{t("account.pairedLogin")}</button>
          <button onClick={() => setLogin(true)}>{t("account.wechatLogin")}</button>
        </> : <button className="im-primary" onClick={() => setLogin(true)}>{t("account.wechatLogin")}</button>
      )
        : error ? <><small role="alert">{t(error)}</small>
          <button disabled={pending} onClick={() => syncIM()}>{t("account.retry")}</button></>
        : !ready || uid !== session.uid ? <small>{t("account.loading")}</small> : <>
          <small>{t("im.consent")}</small>
          {momentUnread !== undefined && <SharingChoice value={sharing} change={change} />}
          <button className="im-primary" disabled={pending} onClick={async () => {
            await syncIM("join");
            if (useIM.getState().joined) setSharingMode(uid, sharing);
          }}>
            {t("im.join")} · {session.profile?.nickname || uid}
          </button>
        </>}
    </>}
    {(props.briefDraftDate || props.sessionDraftId) && (
      <button onClick={() => {
        props.onClearBriefDraft?.();
        props.onClearSessionDraft?.();
      }}>{t("im.cancelShare")}</button>
    )}
  </div>;
}

function Community({ briefDraftDate, onClearBriefDraft, sessionDraftId, onClearSessionDraft }: PageProps) {
  const { t } = useTranslation();
  const { uid, people, error, admin, socialView, momentUnread, blocked, activities, activityTotal, activityEnabled } = useIM();
  const [settings, setSettings] = useState(false);
  const [feedNonce, setFeedNonce] = useState(0);
  const [sheet, setSheet] = useState<Sheet>();
  const [editingActivity, setEditingActivity] = useState(false);
  const liveCount = activityTotal ?? activities.length;
  const effectiveView = socialView === "live" && !activityEnabled ? "feed" : socialView;
  const card = (target: string) => setSheet({ kind: "person", target });
  const tabs: Array<"feed" | "live" | "mine"> = activityEnabled ? ["feed", "live", "mine"] : ["feed", "mine"];
  return <div className="fb-im im-community">
    <nav className="im-social-nav" aria-label={t("im.social.title")}>
      {tabs.map(id =>
        <button key={id} aria-pressed={effectiveView === id} onClick={() => selectSocialView(id)}>
          {id === "live" && <span className={"im-nav-live-dot" + (liveCount > 0 ? "" : " is-idle")} aria-hidden="true" />}
          {t("im.social." + id)}
          {id === "live" && liveCount > 0 && <span className="im-nav-count">{liveCount}</span>}
        </button>)}
      <div className="im-social-tools">
        <button className="im-nav-bell" aria-label={t("im.social.alerts")} title={t("im.social.alerts")}
          aria-pressed={effectiveView === "alerts"} onClick={() => selectSocialView("alerts")}>
          <Bell size={17} />{!!momentUnread && <span className="im-badge">{momentUnread > 99 ? "99+" : momentUnread}</span>}
        </button>
        <button aria-label={t("im.social.settings")} title={t("im.social.settings")}
          onClick={() => setSettings(true)}><SlidersHorizontal size={16} /></button>
        {admin && <button aria-label={t("im.reports")} title={t("im.reports")}
          onClick={() => setSheet({ kind: "reports" })}><ShieldCheck size={16} /></button>}
        <button aria-label={t("im.me")} title={t("im.me")} onClick={() => card(uid)}><Avatar person={people[uid]} /></button>
      </div>
    </nav>
    {error && <button className="im-sync-error" role="alert" onClick={() => void syncIM()}>{t(error)} · {t("account.retry")}</button>}
    {effectiveView === "live" ? (
      <ActivityList onEdit={() => setEditingActivity(true)} onCard={card} />
    ) : (
      <MomentStream key={effectiveView + blocked.join()} view={effectiveView} refreshKey={feedNonce}
        card={card} sheet={setSheet}
        status={<ActivityStrip onEdit={() => setEditingActivity(true)} onBrowse={() => selectSocialView("live")} />} />
    )}
    {settings && <SharingSettings close={() => setSettings(false)} />}
    {sheet && <Members key={sheet.kind} sheet={sheet} setSheet={setSheet} editActivity={() => setEditingActivity(true)} />}
    {editingActivity && <ActivityEditor close={() => setEditingActivity(false)} />}
    {briefDraftDate && (
      <MomentEditor
        key={"brief-" + briefDraftDate}
        briefPresetDate={briefDraftDate}
        initialMode="brief"
        close={() => onClearBriefDraft?.()}
        posted={() => { onClearBriefDraft?.(); selectSocialView("feed"); setFeedNonce(n => n + 1); }}
      />
    )}
    {!briefDraftDate && sessionDraftId && (
      <MomentEditor
        key={"session-" + sessionDraftId}
        sessionConversationId={sessionDraftId}
        initialMode="session"
        close={() => onClearSessionDraft?.()}
        posted={() => { onClearSessionDraft?.(); selectSocialView("feed"); setFeedNonce(n => n + 1); }}
      />
    )}
  </div>;
}
