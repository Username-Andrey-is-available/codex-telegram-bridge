interface TextSpan {
  text: string;
  tag?: "b" | "code" | "pre";
  href?: string;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inlineSpans(text: string): TextSpan[] {
  const result: TextSpan[] = [];
  const pattern = /\*\*([^*\n]+)\*\*|__([^_\n]+)__|`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\n]+)\)/g;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > offset) result.push({ text: text.slice(offset, match.index) });
    if (match[1] || match[2]) {
      result.push({ text: match[1] || match[2], tag: "b" });
    } else if (match[3]) {
      result.push({ text: match[3], tag: "code" });
    } else {
      const target = match[5].trim().replace(/^<|>$/g, "");
      // Keep local paths readable without creating a non-working Telegram link.
      if (/^(?:[a-z]:[\\/]|file:)/i.test(target)) {
        result.push({ text: `${match[4]}: ` }, { text: target, tag: "code" });
      } else if (/^https?:\/\//i.test(target)) {
        result.push({ text: match[4], href: target });
      } else {
        result.push({ text: match[0] });
      }
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) result.push({ text: text.slice(offset) });
  return result;
}

function markdownSpans(text: string): TextSpan[] {
  const result: TextSpan[] = [];
  let fence: string | null = null;
  let code = "";
  for (const line of text.replace(/\r\n/g, "\n").match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)\n?$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        if (code) result.push({ text: code, tag: "pre" });
        code = "";
        fence = null;
      } else {
        code += line;
      }
    } else if (marker) {
      fence = marker[1];
    } else if (/^#{1,6}\s/.test(line)) {
      result.push({ text: line.replace(/^#{1,6}\s+/, ""), tag: "b" });
    } else {
      result.push(...inlineSpans(line.replace(/^(\s*)[-*] /, "$1• ")));
    }
  }
  if (code) result.push({ text: code, tag: "pre" });
  return result;
}

function splitBoundary(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  let end = limit;
  // Do not split a UTF-16 surrogate pair (for example an emoji).
  if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end -= 1;
  for (const separator of ["\n\n", "\n", " "]) {
    const boundary = text.lastIndexOf(separator, end - separator.length);
    if (boundary >= end / 2) return boundary + separator.length;
  }
  return end;
}

/** Split before escaping or applying tags, so every page is valid Telegram HTML. */
export function formatReplyPages(text: string, pageSize = 2800, markdown = true): string[] {
  if (!Number.isInteger(pageSize) || pageSize < 2 || pageSize > 3500) {
    throw new Error("Page size must be between 2 and 3500 UTF-16 characters.");
  }
  const spans = markdown ? markdownSpans(text) : [{ text }];
  const pages: string[] = [];
  let html = "";
  let length = 0;
  const flush = (): void => {
    if (html.trim()) pages.push(html);
    html = "";
    length = 0;
  };
  for (const span of spans) {
    let remaining = span.text;
    while (remaining) {
      if (pageSize - length < 2) flush();
      const end = splitBoundary(remaining, pageSize - length);
      const chunk = remaining.slice(0, end);
      let escaped = escapeHtml(chunk);
      if (span.tag) escaped = `<${span.tag}>${escaped}</${span.tag}>`;
      if (span.href) escaped = `<a href="${escapeHtml(span.href)}">${escaped}</a>`;
      html += escaped;
      length += chunk.length;
      remaining = remaining.slice(end);
      if (remaining) flush();
    }
  }
  flush();
  return pages.length ? pages : ["…"];
}
