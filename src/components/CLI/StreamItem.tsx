import type { TFunction } from "i18next";
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  Copy,
  Download,
  ExternalLink,
  FileText,
  MoveRight,
  Search,
  SlidersHorizontal,
  SquarePen,
  SquareTerminal,
  Trash2,
  Wrench,
  type LucideIcon
} from "lucide-react";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode
} from "react";
import { useTranslation } from "react-i18next";
import { isOfficeOrDocFile } from "@/components/DocStudio/utils/docFileKinds";

import type { CliStreamItem } from "@/services/cli/parsers";
import { useConversationStore } from "@/store/conversationStore";
import { useSettingsStore } from "@/store/settingsStore";
import { useDebugLogsDialogStore } from "@/store/debugLogsDialogStore";
import { dedupeCommands, dedupeToolResults } from "@/store/conversationUtils";
import { useImagePreviewStore } from "@/store/imagePreviewStore";
import { useTerminalStore } from "@/store/terminalStore";
import { useFileDiffStore } from "@/store/fileDiffStore";
import {
  pathFromFileUrl,
  pathFromFreebuddyFileUrl,
  useBrowserStore
} from "@/store/browserStore";
import { useDetailLayoutStore } from "@/store/detailLayoutStore";
import { splitAutolinkSegments } from "@/utils/autolink";
import { copyToClipboard } from "@/utils/clipboard";
import { formatTokenCount } from "@/utils/tokenCount";
import { prepareToolResultText } from "@/utils/streamMedia";
import {
  attachmentPreviewUrl,
  formatBytes,
  resolveLocalFilePath,
  withWebMediaAuth
} from "@/utils/chatAttachments";
import { useImageLightbox } from "./ImageLightbox";
import { DeferredDetails } from "./DeferredDetails";

const IMAGE_PATH_EXTENSIONS = "png|jpe?g|webp|gif|bmp|svg|avif|heic|heif";
const IMAGE_EXTENSIONS_SET = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "svg",
  "avif",
  "heic",
  "heif"
]);
const IMAGE_PATH_REGEX = new RegExp(
  // Absolute POSIX path, file:/// URI, or Windows drive path ending in a known image extension.
  `(?:file:\\/\\/\\/[^\\s)\\]\`'"<>]+|\\/[^\\s)\\]\`'"<>]+|[A-Za-z]:[\\\\/][^\\s)\\]\`'"<>]+)\\.(?:${IMAGE_PATH_EXTENSIONS})`,
  "gi"
);
const MARKDOWN_IMAGE_REGEX = /!\[([^\]]*)\]\(([^)]+)\)/g;

function isImagePath(value: string): boolean {
  const trimmed = value.trim().replace(/^`+|`+$/g, "");
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed) || /^\/api\/attachment\?path=/i.test(trimmed)) {
    return true;
  }
  const cleanUrl = trimmed.replace(/^file:\/\//i, "");
  const match = cleanUrl.match(/\.([a-z0-9]+)(?:[?#].*)?$/i);
  if (match && IMAGE_EXTENSIONS_SET.has(match[1].toLowerCase())) {
    return true;
  }
  return false;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^data:image\//i.test(value);
}

function stripLocalLinkAnchor(value: string): string {
  return value
    .split("?")[0]
    .split("#")[0]
    .replace(/:(\d+)(?::\d+)?$/, "")
    .trim();
}

export function resolveLocalBrowserTarget(raw: string, cwd = ""): string {
  const value = raw.trim();
  if (!value || isHttpUrl(value) || /^(mailto|tel|javascript|data):/i.test(value)) {
    return "";
  }
  if (value.startsWith("#")) return "";
  if (/^freebuddy-file:\/\//i.test(value)) {
    return pathFromFreebuddyFileUrl(value) ?? value;
  }
  if (value.startsWith("/api/attachment")) {
    try {
      const url = new URL(value, "http://local.invalid");
      const filePath = url.searchParams.get("path");
      if (filePath) {
        const cleaned = stripLocalLinkAnchor(decodeURIComponent(filePath)).replace(/\\/g, "/");
        return /^\/[A-Za-z]:/.test(cleaned) ? cleaned.slice(1) : cleaned;
      }
    } catch {
      /* ignore */
    }
  }
  if (/^file:\/\//i.test(value)) {
    return pathFromFileUrl(value) ?? "";
  }
  const cleanValue = stripLocalLinkAnchor(value);
  if (!cleanValue) return "";
  const effectiveCwd =
    cwd ||
    (() => {
      const convState = useConversationStore.getState();
      const activeConv = convState.conversations.find((c) => c.id === convState.activeId);
      return activeConv?.cwd ?? "";
    })();
  return resolveLocalFilePath(cleanValue, effectiveCwd);
}

export function openTargetInBuiltinBrowser(target: string, cwd = ""): boolean {
  const file = resolveLocalBrowserTarget(target, cwd);
  if (!file && !target.trim()) return false;
  const convState = useConversationStore.getState();
  const activeId = convState.activeId;
  if (!activeId) return false;
  const activeConv = convState.conversations.find((c) => c.id === activeId);
  const effectiveCwd = cwd || activeConv?.cwd;
  void useBrowserStore
    .getState()
    .ensureFor(activeId, effectiveCwd)
    .then(() => {
      const browser = useBrowserStore.getState();
      if (file) browser.openFile(activeId, file);
      else browser.navigate(activeId, target);
      const layout = useDetailLayoutStore.getState();
      layout.setActiveTab("preview");
      layout.setDetailCollapsed(false);
    });
  return true;
}

function resolveImageSrc(raw: string, cwd = ""): string {
  const value = raw.trim();
  if (!value) return "";
  if (isHttpUrl(value)) return value;
  if (value.startsWith("/api/")) {
    return withWebMediaAuth(value);
  }
  if (value.startsWith("freebuddy-file://open?path=")) {
    const filePath = pathFromFreebuddyFileUrl(value);
    if (filePath) return attachmentPreviewUrl(filePath);
  }
  if (value.startsWith("file://")) {
    const filePath = pathFromFileUrl(value);
    if (filePath) return attachmentPreviewUrl(filePath);
  }
  const abs = resolveLocalFilePath(stripLocalLinkAnchor(value), cwd);
  return abs ? attachmentPreviewUrl(abs) : "";
}

function formatCost(amount: number, currency?: string): string {
  const value = amount.toFixed(amount < 0.01 ? 4 : 2);
  return currency === "USD" ? `$${value}` : `${value} ${currency ?? ""}`.trim();
}

function renderInline(
  text: string,
  keyPrefix = "i",
  depth = 0,
  cwd = ""
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Strip markdown image syntax: image previews are rendered as separate figure blocks.
  const cleaned = text.replace(MARKDOWN_IMAGE_REGEX, "").replace(/[ \t]{2,}/g, " ");
  const parts = cleaned.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[[^\]]+\]\([^)]+\))/g);

  const renderNested = (value: string, key: string) =>
    depth < 8 ? renderInline(value, key, depth + 1, cwd) : value;

  parts.forEach((part, index) => {
    if (!part) return;
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith("`") && part.endsWith("`")) {
      nodes.push(<code key={key}>{part.slice(1, -1)}</code>);
      return;
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      nodes.push(
        <strong key={key}>{renderNested(part.slice(2, -2), `${key}-strong`)}</strong>
      );
      return;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      nodes.push(<em key={key}>{renderNested(part.slice(1, -1), `${key}-em`)}</em>);
      return;
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      nodes.push(<del key={key}>{renderNested(part.slice(2, -2), `${key}-del`)}</del>);
      return;
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const label = linkMatch[1];
      const rawTarget = linkMatch[2];
      const href = resolveLinkHref(rawTarget, cwd);
      if (href) {
        const localTarget = resolveLocalBrowserTarget(rawTarget, cwd);
        nodes.push(
          <a
            key={key}
            className="message-autolink"
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            onClick={
              localTarget
                ? (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openTargetInBuiltinBrowser(localTarget, cwd);
                  }
                : undefined
            }
          >
            {renderNested(label, `${key}-link`)}
          </a>
        );
        return;
      }
    }
    nodes.push(...renderAutolinkedText(part, key));
  });

  return nodes;
}

