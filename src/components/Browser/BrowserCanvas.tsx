import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CliStreamItem } from "@/services/cli/parsers";
import type { ConversationMessage, NativeBrowserState } from "@/services/cli/types";
import type { FeedItem } from "@/services/feed/types";
import { cliClient } from "@/services/cli/client";
import { useConversationStore } from "@/store/conversationStore";
import {
  browserTab,
  nativePage,
  type BrowserEntry,
  remoteBrowserOrigin,
  splitAbsoluteLocalFile,
  useBrowserStore
} from "@/store/browserStore";
import { useFeedStore } from "@/store/feedStore";
import {
  buildFeedInterpretPrompt,
  clipFeedTitle,
  isFeedInterpretConversation
} from "../Feeds/feedInterpretation";
import { BrowserTabs, BrowserToolbar, type BrowserViewport } from "./BrowserToolbar";
import { MarkdownText } from "../CLI/StreamItem";

const EMPTY_MESSAGES: ConversationMessage[] = [];
const FRAME_WIDTH: Record<BrowserViewport, number | null> = {
  responsive: null,
  desktop: 1440,
  tablet: 768,
  mobile: 390
};

const IMAGE_TARGET_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "avif",
  "bmp"
]);

const DOCUMENT_TARGET_EXTENSIONS = new Set([
  "txt", "log", "json", "jsonc", "json5", "yaml", "yml", "csv", "tsv",
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "php", "go", "rs", "java", "kt", "kts", "swift", "scala",
  "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "cs",
  "rb", "lua", "pl", "pm", "r", "dart", "ex", "exs", "erl", "clj",
  "sql", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "toml", "ini", "conf", "cfg", "env", "properties",
  "xml", "plist", "graphql", "gql", "proto", "prisma",
  "vue", "svelte", "astro", "css", "scss", "sass", "less", "styl",
  "lock", "gitignore", "dockerignore", "editorconfig",
  "dockerfile", "makefile", "license"
]);
const MIN_IMAGE_ZOOM = 0.5;
const MAX_IMAGE_ZOOM = 8;
const EMPTY_NATIVE_BROWSER_STATE: NativeBrowserState = {
  url: "",
  title: "",
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  visible: false
};

function clampImageZoom(value: number): number {
  return Math.min(MAX_IMAGE_ZOOM, Math.max(MIN_IMAGE_ZOOM, value));
}

function stripLocalTargetSuffix(filePath: string): string {
  return filePath
    .split("?")[0]
    .split("#")[0]
    .replace(/:(\d+)(?::\d+)?$/, "")
    .trim();
}

function extensionFromLocalPath(filePath: string): string {
  const cleaned = stripLocalTargetSuffix(filePath).replace(/\\/g, "/");
  const base = cleaned.split("/").pop() ?? "";
  if (!base) return "";
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex < 0) {
    const lowerBase = base.toLowerCase();
    if (lowerBase === "dockerfile" || lowerBase === "makefile" || lowerBase === "license") {
      return lowerBase;
    }
    return "";
  }
  return base.slice(dotIndex + 1).toLowerCase();
}

export function browserTargetExtension(
  target: string | undefined,
  url: string | undefined
): string {
  const value = target || url || "";
  try {
    const parsed = new URL(value, "http://local.invalid");
    if (
      parsed.protocol === "freebuddy-file:" ||
      parsed.pathname === "/api/attachment"
    ) {
      const filePath = parsed.searchParams.get("path") ?? parsed.pathname;
      return extensionFromLocalPath(filePath);
    }
    return extensionFromLocalPath(parsed.pathname);
  } catch {
    return extensionFromLocalPath(value);
  }
}

function isMarkdownTarget(target: string | undefined, url: string | undefined): boolean {
  const ext = browserTargetExtension(target, url);
  return ext === "md" || ext === "markdown" || ext === "mdx";
}

export function isImageBrowserTarget(
  target: string | undefined,
  url: string | undefined
): boolean {
  return IMAGE_TARGET_EXTENSIONS.has(browserTargetExtension(target, url));
}

