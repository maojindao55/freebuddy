/**
 * Inert Markdown parser for chat messages and live streaming assistant text.
 *
 * Produces a bounded plain-data AST rendered exclusively through native WeChat `<view>`,
 * `<text>`, and `<scroll-view>` nodes — never HTML, `<rich-text>`, `<web-view>`, or clickable
 * URL schemes. Markdown link targets `[label](url)` are stripped to inert `label` spans, raw
 * HTML tags remain literal text, and images stay literal plain text.
 */

export type MarkdownSpanType = "text" | "bold" | "italic" | "code" | "strike" | "link";

export interface MarkdownSpan {
  readonly type: MarkdownSpanType;
  readonly text: string;
}

export interface MarkdownListItem {
  readonly marker: string;
  readonly spans: readonly MarkdownSpan[];
}

export type MarkdownBlock =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3 | 4; readonly spans: readonly MarkdownSpan[] }
  | { readonly type: "paragraph"; readonly spans: readonly MarkdownSpan[] }
  | { readonly type: "code"; readonly language: string; readonly code: string }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly MarkdownListItem[] }
  | { readonly type: "quote"; readonly spans: readonly MarkdownSpan[] }
  | {
      readonly type: "table";
      readonly headers: readonly (readonly MarkdownSpan[])[];
      readonly rows: readonly (readonly (readonly MarkdownSpan[])[])[];
    }
  | { readonly type: "hr" };

export const MAX_MARKDOWN_BLOCKS = 120;
export const MAX_INLINE_SPANS = 80;
export const MAX_TABLE_ROWS = 40;
const MAX_MARKDOWN_CACHE_ENTRIES = 256;

const markdownCache = new Map<string, readonly MarkdownBlock[]>();

function readMarkdownCache(key: string): readonly MarkdownBlock[] | undefined {
  const hit = markdownCache.get(key);
  if (hit === undefined) {
    return undefined;
  }
  markdownCache.delete(key);
  markdownCache.set(key, hit);
  return hit;
}

function writeMarkdownCache(key: string, value: readonly MarkdownBlock[]): void {
  if (markdownCache.has(key)) {
    markdownCache.delete(key);
  } else if (markdownCache.size >= MAX_MARKDOWN_CACHE_ENTRIES) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) {
      markdownCache.delete(oldest);
    }
  }
  markdownCache.set(key, value);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

function findClosingDelimiter(
  source: string,
  from: number,
  delimiter: string,
  requireNonWordAfter: boolean
): number {
  let cursor = from;
  while (cursor < source.length) {
    const idx = source.indexOf(delimiter, cursor);
    if (idx === -1) {
      return -1;
    }
    const contentLen = idx - from;
    if (contentLen === 0) {
      cursor = idx + delimiter.length;
      continue;
    }
    const prev = source[idx - 1];
    const next = source[idx + delimiter.length];
    if (isWhitespace(prev)) {
      cursor = idx + 1;
      continue;
    }
    if (delimiter.length === 1 && next === delimiter) {
      // Skip `**` when looking for single `*` (or `__` for `_`).
      cursor = idx + 2;
      continue;
    }
    if (requireNonWordAfter && isWordChar(next)) {
      cursor = idx + 1;
      continue;
    }
    return idx;
  }
  return -1;
}

function matchInertLinkEnd(source: string, openBracket: number): { label: string; end: number } | null {
  let closeBracket = openBracket + 1;
  while (closeBracket < source.length) {
    const ch = source[closeBracket];
    if (ch === "\n" || ch === "[") {
      return null;
    }
    if (ch === "]") {
      break;
    }
    closeBracket += 1;
  }
  if (closeBracket >= source.length || source[closeBracket] !== "]") {
    return null;
  }
  const label = source.slice(openBracket + 1, closeBracket);
  if (label.length === 0 || source[closeBracket + 1] !== "(") {
    return null;
  }
  let depth = 1;
  let cursor = closeBracket + 2;
  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === "\n") {
      return null;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const url = source.slice(closeBracket + 2, cursor).trim();
        if (url.length === 0) {
          return null;
        }
        return { label, end: cursor + 1 };
      }
    }
    cursor += 1;
  }
  return null;
}