function renderAutolinkedText(text: string, keyPrefix: string): ReactNode[] {
  return splitAutolinkSegments(text).map((segment, index) => {
    const key = `${keyPrefix}-auto-${index}`;
    if (segment.kind === "link") {
      return (
        <a
          key={key}
          className="message-autolink"
          href={segment.href}
          target="_blank"
          rel="noreferrer noopener"
        >
          {segment.value}
        </a>
      );
    }
    return <span key={key}>{segment.value}</span>;
  });
}

function resolveLinkHref(raw: string, cwd = ""): string {
  const value = raw.trim();
  if (!value) return "";
  if (isHttpUrl(value)) return value;
  const localTarget = resolveLocalBrowserTarget(value, cwd);
  if (localTarget) return attachmentPreviewUrl(localTarget);
  return value;
}

function dataUrlFromBase64(data: string, mimeType: string): string {
  return `data:${mimeType};base64,${data}`;
}

function StreamToolResultBody({ content }: { content: string }) {
  const { t } = useTranslation();
  const text = prepareToolResultText(content);

  return hasVisibleContent(text) ? (
    <pre>{text}</pre>
  ) : (
    <div className="stream-tool-empty">{t("stream.noOutput")}</div>
  );
}

interface InlineImageRef {
  alt: string;
  src: string;
}

