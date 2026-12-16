import { stripVTControlCharacters } from 'node:util';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { Text, stripTerminalSequences, truncateToWidth } from '@earendil-works/pi-tui';

export type Row = Record<string, unknown>;
const separator = ' · ';
export const summaryLine = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(separator);
export const maxPreviewChars = 2048;
const maxPreviewLines = 24;
const previewOmission = 'Display preview shortened; remaining result text omitted.';

export function row(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}

export function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(row).filter((item) => item !== undefined) : [];
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parse(text: string): Row | undefined {
  try {
    return row(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function json(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return undefined;
  }
}

export function safe(text: string): string {
  return stripVTControlCharacters(stripTerminalSequences(text))
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '   ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) => (char === '\n' ? char : ''))
    .replace(/\p{Cs}/gu, '�');
}

export function inline(text: string): string {
  return safe(text).replace(/\s+/gu, ' ').trim();
}

export function prefixAtCodePoint(text: string, limit: number): string {
  return text.slice(0, (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit);
}

export function resultText(content: unknown, limit: number) {
  const parts: string[] = [];
  let length = 0;
  if (Array.isArray(content))
    for (const block of content) {
      const item = row(block);
      const text = item?.['type'] === 'text' ? string(item['text']) : undefined;
      if (text === undefined) continue;
      if (parts.length) length++; // Separator between recorded text blocks.
      const remaining = limit - length;
      if (text.length > remaining) {
        if (remaining >= 0) parts.push(prefixAtCodePoint(text, remaining));
        return { text: parts.join('\n'), truncated: true };
      }
      parts.push(text);
      length += text.length;
    }
  return { text: parts.join('\n'), truncated: false };
}

export function literalPreview({ text, truncated }: ReturnType<typeof resultText>) {
  const prefix = prefixAtCodePoint(text, maxPreviewChars);
  const lines = safe(prefix).split('\n', maxPreviewLines + 1);
  const omitted = truncated || prefix.length < text.length || lines.length > maxPreviewLines;
  return [lines.slice(0, maxPreviewLines).join('\n'), omitted ? previewOmission : ''] as const;
}

export function clip(text: string, width: number): string {
  // truncateToWidth can append a VT reset. Strip it before applying the host theme.
  return stripVTControlCharacters(truncateToWidth(text, width, '…'));
}

export function oneLine(layout: (width: number) => string, style: (line: string) => string) {
  return {
    render: (width: number) => (width > 0 ? [style(clip(layout(width), width))] : []),
    invalidate() {},
  };
}

export function expandedText(sections: string[], theme: Theme, error = false) {
  const text = new Text(safe(sections.filter(Boolean).join('\n\n')), 0, 0);
  return {
    render: (width: number) =>
      width > 0
        ? text
            .render(width)
            .map((line) => theme.fg(error ? 'error' : 'toolOutput', clip(line, width)))
        : [],
    invalidate: () => text.invalidate(),
  };
}

export function expandHint(keyText: string | undefined) {
  // The host reflects remaps and returns empty for disabled bindings and exports.
  const key = inline(keyText ?? '');
  return key ? `${key.replace(/(^|[+/])[a-z]/g, (part) => part.toUpperCase())} to expand` : '';
}

export function argsSection(args: unknown, maxChars?: number): string {
  let content: string | undefined;
  if (maxChars === undefined) content = json(args);
  else {
    // Limit traversal before building pretty-printed text from replayed arguments.
    let remaining = maxChars;
    const depths = new WeakMap<object, number>();
    try {
      content = JSON.stringify(
        args,
        function (this: object, key, value: unknown) {
          const depth = (depths.get(this) ?? 0) + 1;
          remaining -= key.length + depth * 2 + 8 + (string(value)?.length ?? 0);
          if (remaining < 0 || depth > 16) throw new Error('Argument display budget exceeded');
          if (value && typeof value === 'object') depths.set(value, depth);
          return value;
        },
        2,
      );
      if ((content?.length ?? 0) > maxChars) content = undefined;
    } catch {
      content = undefined;
    }
    if (args !== undefined && content === undefined)
      return 'Arguments\nArgument preview omitted (oversized or invalid).';
  }
  // JSON already escapes C0 controls in values. Escape the remaining unsafe characters
  // without changing the arguments shown or their pretty-print line breaks.
  const escaped = content?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === '\n' ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return escaped === undefined ? '' : `Arguments\n${escaped}`;
}