/** Parses inline Markdown constructs into a flat, bounded list of safe text spans. */
export function parseInlineMarkdown(source: string): readonly MarkdownSpan[] {
  if (source.length === 0) {
    return [];
  }

  const spans: MarkdownSpan[] = [];

  function pushSpan(type: MarkdownSpanType, text: string): boolean {
    if (text.length === 0) {
      return true;
    }
    const last = spans[spans.length - 1];
    if (type === "text" && last?.type === "text") {
      spans[spans.length - 1] = { type: "text", text: `${last.text}${text}` };
      return true;
    }
    if (spans.length >= MAX_INLINE_SPANS - 1) {
      return false;
    }
    spans.push({ type, text });
    return true;
  }

  let i = 0;
  while (i < source.length) {
    const ch = source[i];

    // Inline code span: `...` or ``...``
    if (ch === "`") {
      let tickCount = 1;
      while (source[i + tickCount] === "`") {
        tickCount += 1;
      }
      const fence = "`".repeat(tickCount);
      const close = source.indexOf(fence, i + tickCount);
      if (close !== -1 && (source[close + tickCount] !== "`" || tickCount > 1)) {
        const inner = source.slice(i + tickCount, close);
        if (inner.length > 0) {
          if (!pushSpan("code", inner)) break;
          i = close + tickCount;
          continue;
        }
      }
      if (!pushSpan("text", fence)) break;
      i += tickCount;
      continue;
    }

    // Markdown image `![alt](url)`: keep full literal inert text without turning inner `[alt](url)` into a link.
    if (ch === "!" && source[i + 1] === "[") {
      const imageMatch = matchInertLinkEnd(source, i + 1);
      if (imageMatch !== null) {
        if (!pushSpan("text", source.slice(i, imageMatch.end))) break;
        i = imageMatch.end;
        continue;
      }
    }

    // Inert Markdown link `[label](url)` -> render `label` only (no URL or clickable surface).
    if (ch === "[") {
      const linkMatch = matchInertLinkEnd(source, i);
      if (linkMatch !== null) {
        if (!pushSpan("link", linkMatch.label)) break;
        i = linkMatch.end;
        continue;
      }
    }

    // Bold `**...**`
    if (ch === "*" && source[i + 1] === "*" && !isWhitespace(source[i + 2])) {
      const close = findClosingDelimiter(source, i + 2, "**", false);
      if (close !== -1) {
        if (!pushSpan("bold", source.slice(i + 2, close))) break;
        i = close + 2;
        continue;
      }
    }

    // Bold `__...__` only at non-word boundaries so `foo__bar` stays intact.
    if (ch === "_" && source[i + 1] === "_" && !isWordChar(source[i - 1]) && !isWhitespace(source[i + 2])) {
      const close = findClosingDelimiter(source, i + 2, "__", true);
      if (close !== -1) {
        if (!pushSpan("bold", source.slice(i + 2, close))) break;
        i = close + 2;
        continue;
      }
    }

    // Strikethrough `~~...~~`
    if (ch === "~" && source[i + 1] === "~" && !isWhitespace(source[i + 2])) {
      const close = findClosingDelimiter(source, i + 2, "~~", false);
      if (close !== -1) {
        if (!pushSpan("strike", source.slice(i + 2, close))) break;
        i = close + 2;
        continue;
      }
    }

    // Italic `*...*`
    if (ch === "*" && source[i + 1] !== "*" && !isWhitespace(source[i + 1])) {
      const close = findClosingDelimiter(source, i + 1, "*", false);
      if (close !== -1) {
        if (!pushSpan("italic", source.slice(i + 1, close))) break;
        i = close + 1;
        continue;
      }
    }

    // Italic `_..._` strictly bounded by non-word characters so `snake_case_name` never splits.
    if (ch === "_" && source[i + 1] !== "_" && !isWordChar(source[i - 1]) && !isWhitespace(source[i + 1])) {
      const close = findClosingDelimiter(source, i + 1, "_", true);
      if (close !== -1) {
        if (!pushSpan("italic", source.slice(i + 1, close))) break;
        i = close + 1;
        continue;
      }
    }

    if (!pushSpan("text", ch)) break;
    i += 1;
  }

  if (i < source.length) {
    const tail = source.slice(i);
    const last = spans[spans.length - 1];
    if (last?.type === "text") {
      spans[spans.length - 1] = { type: "text", text: `${last.text}${tail}` };
    } else {
      spans.push({ type: "text", text: tail });
    }
  }

  return spans;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[ \t]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const UNORDERED_LI_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const ORDERED_LI_RE = /^([ \t]*)(\d{1,3})\.[ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/;

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed.length >= 2;
}

function isTableSeparator(line: string, expectedCols?: number): boolean {
  if (!isTableRow(line)) {
    return false;
  }
  const cells = splitTableCells(line);
  if (cells.length === 0) {
    return false;
  }
  if (expectedCols !== undefined && cells.length !== expectedCols) {
    return false;
  }
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function parseListItemLine(line: string): { ordered: boolean; marker: string; content: string } | null {
  const orderedMatch = ORDERED_LI_RE.exec(line);
  if (orderedMatch) {
    return { ordered: true, marker: `${orderedMatch[2]}.`, content: orderedMatch[3] };
  }
  const unorderedMatch = UNORDERED_LI_RE.exec(line);
  if (unorderedMatch) {
    const indent = unorderedMatch[1].length;
    const rawContent = unorderedMatch[3];
    const taskMatch = TASK_PREFIX_RE.exec(rawContent);
    if (taskMatch) {
      return {
        ordered: false,
        marker: taskMatch[1].toLowerCase() === "x" ? "☑" : "☐",
        content: taskMatch[2]
      };
    }
    return { ordered: false, marker: indent >= 2 ? "◦" : "•", content: rawContent };
  }
  return null;
}

function startsBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  if (line.trim().length === 0) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (parseListItemLine(line) !== null) return true;
  if (index + 1 < lines.length && isTableRow(line) && isTableSeparator(lines[index + 1], splitTableCells(line).length)) {
    return true;
  }
  return false;
}

/** Parses bounded plain text into structural Markdown blocks for native WXML rendering. */
export function parseMarkdown(rawText: string): readonly MarkdownBlock[] {
  const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    return [];
  }
  const cached = readMarkdownCache(normalized);
  if (cached !== undefined) {
    return cached;
  }

  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    if (blocks.length >= MAX_MARKDOWN_BLOCKS - 1) {
      const rest = lines.slice(i).join("\n").trimEnd();
      if (rest.length > 0) {
        blocks.push({ type: "paragraph", spans: parseInlineMarkdown(rest) });
      }
      break;
    }

    // 1. Fenced code block (closed or streaming unclosed)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceToken = fenceMatch[1];
      const fenceChar = fenceToken[0];
      const fenceLen = fenceToken.length;
      const language = fenceMatch[2];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i];
        const trimmedClose = candidate.trim();
        if (
          trimmedClose.length >= fenceLen &&
          trimmedClose.split("").every((c) => c === fenceChar) &&
          /^ {0,3}/.test(candidate)
        ) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      blocks.push({ type: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // 2. Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, spans: parseInlineMarkdown(headingMatch[2]) });
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const quoteMatch = QUOTE_RE.exec(lines[i]);
        if (!quoteMatch) {
          break;
        }
        quoteLines.push(quoteMatch[1]);
        i += 1;
      }
      blocks.push({ type: "quote", spans: parseInlineMarkdown(quoteLines.join("\n")) });
      continue;
    }

    // 5. Table
    if (i + 1 < lines.length && isTableRow(line)) {
      const headerCells = splitTableCells(line);
      if (headerCells.length > 0 && isTableSeparator(lines[i + 1], headerCells.length)) {
        const colCount = headerCells.length;
        const headers = headerCells.map((cell) => parseInlineMarkdown(cell));
        const rows: (readonly (readonly MarkdownSpan[])[])[] = [];
        i += 2;
        while (i < lines.length && rows.length < MAX_TABLE_ROWS && isTableRow(lines[i])) {
          if (FENCE_OPEN_RE.test(lines[i]) || QUOTE_RE.test(lines[i])) {
            break;
          }
          const rawCells = splitTableCells(lines[i]);
          const normalizedRow: (readonly MarkdownSpan[])[] = [];
          for (let col = 0; col < colCount; col += 1) {
            normalizedRow.push(parseInlineMarkdown(rawCells[col] ?? ""));
          }
          rows.push(normalizedRow);
          i += 1;
        }
        blocks.push({ type: "table", headers, rows });
        continue;
      }
    }

    // 6. Ordered or unordered list
    const firstItem = parseListItemLine(line);
    if (firstItem !== null) {
      const ordered = firstItem.ordered;
      const items: MarkdownListItem[] = [];
      while (i < lines.length) {
        const nextItem = parseListItemLine(lines[i]);
        if (nextItem === null || nextItem.ordered !== ordered) {
          break;
        }
        items.push({ marker: nextItem.marker, spans: parseInlineMarkdown(nextItem.content) });
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // 7. Paragraph
    const paragraphLines: string[] = [];
    while (i < lines.length && !startsBlock(lines, i)) {
      paragraphLines.push(lines[i]);
      i += 1;
    }
    if (paragraphLines.length === 0) {
      paragraphLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", spans: parseInlineMarkdown(paragraphLines.join("\n")) });
  }

  writeMarkdownCache(normalized, blocks);
  return blocks;
}