/** Collect image references from a chunk of text: markdown images/links and bare absolute/file paths. */
function collectInlineImages(text: string, cwd = ""): InlineImageRef[] {
  const seen = new Set<string>();
  const refs: InlineImageRef[] = [];

  const addImage = (srcRaw: string, alt = "") => {
    const trimmed = srcRaw.trim().replace(/^`+|`+$/g, "");
    if (!trimmed) return;
    const resolved = resolveImageSrc(trimmed, cwd) || (isHttpUrl(trimmed) ? trimmed : "");
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      refs.push({ alt: alt.trim(), src: resolved });
    }
  };

  // 1. Markdown image syntax: ![alt](src)
  let stripped = text.replace(
    /!\[([^\]]*)\]\(([^)]+)\)/g,
    (_match, alt: string, src: string) => {
      addImage(src, alt);
      return " ";
    }
  );

  // 2. Markdown link syntax pointing to an image: [alt](src.png) or [alt](file:///...png)
  stripped = stripped.replace(
    /\[([^\]]*)\]\(([^)]+)\)/g,
    (_match, alt: string, src: string) => {
      if (isImagePath(src)) {
        addImage(src, alt);
      }
      return " ";
    }
  );

  // 3. Backtick-enclosed paths ending in image extensions
  stripped = stripped.replace(
    /`([^`]+?\.(?:png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)(?:[?#][^`]*)?)`/gi,
    (_match, src: string) => {
      addImage(src);
      return " ";
    }
  );

  // 4. File URI paths: file:///path/to/image.png
  stripped = stripped.replace(
    /file:\/\/\/[^\s\`'"<>]+?\.(?:png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)/gi,
    (src: string) => {
      addImage(src);
      return " ";
    }
  );

  // 5. Bare absolute POSIX or Windows paths ending in image extension
  const pathMatches = stripped.match(IMAGE_PATH_REGEX);
  if (pathMatches) {
    for (const raw of pathMatches) {
      addImage(raw);
    }
  }

  return refs;
}

function MessageImage({ src, alt }: { alt: string; src: string }) {
  const { t } = useTranslation();
  const { open } = useImageLightbox();
  return (
    <figure className="markdown-image-figure">
      <button
        type="button"
        className="markdown-image-button"
        onClick={() => open({ src, alt })}
        aria-label={alt ? t("attachments.previewName", { name: alt }) : t("attachments.previewImage")}
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className="markdown-image"
          onError={(event) => {
            const figure = event.currentTarget.closest("figure");
            if (figure) figure.classList.add("markdown-image-error");
          }}
        />
      </button>
      {alt ? <figcaption>{alt}</figcaption> : null}
    </figure>
  );
}

function isTableSeparator(line: string) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function tableCells(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function CodeCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    void copyToClipboard(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [code]);

  return (
    <button
      type="button"
      className="markdown-code-copy-btn"
      onClick={handleCopy}
      title="Copy code"
    >
      {copied ? (
        <>
          <Check className="code-copy-icon" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="code-copy-icon" />
          <span>Copy</span>
        </>
      )}
    </button>
  );
}

function CodeBlockCard({ lang, code }: { lang?: string; code: string }) {
  return (
    <div className="markdown-code-card">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{lang || "code"}</span>
        <CodeCopyButton code={code} />
      </div>
      <pre className="markdown-code">
        <code>{code}</code>
      </pre>
    </div>
  );
}

let mermaidLoader: Promise<typeof import("mermaid")> | null = null;

function loadMermaid() {
  mermaidLoader ??= import("mermaid");
  return mermaidLoader;
}

function removeMermaidTempNode(id: string) {
  document.getElementById(`d${id}`)?.remove();
  document.getElementById(id)?.remove();
}

function normalizeMermaidSource(code: string): string {
  const lines = code.split("\n");
  const firstMeaningful = lines.find((line) => line.trim());
  const isFlowchart = Boolean(
    firstMeaningful && /^(flowchart|graph)\b/i.test(firstMeaningful.trim())
  );

  let subgraphDepth = 0;
  const out: string[] = [];
  for (const line of lines) {
    const subgraphMatch = line.match(/^(\s*subgraph\s+)(\S.*)$/i);
    if (subgraphMatch) {
      subgraphDepth += 1;
      const title = subgraphMatch[2].trim();
      if (
        !title ||
        title.startsWith('"') ||
        title.includes("[") ||
        /^[\w.-]+$/.test(title)
      ) {
        out.push(line);
      } else {
        out.push(`${subgraphMatch[1]}"${title.replace(/"/g, "'")}"`);
      }
      continue;
    }
    if (isFlowchart && /^\s*end\s*$/.test(line)) {
      if (subgraphDepth === 0) continue;
      subgraphDepth -= 1;
    }
    out.push(line);
  }
  return out.join("\n");
}