export function isDocumentTarget(target: string | undefined, url: string | undefined): boolean {
  if (target && /^https?:\/\//i.test(target.trim())) return false;
  if (!target && url && /^https?:\/\//i.test(url.trim()) && !url.startsWith("/api/")) return false;
  return DOCUMENT_TARGET_EXTENSIONS.has(browserTargetExtension(target, url));
}

function isPdfTarget(target: string | undefined, url: string | undefined): boolean {
  return browserTargetExtension(target, url) === "pdf";
}

export function isExternalOnlyBrowserTarget(value: string | undefined): boolean {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  try {
    const { hostname } = new URL(value);
    return hostname === "mp.weixin.qq.com";
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

export function isNativeRemoteBrowserTarget(value: string | undefined): boolean {
  return remoteBrowserOrigin(value) !== null;
}

function isInsecureRemoteBrowserTarget(value: string | undefined): boolean {
  if (!value || !/^http:\/\//i.test(value)) return false;
  try {
    return !isLoopbackHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

export const isExternalOnlyDraftTarget = isExternalOnlyBrowserTarget;

function documentRel(target: string | undefined): string | null {
  if (!target || /^https?:\/\//i.test(target)) return null;
  const rel = stripLocalTargetSuffix(target);
  const ext = extensionFromLocalPath(rel);
  return ext === "md" || ext === "markdown" || ext === "mdx" || DOCUMENT_TARGET_EXTENSIONS.has(ext)
    ? rel
    : null;
}

function formatDocumentContent(ext: string, content: string): string {
  if (ext !== "json") return content;
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}

function DocumentText({ content, extension }: { content: string; extension: string }) {
  return <pre className={`browser-document-text draft-document-text ${extension}`}>{formatDocumentContent(extension, content)}</pre>;
}

function extractLastFileEditPath(
  items: CliStreamItem[] | undefined,
  messages: ConversationMessage[]
): string | undefined {
  if (items && items.length) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it.kind === "file-edit" && it.path) return it.path;
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    try {
      const parsed = JSON.parse(message.content) as unknown;
      if (!Array.isArray(parsed)) continue;
      const parsedItems = parsed as CliStreamItem[];
      for (let j = parsedItems.length - 1; j >= 0; j -= 1) {
        const it = parsedItems[j];
        if (it.kind === "file-edit" && it.path) return it.path;
      }
    } catch {
      // ignore legacy plain content
    }
  }
  return undefined;
}

export function BrowserCanvas({ onClose, visible = true }: { onClose?: () => void; visible?: boolean }) {
  const activeId = useConversationStore(state => state.activeId);
  const cwd = useConversationStore(state => state.conversations.find(c => c.id === state.activeId)?.cwd);
  const session = useBrowserStore(state => activeId ? state.byConv[activeId] : undefined);
  const liveItems = useConversationStore(state => state.activeId ? state.live[state.activeId]?.items : undefined);
  const messages = useConversationStore(state =>
    state.activeId ? state.messages[state.activeId] ?? EMPTY_MESSAGES : EMPTY_MESSAGES
  );
  const lastEditPath = useMemo(() => extractLastFileEditPath(liveItems, messages), [liveItems, messages]);

  useEffect(() => {
    if (activeId) void useBrowserStore.getState().ensureFor(activeId, cwd);
  }, [activeId, cwd]);

  useEffect(() => {
    if (!activeId || !lastEditPath) return;
    const ext = lastEditPath.split(".").pop()?.toLowerCase();
    useBrowserStore.getState().scheduleReload(activeId, ext === "css" || ext === "html" || ext === "htm" ? 120 : 450);
  }, [activeId, lastEditPath]);

  const entry = browserTab(session);
  // Local dev servers and HTML files use iframes. Keep a small, separate
  // cache while this conversation's panel is mounted so form edits survive
  // a quick tab switch. Never mount every tab from a saved session.
  const [localTabs, setLocalTabs] = useState<string[]>([]);
  const localId = visible && entry?.url && !remoteBrowserOrigin(entry.manualEntry) &&
    (/^https?:/i.test(entry.url) || /\.html?(?:[?#]|$)/i.test(entry.manualEntry ?? ""))
    ? entry.tabId : undefined;
  useEffect(() => {
    if (!localId) return;
    setLocalTabs(ids => [...ids.filter(id => id !== localId), localId].slice(-4));
  }, [localId]);
  const expireLocalTab = useCallback((tabId: string) => {
    setLocalTabs(ids => ids.filter(id => id !== tabId));
  }, []);

  if (!activeId || !entry || !session) return null;
  return (
    <div className="browser-canvas draft-canvas">
      <BrowserTabs conversationId={activeId} />
      {session.tabs.map(item => {
        const selected = item.tabId === entry.tabId;
        const cached = localTabs.includes(item.tabId) && !remoteBrowserOrigin(item.manualEntry);
        if (!(selected && visible) && !cached) return null;
        return (
          <div key={item.tabId} className="browser-tab-panel" data-tab-id={item.tabId}
            role="tabpanel" hidden={!selected || !visible}>
            <BrowserPage activeId={activeId} entry={item} cwd={cwd} messages={messages}
              visible={selected && visible} onClose={onClose} onExpire={expireLocalTab} />
          </div>
        );
      })}
    </div>
  );
}

function BrowserPage({ activeId, entry, cwd, messages, visible, onClose, onExpire }: {
  activeId: string;
  entry: BrowserEntry;
  cwd?: string;
  messages: ConversationMessage[];
  visible: boolean;
  onClose?: () => void;
  onExpire: (tabId: string) => void;
}) {
  useEffect(() => {
    if (visible) return;
    const timer = window.setTimeout(() => onExpire(entry.tabId), 10 * 60_000);
    return () => window.clearTimeout(timer);
  }, [visible, entry.tabId, onExpire]);

  const { t } = useTranslation();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<BrowserViewport>("responsive");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragStart = useRef({ x: 0, y: 0 });
  const panStart = useRef({ x: 0, y: 0 });
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [documentText, setDocumentText] = useState<string | null>(null);
  const [feedActionId, setFeedActionId] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const nativeHostRef = useRef<HTMLDivElement | null>(null);
  const [nativeBrowserState, setNativeBrowserState] = useState<NativeBrowserState>(
    EMPTY_NATIVE_BROWSER_STATE
  );
  const [containerWidth, setContainerWidth] = useState(440);

  useEffect(() => {
    if (!bodyRef.current) return;
    const update = () => {
      if (bodyRef.current) {
        const w = bodyRef.current.clientWidth;
        if (w > 0) setContainerWidth(w);
      }
    };
    update();
    const observer = new ResizeObserver(() => update());
    observer.observe(bodyRef.current);
    return () => observer.disconnect();
  }, []);
  const active = useConversationStore(state => state.conversations.find(conv => conv.id === activeId));
  const tab = useMemo(() => ({ conversationId: activeId, tabId: entry.tabId }), [activeId, entry.tabId]);
  const members = useConversationStore((s) => s.members);
  const newConversation = useConversationStore((s) => s.newConversation);
  const sendMessage = useConversationStore((s) => s.sendMessage);
  const feedItems = useFeedStore((s) => s.items);
  const markInterpreted = useFeedStore((s) => s.markInterpreted);
  const hasEntry = Boolean(entry?.url);
  const isMarkdown = isMarkdownTarget(entry?.manualEntry, entry?.url);
  const isImage = isImageBrowserTarget(entry?.manualEntry, entry?.url);
  const isDocument = isDocumentTarget(entry?.manualEntry, entry?.url);
  const isPdf = isPdfTarget(entry?.manualEntry, entry?.url);
  const nativeBrowserAvailable = cliClient.supportsNativeBrowser();
  const isNativeRemote =
    nativeBrowserAvailable && isNativeRemoteBrowserTarget(entry?.manualEntry);
  const isExternalOnly =
    (!isNativeRemote && isExternalOnlyBrowserTarget(entry?.manualEntry)) ||
    (!nativeBrowserAvailable && isInsecureRemoteBrowserTarget(entry?.manualEntry));
  const pdfUrl = isPdf && entry?.url ? `${entry.url}#view=FitH&navpanes=0` : "";
  const documentExtension = browserTargetExtension(entry?.manualEntry, entry?.url);
  const frameWidth = FRAME_WIDTH[viewport];
  const baseScale = frameWidth && frameWidth > containerWidth ? containerWidth / frameWidth : 1;
  const effectiveScale = (isImage ? 1 : zoom) * baseScale;
  const currentFeedItem = useMemo(
    () => feedItems.find((item) => item.link === entry?.manualEntry),
    [feedItems, entry?.manualEntry]
  );
  const isActiveFeedConversation = isFeedInterpretConversation(messages);

  const canGoBack = isNativeRemote
    ? nativeBrowserState.canGoBack
    : Boolean(entry && entry.historyIndex > 0);
  const canGoForward = isNativeRemote
    ? nativeBrowserState.canGoForward
    : Boolean(entry && entry.history && entry.historyIndex < entry.history.length - 1);

  useEffect(() => {
    if (!entry?.url) return;
    setIsLoading(true);
    setError(null);
    setMarkdown(null);
    setDocumentText(null);
    useBrowserStore.getState().setLoadState(activeId, "loading", undefined, entry.tabId);
  }, [activeId, entry.tabId, entry?.url]);

  useEffect(() => {
    if (!activeId || !entry?.url || !isExternalOnly) return;
    setIsLoading(false);
    useBrowserStore.getState().setLoadState(activeId, "ready", undefined, entry.tabId);
  }, [activeId, entry?.url, isExternalOnly]);

  useEffect(() => {
    if (!visible || !isNativeRemote) return;
    const target = tab;
    const navigationId = entry.reloadNonce;
    const off = cliClient.onNativeBrowserState(state => {
      if (state.conversationId !== activeId || state.tabId !== target.tabId || state.navigationId !== navigationId) return;
      setNativeBrowserState(state);
      setIsLoading(state.isLoading);
    });

    let cancelled = false;
    let shown = false;
    const syncNativeBrowser = async () => {
      const host = nativeHostRef.current;
      if (!host || cancelled) return;
      const rect = host.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      try {
        if (shown) {
          await cliClient.setNativeBrowserBounds(target, bounds);
          return;
        }
        const current = browserTab(useBrowserStore.getState().byConv[activeId], target.tabId);
        if (!current || current.reloadNonce !== navigationId) return;
        shown = true;
        const state = await cliClient.showNativeBrowser(target, nativePage(current), bounds);
        if (cancelled) return;
        setNativeBrowserState(state);
        setIsLoading(state.isLoading);
      } catch (nativeError) {
        if (cancelled) return;
        setIsLoading(false);
        const message = (nativeError as Error)?.message || t("browser.loadError");
        setError(message);
        useBrowserStore.getState().setLoadState(activeId, "error", message, target.tabId);
      }
    };

    const frame = window.requestAnimationFrame(syncNativeBrowser);
    const observer = new ResizeObserver(syncNativeBrowser);
    if (nativeHostRef.current) observer.observe(nativeHostRef.current);
    window.addEventListener("resize", syncNativeBrowser);
    return () => {
      cancelled = true;
      off();
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", syncNativeBrowser);
      if (shown) void cliClient.hideNativeBrowser(target);
    };
  }, [activeId, tab, entry.reloadNonce, isNativeRemote, t, visible]);

  useEffect(() => {
    if (!activeId || !entry?.url || (!isMarkdown && !isDocument)) return;
    const absolute = splitAbsoluteLocalFile(entry.manualEntry ?? "");
    const rel = documentRel(entry?.manualEntry);
    const root = absolute?.root ?? cwd;
    const fileRel = absolute?.rel ?? rel;
    if (!root || !fileRel) return;
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    void cliClient
      .readBrowserMarkdown(root, fileRel)
      .then((text) => {
        if (cancelled) return;
        if (text == null) throw new Error("Document not found");
        if (isMarkdown) {
          setMarkdown(text);
          setDocumentText(null);
        } else {
          setDocumentText(text);
          setMarkdown(null);
        }
        setIsLoading(false);
        useBrowserStore.getState().setLoadState(activeId, "ready", undefined, entry.tabId);
      })
      .catch(() => {
        if (cancelled) return;
        setMarkdown(null);
        setDocumentText(null);
        setIsLoading(false);
        setError(t("browser.loadError"));
        useBrowserStore
          .getState()
          .setLoadState(activeId, "error", t("browser.loadError"), entry.tabId);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, entry?.manualEntry, entry?.url, isDocument, isMarkdown, t]);

  const onDragStart = useCallback(
    (e: React.MouseEvent) => {
      if (!isImage || zoom <= 1) return;
      e.preventDefault();
      setIsDragging(true);
      dragStart.current = { x: e.clientX, y: e.clientY };
      panStart.current = { ...pan };
    },
    [isImage, pan, zoom]
  );

  const onDragMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDragging) return;
      const dx = e.clientX - dragStart.current.x;
      const dy = e.clientY - dragStart.current.y;
      setPan({
        x: panStart.current.x + dx,
        y: panStart.current.y + dy
      });
    },
    [isDragging]
  );

  const onImageWheel = useCallback(
    (event: React.WheelEvent) => {
      if (!isImage) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.25 : -0.25;
        setZoom((prev) => clampImageZoom(prev + delta));
      }
    },
    [isImage]
  );

  const onDragEnd = useCallback(() => {
    setIsDragging(false);
  }, []);

  const handleInterpretFeedItem = async (item: FeedItem) => {
    if (!item.link || feedActionId) return;
    const member =
      members.find((entry) => entry.id === active?.agentId) ?? members[0];
    if (!member) return;
    setFeedActionId(item.id);
    try {
      const conv =
        active && isActiveFeedConversation
          ? active
          : await newConversation({
              member,
              cwd: active?.cwd,
              title: clipFeedTitle(item.title),
              approvalMode: active?.approvalMode ?? member.cli.approvalMode
            });
      await markInterpreted(item.id);
      await sendMessage({
        conversationId: conv.id,
        prompt: buildFeedInterpretPrompt(item, t),
        preserveConversationTitle: true,
        internalPrompt: true
      });
      if (!active || !isActiveFeedConversation) {
        useBrowserStore.getState().navigate(conv.id, item.link);
      }
    } finally {
      setFeedActionId(null);
    }
  };

  const handleMarkFeedItemRead = (item: FeedItem) => {
    markInterpreted(item.id);
  };

  return (
    <>
      {visible && <BrowserToolbar
        url={isNativeRemote ? entry.nativeUrl || entry?.manualEntry : entry?.url}
        target={isNativeRemote ? entry.nativeUrl || entry?.manualEntry : entry?.manualEntry}
        viewport={viewport}
        zoom={zoom}
        showViewport={!isNativeRemote && !isImage && !isDocument && !isMarkdown && !isPdf}
        showZoom={isImage || isPdf}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        isLoading={isNativeRemote ? nativeBrowserState.isLoading : isLoading}
        feedItem={currentFeedItem}
        feedActionBusy={feedActionId === currentFeedItem?.id}
        onNavigate={target => useBrowserStore.getState().navigate(activeId, target, entry.tabId)}
        onGoBack={() => {
          if (isNativeRemote) void cliClient.goBackNativeBrowser(tab);
          else useBrowserStore.getState().goBack(activeId);
        }}
        onGoForward={() => {
          if (isNativeRemote) void cliClient.goForwardNativeBrowser(tab);
          else useBrowserStore.getState().goForward(activeId);
        }}
        onReload={() => {
          if (isNativeRemote) void cliClient.reloadNativeBrowser(tab);
          else useBrowserStore.getState().reload(activeId);
        }}
        onViewportChange={setViewport}
        onZoomChange={setZoom}
        onInterpretFeedItem={handleInterpretFeedItem}
        onMarkFeedItemRead={handleMarkFeedItemRead}
        onClose={onClose}
      />}

      <div className="browser-body draft-body" ref={bodyRef}>
        {!hasEntry || !entry ? (
          <div className="browser-empty draft-empty">
            <p>
              {!cwd
                ? t("browser.emptyNoWorkspace")
                : t("browser.emptyNoEntry")}
            </p>
          </div>
        ) : isNativeRemote ? (
          <div
            ref={nativeHostRef}
            className="browser-frame-wrap native-browser-host"
            aria-label={t("browser.isolatedSession")}
          >
            <div className="browser-status draft-status">
              {t("browser.isolatedSessionLoading")}
            </div>
          </div>
        ) : isExternalOnly ? (
          <div className="browser-frame-wrap draft-frame-wrap external-only">
            <div className="browser-external-only draft-external-only">
              <strong>{t("browser.externalOnlyTitle")}</strong>
              <p>
                {t("browser.externalOnlyBody")}
              </p>
              <button
                type="button"
                className="browser-open-external-btn"
                onClick={() => entry.url && cliClient.openBrowserExternal(entry.url)}
              >
                {t("browser.openExternal")}
              </button>
            </div>
          </div>
        ) : isMarkdown ? (
          <div className="browser-frame-wrap draft-frame-wrap markdown">
            <div className="browser-markdown-wrap draft-markdown-wrap">
              {markdown ? <MarkdownText content={markdown} cwd={cwd} /> : <div className="browser-status draft-status">{t("browser.loading")}</div>}
            </div>
          </div>
        ) : isDocument ? (
          <div className="browser-frame-wrap draft-frame-wrap document">
            <div className="browser-document-wrap draft-document-wrap">
              {documentText ? (
                <DocumentText content={documentText} extension={documentExtension} />
              ) : (
                <div className="browser-status draft-status">{t("browser.loading")}</div>
              )}
            </div>
          </div>
        ) : isImage ? (
          <div
            className="browser-frame-wrap draft-frame-wrap image"
            onMouseDown={onDragStart}
            onMouseMove={onDragMove}
            onMouseUp={onDragEnd}
            onMouseLeave={onDragEnd}
            onWheel={onImageWheel}
          >
            <div
              className="browser-image-wrap draft-image-wrap"
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                cursor: zoom > 1 ? (isDragging ? "grabbing" : "grab") : "default"
              }}
            >
              <img
                src={entry.url}
                alt={entry.manualEntry || "Image preview"}
                className="browser-image draft-image"
                onLoad={() => {
                  setIsLoading(false);
                  useBrowserStore.getState().setLoadState(activeId, "ready", undefined, entry.tabId);
                }}
                onError={() => {
                  setIsLoading(false);
                  setError(t("browser.loadError"));
                  useBrowserStore.getState().setLoadState(activeId, "error", "Image load error", entry.tabId);
                }}
              />
            </div>
          </div>
        ) : isPdf ? (
          <div className="browser-frame-wrap draft-frame-wrap pdf">
            <iframe
              ref={frameRef}
              src={pdfUrl}
              className="browser-frame draft-frame draft-pdf"
              title={entry.manualEntry || "PDF preview"}
              onLoad={() => {
                setIsLoading(false);
                useBrowserStore.getState().setLoadState(activeId, "ready", undefined, entry.tabId);
              }}
              onError={() => {
                setIsLoading(false);
                setError(t("browser.loadError"));
                useBrowserStore.getState().setLoadState(activeId, "error", "PDF load error", entry.tabId);
              }}
            />
          </div>
        ) : (
          <div
            className="browser-frame-wrap draft-frame-wrap"
            style={{
              width: "100%",
              height: "100%",
              overflow: "hidden",
              display: "flex",
              justifyContent: "center",
              alignItems: "flex-start"
            }}
          >
            <div
              style={
                frameWidth || effectiveScale !== 1
                  ? {
                      width: frameWidth ? `${frameWidth}px` : "100%",
                      height: `${100 / effectiveScale}%`,
                      transform: `scale(${effectiveScale})`,
                      transformOrigin: "top center",
                      flexShrink: 0
                    }
                  : { width: "100%", height: "100%" }
              }
            >
              <iframe
                ref={frameRef}
                src={entry.url}
                className="browser-frame draft-frame"
                title={entry.manualEntry || "Browser frame"}
                sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-same-origin"
                style={{ width: "100%", height: "100%", border: 0 }}
                onLoad={() => {
                  setIsLoading(false);
                  useBrowserStore.getState().setLoadState(activeId, "ready", undefined, entry.tabId);
                }}
                onError={() => {
                  setIsLoading(false);
                  setError(t("browser.loadError"));
                  useBrowserStore.getState().setLoadState(activeId, "error", "Frame load error", entry.tabId);
                }}
              />
            </div>
          </div>
        )}

        {isLoading && <div className="browser-loading-bar draft-loading-bar" />}
        {error && <div className="browser-error-banner draft-error">{error}</div>}
      </div>
    </>
  );
}

export const DraftCanvas = BrowserCanvas;