function mermaidSvgToDataUrl(svg: string, background: string): string {
  const host = document.createElement("div");
  host.innerHTML = svg;
  const svgEl = host.firstElementChild;
  if (svgEl) {
    svg = new XMLSerializer().serializeToString(svgEl);
  }
  const sized = svg.replace(/<svg\b([^>]*)>/, (match, attrs: string) => {
    const viewBox = attrs.match(/viewBox="([^"]+)"/);
    if (!viewBox) return match;
    const parts = viewBox[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return match;
    const cleaned = attrs
      .replace(/\swidth="[^"]*"/, "")
      .replace(/\sheight="[^"]*"/, "")
      .replace(/\sstyle="[^"]*"/, "");
    return (
      `<svg${cleaned} width="${parts[2]}" height="${parts[3]}">` +
      `<rect x="${parts[0]}" y="${parts[1]}" width="100%" height="100%" fill="${background}"/>`
    );
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sized)}`;
}

function MermaidBlock({ code }: { code: string }) {
  const resolvedTheme = useSettingsStore((s) => s.resolvedTheme);
  const { open } = useImageLightbox();
  const [svg, setSvg] = useState("");
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const renderId = `fb-mermaid-${Math.random().toString(36).slice(2, 10)}`;

    const timer = window.setTimeout(() => {
      void loadMermaid()
        .then(async (mod) => {
          const mermaid = mod.default;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            suppressErrorRendering: true,
            theme: resolvedTheme === "dark" ? "dark" : "default"
          });
          let result;
          try {
            result = await mermaid.render(renderId, code);
          } catch (rawError) {
            removeMermaidTempNode(renderId);
            const normalized = normalizeMermaidSource(code);
            if (normalized === code) throw rawError;
            result = await mermaid.render(`${renderId}-n`, normalized);
          }
          if (!cancelled) setSvg(result.svg);
        })
        .catch((error) => {
          removeMermaidTempNode(renderId);
          removeMermaidTempNode(`${renderId}-n`);
          console.warn("Mermaid render failed:", error);
          if (!cancelled) setSvg("");
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      removeMermaidTempNode(renderId);
    };
  }, [code, resolvedTheme]);

  return (
    <div className="markdown-code-card">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">mermaid</span>
        <div className="markdown-code-actions">
          {svg ? (
            <button
              type="button"
              className="markdown-code-copy-btn"
              onClick={() => setShowSource((value) => !value)}
              title={showSource ? "Show diagram" : "Show source"}
            >
              <Code className="code-copy-icon" />
              <span>{showSource ? "Diagram" : "Source"}</span>
            </button>
          ) : null}
          <CodeCopyButton code={code} />
        </div>
      </div>
      {svg && !showSource ? (
        <button
          type="button"
          className="mermaid-diagram-button"
          onClick={() =>
            open({
              src: mermaidSvgToDataUrl(
                svg,
                resolvedTheme === "dark" ? "#0f172a" : "#ffffff"
              ),
              alt: "mermaid"
            })
          }
          title="Click to enlarge"
        >
          <div
            className="mermaid-diagram"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </button>
      ) : (
        <pre className="markdown-code">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

export interface RawMarkdownListItem {
  indent: number;
  ordered: boolean;
  start?: number;
  text: string;
}

export interface ParsedMarkdownListItem {
  text: string;
  subLists?: ParsedMarkdownList[];
}

export interface ParsedMarkdownList {
  ordered: boolean;
  start?: number;
  items: ParsedMarkdownListItem[];
}

export const MARKDOWN_LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;

export function getMarkdownIndent(whitespace: string): number {
  let count = 0;
  for (const ch of whitespace) {
    if (ch === "\t") {
      count += 4 - (count % 4);
    } else {
      count += 1;
    }
  }
  return count;
}

export function buildMarkdownListTrees(
  rawItems: RawMarkdownListItem[]
): ParsedMarkdownList[] {
  if (rawItems.length === 0) return [];

  let index = 0;

  function parseLevel(parentIndent: number): ParsedMarkdownList {
    const first = rawItems[index];
    const currentIndent = first.indent;
    const ordered = first.ordered;
    const list: ParsedMarkdownList = {
      ordered,
      start: ordered && first.start && first.start !== 1 ? first.start : undefined,
      items: []
    };

    while (index < rawItems.length) {
      const item = rawItems[index];

      if (item.indent < currentIndent) {
        break;
      }

      if (item.indent > currentIndent) {
        if (list.items.length > 0) {
          const prevItem = list.items[list.items.length - 1];
          const sub = parseLevel(currentIndent);
          if (!prevItem.subLists) prevItem.subLists = [];
          prevItem.subLists.push(sub);
        } else {
          list.items.push({ text: item.text });
          index += 1;
        }
        continue;
      }

      if (item.ordered !== ordered) {
        break;
      }

      list.items.push({ text: item.text });
      index += 1;
    }

    return list;
  }

  const result: ParsedMarkdownList[] = [];
  while (index < rawItems.length) {
    result.push(parseLevel(-1));
  }
  return result;
}

function renderMarkdownListTree(
  list: ParsedMarkdownList,
  keyPrefix: string,
  cwd: string
): ReactNode {
  const ListTag = list.ordered ? "ol" : "ul";
  return (
    <ListTag key={keyPrefix} start={list.start}>
      {list.items.map((item, itemIndex) => {
        const itemKey = `${keyPrefix}-${itemIndex}`;
        return (
          <li key={itemKey}>
            {renderInline(item.text, itemKey, 0, cwd)}
            {item.subLists?.map((sub, subIndex) =>
              renderMarkdownListTree(sub, `${itemKey}-sub-${subIndex}`, cwd)
            )}
          </li>
        );
      })}
    </ListTag>
  );
}


export const MarkdownCodeBlockContext = createContext<
  ((lang: string, code: string, closed: boolean) => ReactNode | null) | null
>(null);

export function MarkdownText({
  content,
  cwd: cwdProp
}: {
  content: string;
  cwd?: string;
}) {
  const activeCwd = useConversationStore((s) => {
    const id = s.activeId;
    if (!id) return "";
    return s.conversations.find((conv) => conv.id === id)?.cwd ?? "";
  });
  const cwd = cwdProp ?? activeCwd ?? "";
  const renderCodeBlock = useContext(MarkdownCodeBlockContext);
  const blocks: ReactNode[] = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      blocks.push(
        <Tag key={`h-${i}`} className="markdown-heading">
          {renderInline(text, `h-${i}`, 0, cwd)}
        </Tag>
      );
      i += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`quote-${i}`} className="markdown-blockquote">
          {renderInline(quoteLines.join("\n"), `quote-${i}`, 0, cwd)}
        </blockquote>
      );
      continue;
    }

    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      const closed = i < lines.length;
      if (closed) i += 1;
      const custom = renderCodeBlock?.(lang, code.join("\n"), closed);
      if (custom != null) {
        blocks.push(<Fragment key={`code-${i}`}>{custom}</Fragment>);
        continue;
      }
      blocks.push(
        /^mermaid$/i.test(lang) ? (
          <MermaidBlock key={`code-${i}`} code={code.join("\n")} />
        ) : (
          <CodeBlockCard key={`code-${i}`} lang={lang} code={code.join("\n")} />
        )
      );
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = tableCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      blocks.push(
        <div className="markdown-table-wrap" key={`table-${i}`}>
          <table>
            <thead>
              <tr>
                {headers.map((header, headerIndex) => (
                  <th key={headerIndex}>
                    {renderInline(header, `th-${i}-${headerIndex}`, 0, cwd)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {headers.map((_, cellIndex) => (
                    <td key={cellIndex}>
                      {renderInline(
                        row[cellIndex] ?? "",
                        `td-${i}-${rowIndex}-${cellIndex}`,
                        0,
                        cwd
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (MARKDOWN_LIST_ITEM_RE.test(line)) {
      const rawItems: RawMarkdownListItem[] = [];
      while (i < lines.length) {
        const curLine = lines[i];
        const match = curLine.match(MARKDOWN_LIST_ITEM_RE);
        if (match) {
          const indent = getMarkdownIndent(match[1]);
          const ordered = Boolean(match[3]);
          const start = match[3] ? parseInt(match[3], 10) : undefined;
          const text = match[4];
          rawItems.push({ indent, ordered, start, text });
          i += 1;
        } else if (
          rawItems.length > 0 &&
          curLine.trim() &&
          !curLine.trim().startsWith("```") &&
          !/^#{1,6}\s+/.test(curLine) &&
          !/^\s*>\s?/.test(curLine) &&
          !(curLine.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) &&
          getMarkdownIndent(curLine.match(/^(\s*)/)?.[1] ?? "") >= rawItems[rawItems.length - 1].indent + 2
        ) {
          rawItems[rawItems.length - 1].text += "\n" + curLine.trim();
          i += 1;
        } else if (
          !curLine.trim() &&
          i + 1 < lines.length &&
          MARKDOWN_LIST_ITEM_RE.test(lines[i + 1])
        ) {
          i += 1;
        } else {
          break;
        }
      }

      const parsedLists = buildMarkdownListTrees(rawItems);
      parsedLists.forEach((parsedList, listIndex) => {
        blocks.push(
          renderMarkdownListTree(parsedList, `list-${i}-${listIndex}`, cwd)
        );
      });
      continue;
    }

    const paragraph = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) &&
      !MARKDOWN_LIST_ITEM_RE.test(lines[i])
    ) {
      paragraph.push(lines[i]);
      i += 1;
    }

    const paragraphText = paragraph.join("\n");
    const images = collectInlineImages(paragraphText, cwd);
    const trimmed = paragraphText.trim();
    const isImageOnly =
      images.length > 0 &&
      (isImagePath(trimmed) || /^!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)$/.test(trimmed));

    if (!isImageOnly) {
      blocks.push(
        <p key={`p-${i}`}>{renderInline(paragraphText, `p-${i}`, 0, cwd)}</p>
      );
    }

    images.forEach((image, imageIndex) => {
      blocks.push(
        <MessageImage
          key={`img-${i}-${imageIndex}`}
          src={image.src}
          alt={image.alt}
        />
      );
    });
  }

  return <div className="markdown-body">{blocks}</div>;
}

function StreamContentBlock({
  item
}: {
  item: Extract<CliStreamItem, { kind: "content-block" }>;
}) {
  const { t } = useTranslation();

  switch (item.blockType) {
    case "image": {
      const previewSrc = item.previewKey
        ? useImagePreviewStore.getState().byKey[item.previewKey]
        : undefined;
      const uriSrc = !item.data && !previewSrc && item.uri ? resolveImageSrc(item.uri) : "";
      const src =
        previewSrc ??
        (item.data ? dataUrlFromBase64(item.data, item.mimeType ?? "image/png") : uriSrc);
      if (!src) return null;
      return <MessageImage src={src} alt={item.title ?? item.name ?? ""} />;
    }
    case "audio": {
      if (!item.data) return null;
      const src = dataUrlFromBase64(item.data, item.mimeType ?? "audio/wav");
      return (
        <div className="stream-content-block stream-audio-block">
          <audio controls preload="metadata" src={src} className="stream-audio" />
        </div>
      );
    }
    case "resource_link": {
      const href = item.uri ? resolveLinkHref(item.uri) : "";
      const localTarget = item.uri ? resolveLocalBrowserTarget(item.uri) : "";
      const label = item.title || item.name || item.uri || t("stream.resourceLink");
      const meta = [
        item.mimeType,
        typeof item.size === "number" ? formatBytes(item.size) : ""
      ]
        .filter(Boolean)
        .join(" · ");
      return (
        <div className="stream-content-block stream-resource-link">
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              title={item.uri}
              onClick={
                localTarget
                  ? (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openTargetInBuiltinBrowser(localTarget);
                    }
                  : undefined
              }
            >
              {label}
            </a>
          ) : (
            <span>{label}</span>
          )}
          {item.description ? (
            <div className="stream-resource-description">{item.description}</div>
          ) : null}
          {meta ? <div className="stream-resource-meta">{meta}</div> : null}
        </div>
      );
    }
    case "resource": {
      if (item.text) {
        const text = prepareToolResultText(item.text);
        return (
          <div className="stream-content-block stream-embedded-resource">
            {(item.title || item.name || item.uri) && (
              <div className="stream-resource-label">
                {item.title || item.name || item.uri}
              </div>
            )}
            {hasVisibleContent(text) ? (
              <pre className="stream-embedded-resource-text">{text}</pre>
            ) : null}
          </div>
        );
      }
      if (item.data && item.mimeType?.startsWith("image/")) {
        const src = dataUrlFromBase64(item.data, item.mimeType);
        return <MessageImage src={src} alt={item.title ?? item.name ?? ""} />;
      }
      if (item.uri) {
        const href = resolveLinkHref(item.uri);
        const localTarget = resolveLocalBrowserTarget(item.uri);
        const label = item.title || item.name || item.uri;
        return (
          <div className="stream-content-block stream-embedded-resource">
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              onClick={
                localTarget
                  ? (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openTargetInBuiltinBrowser(localTarget);
                    }
                  : undefined
              }
            >
              {label}
            </a>
          </div>
        );
      }
      return null;
    }
    default:
      return null;
  }
}

function summarizeValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(summarizeValue).filter(Boolean).join(" ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.type === "terminal" && typeof record.terminalId === "string") return "";
    const direct =
      record.path ??
      record.file ??
      record.command ??
      record.cmd ??
      record.name ??
      record.query ??
      record.input;
    if (direct != null) return summarizeValue(direct);
  }
  return JSON.stringify(value);
}

function truncate(value: string, max = 96) {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function ToolKindIcon({
  toolKind
}: {
  toolKind?: Extract<CliStreamItem, { kind: "tool-call" }>["toolKind"];
}) {
  let Icon: LucideIcon;
  switch (toolKind) {
    case "read":
      Icon = FileText;
      break;
    case "edit":
      Icon = SquarePen;
      break;
    case "delete":
      Icon = Trash2;
      break;
    case "move":
      Icon = MoveRight;
      break;
    case "search":
      Icon = Search;
      break;
    case "execute":
      Icon = SquareTerminal;
      break;
    case "fetch":
      Icon = Download;
      break;
    case "think":
      Icon = Brain;
      break;
    case "mode":
      Icon = SlidersHorizontal;
      break;
    default:
      Icon = Wrench;
      break;
  }
  return (
    <span className="stream-step-icon" aria-hidden="true">
      <Icon className="stream-step-icon-svg" />
    </span>
  );
}

function toolStatusMeta(
  call: Extract<CliStreamItem, { kind: "tool-call" }>,
  t: TFunction
) {
  switch (call.status) {
    case "pending":
      return { className: "pending", label: t("stream.statusPending") };
    case "running":
      return { className: "running", label: t("stream.statusRunning") };
    case "completed":
      return { className: "completed", label: t("stream.statusCompleted") };
    case "failed":
      return { className: "failed", label: t("stream.statusFailed") };
    default:
      return undefined;
  }
}

function toolActionLabel(
  item: Extract<CliStreamItem, { kind: "tool-call" }>,
  t: TFunction
) {
  const locationTarget = item.locations?.[0]?.path;
  const target = truncate(locationTarget ?? summarizeValue(item.input));

  switch (item.toolKind) {
    case "read":
      return t("stream.read", { target: target || item.tool });
    case "edit":
      return t("stream.edit", { target: target || item.tool });
    case "execute":
      return t("stream.exec", { target: target || item.tool });
    case "search":
      return target ? `${item.tool} ${target}` : item.tool;
    case "delete":
      return t("stream.delete", { target: target || item.tool });
    case "move":
      return t("stream.move", { target: target || item.tool });
    default:
      break;
  }

  const tool = item.tool.toLowerCase();
  if (tool.includes("read") || tool.includes("open")) {
    return t("stream.read", { target: target || item.tool });
  }
  if (tool.includes("write") || tool.includes("edit") || tool.includes("patch")) {
    return t("stream.edit", { target: target || item.tool });
  }
  if (tool.includes("command") || tool.includes("exec") || tool.includes("shell")) {
    return t("stream.exec", { target: target || item.tool });
  }
  return target ? `${item.tool} ${target}` : item.tool;
}

function hasVisibleContent(content: string) {
  return content.trim().length > 0;
}

function formatValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(entry => entry?.type === "terminal" && typeof entry.terminalId === "string")) return "";
  if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  ) {
    return "";
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolGroupLabel(
  item: Extract<CliStreamItem, { kind: "tool-call" }>,
  t: TFunction
) {
  const tool = item.tool.toLowerCase();
  if (tool.includes("search") || tool.includes("fetch")) return item.tool;
  return toolActionLabel(item, t);
}

export function StreamToolInvocation({
  call,
  results,
  commands = [],
  extras = []
}: {
  call: Extract<CliStreamItem, { kind: "tool-call" }>;
  results: Extract<CliStreamItem, { kind: "tool-result" }>[];
  commands?: Extract<CliStreamItem, { kind: "command" }>[];
  extras?: CliStreamItem[];
}) {
  const visibleResults = dedupeToolResults(results);
  const visibleCommands = dedupeCommands(commands);
  const visibleExtras = extras.filter(
    (extra) => !(extra.kind === "content-block" && extra.blockType === "image")
  );
  const hasError = call.isError || visibleResults.some((result) => result.isError);
  const input = formatValue(call.input);
  const { t } = useTranslation();
  const statusMeta = toolStatusMeta(call, t);
  const toolImages = collectInlineImages(
    [input, ...visibleResults.map((r) => r.content)].join("\n")
  );
  const hasBody =
    Boolean(input) ||
    visibleCommands.length > 0 ||
    visibleResults.length > 0 ||
    visibleExtras.length > 0 ||
    toolImages.length > 0;
  const showDoneMeta =
    call.status === "completed" &&
    !visibleResults.some((result) => hasVisibleContent(result.content)) &&
    visibleCommands.length === 0 &&
    visibleExtras.length === 0 &&
    toolImages.length === 0;

  return (
    <DeferredDetails
      className={`stream-tool-invocation${hasBody ? " has-body" : ""}${
        hasError ? " error" : ""
      }${
        statusMeta ? ` status-${statusMeta.className}` : ""
      }`}
      open={call.status === "running" ? true : undefined}
      summary={
      <summary>
        <ToolKindIcon toolKind={call.toolKind} />
        <span className="stream-tool-summary-main">{toolGroupLabel(call, t)}</span>
        {call.locations?.length ? (
          <span className="stream-tool-locations">
            {call.locations.map((location, index) => {
              const href = resolveLinkHref(location.path);
              const localTarget = resolveLocalBrowserTarget(location.path);
              return href ? (
                <a
                  key={`${location.path}-${index}`}
                  href={href}
                  className="stream-tool-location"
                  title={location.path}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (localTarget) {
                      event.preventDefault();
                      openTargetInBuiltinBrowser(localTarget);
                    }
                  }}
                >
                  {truncate(location.path, 48)}
                </a>
              ) : (
                <span key={`${location.path}-${index}`} className="stream-tool-location">
                  {truncate(location.path, 48)}
                </span>
              );
            })}
          </span>
        ) : null}
        {statusMeta ? (
          <span className={`stream-tool-status ${statusMeta.className}`}>
            {call.status === "running" ? (
              <span className="stream-tool-spinner" aria-hidden="true" />
            ) : null}
            <span>{statusMeta.label}</span>
          </span>
        ) : hasBody ? (
          <span className="stream-tool-summary-meta">
            {visibleResults.some((result) => hasVisibleContent(result.content)) ||
            visibleCommands.length > 0 ||
            visibleExtras.length > 0 ||
            toolImages.length > 0
              ? t("stream.summaryResult")
              : showDoneMeta
                ? t("stream.summaryDone")
                : null}
          </span>
        ) : null}
      </summary>
      }
    >
      {() => <div className="stream-tool-body">
        {input && (
          <div className="stream-tool-section">
            <span className="stream-label">{t("stream.input")}</span>
            <pre>{input}</pre>
          </div>
        )}
        {visibleCommands.map((command, index) => (
          <div className="stream-tool-section" key={`command-${index}`}>
            <span className="stream-label">{t("stream.command")}</span>
            <pre>{command.command}</pre>
            {command.cwd && <div className="stream-tool-empty">{command.cwd}</div>}
          </div>
        ))}
        {visibleExtras.map((extra, index) => (
          <div className="stream-tool-section" key={`extra-${index}`}>
            <StreamItem item={extra} />
          </div>
        ))}
        {toolImages.length > 0 && (
          <div className="stream-tool-section stream-tool-images">
            {toolImages.map((image, imageIndex) => (
              <MessageImage
                key={`tool-img-${imageIndex}`}
                src={image.src}
                alt={image.alt}
              />
            ))}
          </div>
        )}
        {visibleResults.map((result, index) => (
          <div className="stream-tool-section" key={`${result.id ?? "result"}-${index}`}>
            <span className="stream-label">
              {t("stream.result", { tool: result.tool })}
              {result.isError ? ` ${t("stream.errorTag")}` : ""}
            </span>
            {hasVisibleContent(result.content) || /data:image\//i.test(result.content) ? (
              <StreamToolResultBody content={result.content} />
            ) : (
              <div className="stream-tool-empty">{t("stream.noOutput")}</div>
            )}
          </div>
        ))}
      </div>}
    </DeferredDetails>
  );
}

function TerminalEmbed({
  item
}: {
  item: Extract<CliStreamItem, { kind: "terminal-embed" }>;
}) {
  const { t } = useTranslation();
  const live = useTerminalStore((state) => state.byId[item.terminalId]);
  const output = live?.output ?? item.output ?? "";
  const exited = live?.exited ?? item.exited ?? false;
  const running = live?.running ?? item.running ?? !exited;
  const truncated = live?.truncated ?? item.truncated;
  const exitCode = live?.exitCode ?? item.exitCode;

  return (
    <div className={`stream-terminal-embed${running ? " running" : ""}`}>
      <div className="stream-terminal-header">
        <span className="stream-label">{t("stream.terminal")}</span>
        <code className="stream-terminal-id">{item.terminalId}</code>
        {running ? (
          <span className="stream-terminal-running">{t("stream.terminalRunning")}</span>
        ) : exitCode != null ? (
          <span
            className={`stream-terminal-exit${exitCode === 0 ? " ok" : " failed"}`}
          >
            {t("stream.exitCode", { code: exitCode })}
          </span>
        ) : null}
      </div>
      <pre className="stream-terminal-output">{output || t("stream.noOutput")}</pre>
      {truncated ? (
        <div className="stream-terminal-truncated">{t("stream.terminalTruncated")}</div>
      ) : null}
    </div>
  );
}

function ErrorCard({ item }: { item: Extract<CliStreamItem, { kind: "error" }> }) {
  const { t } = useTranslation();
  const [showLog, setShowLog] = useState(false);
  return (
    <div className="stream-error">
      <div className="stream-error-head">
        <AlertCircle size={15} className="stream-error-icon" aria-label={t("stream.errorLabel")} />
        <span className="stream-error-message">{item.message}</span>
      </div>
      <div className="stream-error-actions">
        {item.details?.length ? (
          <button
            type="button"
            className="stream-error-action"
            aria-expanded={showLog}
            onClick={() => setShowLog((open) => !open)}
          >
            {showLog ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            {t("stream.viewRawLog", { count: item.details.length })}
          </button>
        ) : null}
        <button
          type="button"
          className="stream-error-action stream-error-export-logs"
          onClick={() =>
            useDebugLogsDialogStore
              .getState()
              .setOpen(true, useConversationStore.getState().activeId ?? undefined)
          }
        >
          {t("debugLogs.exportLink")}
        </button>
      </div>
      {showLog && item.details?.length ? (
        <pre className="stream-error-log">{item.details.join("\n")}</pre>
      ) : null}
    </div>
  );
}

export function StreamItem({ item, cwd }: { item: CliStreamItem; cwd?: string }) {
  const { t } = useTranslation();
  switch (item.kind) {
    case "text":
      return (
        <div className={`stream-text role-${item.role}`}>
          <MarkdownText content={item.content} cwd={cwd} />
        </div>
      );
    case "thinking":
      return (
        <DeferredDetails className="stream-thinking" summary={
          <summary>
            <ToolKindIcon toolKind="think" />
            <span>{t("stream.thinking")}</span>
          </summary>
        }>
          {() => <MarkdownText content={item.content} cwd={cwd} />}
        </DeferredDetails>
      );
    case "content-block":
      return <StreamContentBlock item={item} />;
    case "tool-call":
      return (
        <div className="stream-step stream-tool-call">
          <ToolKindIcon toolKind={item.toolKind} />
          <span>{toolActionLabel(item, t)}</span>
        </div>
      );
    case "tool-result":
      if (
        !hasVisibleContent(item.content) &&
        !/data:image\//i.test(item.content)
      ) {
        return (
          <div className={`stream-step stream-tool-result-empty${item.isError ? " error" : ""}`}>
            <span className="stream-step-icon">↳</span>
            <span className="stream-label">{t("stream.result", { tool: item.tool })}</span>
            {item.isError && <span className="stream-error-suffix">{t("stream.errorTag")}</span>}
          </div>
        );
      }
      return (
        <DeferredDetails className={`stream-tool-result${item.isError ? " error" : ""}`} summary={
          <summary>
            <span className="stream-label stream-summary-label">
              {t("stream.result", { tool: item.tool })}
            </span>
            {item.isError && <span className="stream-error-suffix">{t("stream.errorTag")}</span>}
          </summary>
        }>
          {() => <StreamToolResultBody content={item.content} />}
        </DeferredDetails>
      );
    case "command":
      return (
        <div className="stream-command">
          <span className="stream-label">{t("stream.terminal")}</span>
          <code>{item.command}</code>
          {item.cwd && <span className="cwd">{item.cwd}</span>}
        </div>
      );
    case "command-output":
      return (
        <pre className={`stream-cmd-output ${item.stream ?? "stdout"}`}>
          {item.content}
        </pre>
      );
    case "file-edit": {
      const isDoc = isOfficeOrDocFile(item.path);
      return (
        <div className="stream-file-edit-group" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <button type="button" className="file-change-entry stream-file-edit" onClick={() => {
            const conversationId = useConversationStore.getState().activeId;
            if (conversationId) useFileDiffStore.getState().open({ conversationId, edits: [item], index: 0 });
          }}>
            <FileText size={15} /><span className="file-change-path">{item.path}</span><span>{t("fileDiff.view")}</span>
          </button>
          {isDoc && window.freebuddy?.docStudio?.openWindow && (
            <button
              type="button"
              className="file-change-entry stream-file-edit"
              title={t("docStudio.openInStudio", "Open in DocStudio")}
              onClick={() => void window.freebuddy?.docStudio?.openWindow({ filePath: item.path })}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "4px 8px",
                background: "rgba(59, 130, 246, 0.12)",
                color: "#2563eb",
                border: "1px solid rgba(59, 130, 246, 0.25)",
                fontSize: 12
              }}
            >
              <ExternalLink size={12} />
              <span>DocStudio</span>
            </button>
          )}
        </div>
      );
    }
    case "terminal-embed":
      return <TerminalEmbed item={item} />;
    case "session":
      return (
        <div className="stream-meta session-meta">
          <span className="stream-label">{t("stream.sessionLabel")}</span>{" "}
          <code>{item.sessionId}</code>
          {item.title ? ` — ${item.title}` : ""}
        </div>
      );
    case "usage": {
      const hasContext =
        item.contextUsed != null || item.contextSize != null;
      const used = item.contextUsed != null ? formatTokenCount(item.contextUsed) : "–";
      const total = item.contextSize != null ? ` / ${formatTokenCount(item.contextSize)}` : "";
      return (
        <div className="stream-meta">
          <span className="stream-label">{t("stream.usageLabel")}</span>
          {hasContext ? (
            <span>{t("stream.contextUsage", { used, total })}</span>
          ) : (
            <span>
              {t("stream.tokenUsage", {
                input: item.inputTokens ?? "–",
                output: item.outputTokens ?? "–"
              })}
            </span>
          )}
          {item.costAmount != null && (
            <span className="stream-cost"> · {formatCost(item.costAmount, item.costCurrency)}</span>
          )}
          {item.costAmount == null && item.totalCost != null && (
            <span className="stream-cost"> · ${item.totalCost.toFixed(4)}</span>
          )}
        </div>
      );
    }
    case "error":
      return <ErrorCard item={item} />;
    case "done":
      if (!item.exitCode || item.exitCode === 0) return null;
      return (
        <div className="stream-meta done failed">
          <span className="stream-label">{t("stream.exitLabel")}</span>
          <span> {t("stream.exitCode", { code: item.exitCode })}</span>
        </div>
      );
    case "raw": {
      const text = prepareToolResultText(item.content);
      return hasVisibleContent(text) ? (
        <pre className="stream-raw">{text}</pre>
      ) : null;
    }
    default:
      return null;
  }
}
