import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  type Terminal,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import type { RunTree } from './run-tree.js';

const statuses = {
  running: { label: 'Running', mark: '◷', color: 34 },
  failed: { label: 'Failed', mark: '✕', color: 'error' },
  finished: { label: 'Finished', mark: '✓', color: 'success' },
  unknown: { label: 'Unknown', mark: '?', color: 'toolOutput' },
} as const;

function singleLine(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
}

function fit(text: string, width: number, ellipsis = '…'): string {
  return stripVTControlCharacters(truncateToWidth(text, width, ellipsis));
}

function pad(text: string, width: number): string {
  return text + ' '.repeat(width - visibleWidth(text));
}

function renderRun(run: RunTree['rows'][number], width: number, theme: Theme): string {
  const { label, mark, color } = statuses[run.status];
  const markWidth = visibleWidth(mark);
  if (width < markWidth) return '';
  // Match the wait card's blue clock. Reset only the foreground inside the card.
  const indicator =
    typeof color === 'number' ? `\x1b[${color}m${mark}\x1b[39m` : theme.fg(color, mark);
  const afterMark = width - markWidth;
  const markGap = afterMark >= 12 ? '  ' : afterMark >= 3 ? ' ' : '';
  const cols = afterMark - markGap.length;
  const gap = cols >= 52 ? '   ' : ' ';

  const id = singleLine(run.runId).slice(0, cols < 22 ? 4 : 8);
  const exit =
    run.status === 'failed' && typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : '';
  const detached = run.mode === 'detached' ? ' · detached' : '';
  const info = label + exit + detached;
  const name = singleLine(run.agent ?? (run.depth === 0 ? 'Run' : ''));
  const arrow = run.depth ? '↳ ' : '';
  const free = cols - visibleWidth(arrow + id + gap + info);
  // Leave room for a wide grapheme and an ellipsis before adding depth spacing.
  const maxDepth = Math.max(0, Math.floor((free - (name ? gap.length + 3 : 0)) / 2));
  const indent = fit('  '.repeat(Math.min(run.depth, maxDepth)) + arrow, cols, '');
  const nameWidth = cols - visibleWidth(indent + id + gap + info) - gap.length;
  // Clip plain text before coloring so truncation cannot reset the card background.
  const shownName = name && nameWidth >= 2 ? fit(name, nameWidth) + gap : '';
  const shownId = fit(id, cols - visibleWidth(indent + shownName), '');
  const metadata = fit(info, cols - visibleWidth(indent + shownName + shownId + gap));
  return (
    indicator +
    markGap +
    theme.fg('muted', indent) +
    theme.fg('text', shownName) +
    theme.fg('muted', shownId) +
    (metadata ? gap + theme.fg('toolOutput', metadata) : '')
  );
}

export function registerRunsCommand(
  pi: ExtensionAPI,
  readTree: (launcherSessionId: string) => Promise<RunTree>,
) {
  let closePanel: (() => void) | undefined;
  let reading: Promise<RunTree> | undefined;
  pi.on('session_shutdown', () => closePanel?.());

  pi.registerCommand('proc', {
    description: 'Show runs for this conversation: /proc ls',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui' || closePanel) return;
      const launcherSessionId =
        args.trim() === 'ls' ? ctx.sessionManager.getSessionId() : undefined;
      let closed = false;
      let terminal: Terminal | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const dispose = () => {
        closed = true;
        clearTimeout(timer);
      };

      try {
        await ctx.ui.custom<void>(
          (tui, theme, _kb, done) => {
            terminal = tui.terminal;
            let tree: RunTree | undefined;
            let summary = '';
            let offset = 0;
            let pageSize = 1;
            let lastOffset = 0;
            const close = () => {
              if (closed) return;
              dispose();
              done();
            };
            closePanel = close;
            const schedule = (delay: number) => {
              timer = setTimeout(() => void refresh().catch(close), delay);
            };
            const refresh = async () => {
              // Closing leaves any outstanding read alone. A reopened panel waits for it,
              // then reads a fresh snapshot rather than displaying the old one's result.
              while (reading && !closed) await reading.catch(() => undefined);
              if (closed || launcherSessionId === undefined) return;
              let snapshot: RunTree;
              try {
                reading = readTree(launcherSessionId);
                snapshot = await reading;
              } catch {
                snapshot = { rows: [], partial: true };
              } finally {
                reading = undefined;
              }
              if (closed) return;
              const counts = { running: 0, failed: 0, finished: 0, unknown: 0 };
              // Count once per refresh, not on every keypress for a wide tree.
              for (const [i, row] of snapshot.rows.entries()) {
                if (i > 0 && i % 1024 === 0) {
                  await setImmediate();
                  if (closed) return;
                }
                counts[row.status]++;
              }
              summary = Object.entries(counts)
                .filter(([, count]) => count > 0)
                .map(([status, count]) => `${count} ${status}`)
                .join(' · ');
              tree = snapshot;
              tui.requestRender();
              schedule(1000);
            };
            if (launcherSessionId !== undefined) schedule(0);

            return {
              invalidate() {},
              dispose,
              handleInput(data: string) {
                if (closed) return;
                if (matchesKey(data, 'escape')) {
                  close();
                  return;
                }
                let step: number;
                if (matchesKey(data, 'down')) step = 1;
                else if (matchesKey(data, 'up')) step = -1;
                else if (matchesKey(data, 'pageDown')) step = pageSize;
                else if (matchesKey(data, 'pageUp')) step = -pageSize;
                else return;
                offset = Math.min(lastOffset, Math.max(0, offset + step));
                tui.requestRender();
              },
              render(width: number) {
                if (width <= 0) return [];
                const roomForFrame = width >= 24;
                const inset = width >= 54 ? '  ' : width >= 30 ? ' ' : '';
                const cols = width - 2 * (Number(roomForFrame) + inset.length);
                const cardInset = width >= 54 ? '  ' : width >= 38 ? ' ' : '';
                const cardCols = cols - 2 * cardInset.length;
                const rows = tree?.rows ?? [];
                const usage = launcherSessionId === undefined;
                const title = usage ? 'Usage: /proc ls' : 'Pi process ledger';
                const header = [theme.style(fit(title, cols), { fg: 'accent', bold: true })];
                if (!usage) {
                  const scope = 'This conversation';
                  const label = theme.fg('muted', fit(scope, cols));
                  if (summary && visibleWidth(scope + '  ' + summary) <= cols) {
                    header.push(
                      pad(label, cols - visibleWidth(summary)) + theme.fg('text', summary),
                    );
                  } else {
                    header.push(label);
                    for (const line of summary ? wrapTextWithAnsi(summary, cols) : []) {
                      header.push(' '.repeat(cols - visibleWidth(line)) + theme.fg('text', line));
                    }
                  }
                }
                if (tree?.partial && rows.length) {
                  for (const line of wrapTextWithAnsi('Partial results', cols)) {
                    header.push(theme.fg('warning', line));
                  }
                }

                const message =
                  usage || rows.length
                    ? ''
                    : !tree
                      ? 'Reading runs…'
                      : tree.partial
                        ? 'Partial results'
                        : 'No tracked launches for this conversation';
                const messages = message ? wrapTextWithAnsi(message, cardCols) : [];
                const bodyLength = rows.length + messages.length;
                const height = Math.max(1, Math.min(18, tui.terminal.rows - 2));
                const showFooter = height > 1 && cols >= 3;
                const bodySpace = height - Number(showFooter) - header.length;
                // Drop spacing, then the frame, before taking rows from a small viewport.
                const framed = roomForFrame && bodySpace - 2 >= Math.min(bodyLength, 3);
                const spare = bodySpace - 2 - bodyLength;
                const cardPadding = framed && rows.length > 0 && spare >= 2;
                const gap = cardPadding && spare >= 4;
                const viewport =
                  height -
                  Number(showFooter) -
                  (framed ? 2 : 0) -
                  (cardPadding ? 2 : 0) -
                  (gap ? 2 : 0);
                // On very short terminals, let the header scroll too so every row is reachable.
                const pinned = header.length < viewport ? header.splice(0) : [];
                pageSize = viewport - pinned.length;
                const total = header.length + bodyLength;
                lastOffset = Math.max(0, total - pageSize);
                offset = Math.min(offset, lastOffset);

                const edge = framed ? theme.fg('border', '│') : roomForFrame ? ' ' : '';
                const line = (content: string) => edge + inset + pad(content, cols) + inset + edge;
                const card = (content: string) =>
                  line(theme.bg('toolPendingBg', cardInset + pad(content, cardCols) + cardInset));
                const lines = pinned.map(line);
                if (gap) lines.push(line(''));
                if (cardPadding) lines.push(card(''));
                for (let i = offset; i < Math.min(total, offset + pageSize); i++) {
                  const index = i - header.length;
                  const row = rows[index];
                  if (index < 0) lines.push(line(header[i]!));
                  else if (row) lines.push(card(renderRun(row, cardCols, theme)));
                  else
                    lines.push(
                      card(theme.fg(tree?.partial ? 'warning' : 'muted', messages[index]!)),
                    );
                }
                if (cardPadding) lines.push(card(''));
                if (gap) lines.push(line(''));
                if (showFooter) {
                  const hints = lastOffset
                    ? ['Esc close · ↑↓ scroll · PgUp/PgDn', 'Esc · ↑↓ · PgUp/PgDn', 'Esc · ↑↓']
                    : ['Esc close'];
                  const help = hints.find((hint) => visibleWidth(hint) <= cols) ?? 'Esc';
                  lines.push(line(theme.fg('dim', help)));
                }
                if (!framed) return lines;
                const rule = '─'.repeat(width - 2);
                return [theme.fg('border', `╭${rule}╮`), ...lines, theme.fg('border', `╰${rule}╯`)];
              },
            };
          },
          {
            overlay: true,
            overlayOptions: {
              width: 78,
              margin: {
                // With a single row or column, a leading margin would hide the panel.
                get top() {
                  return Number((terminal?.rows ?? 0) >= 3);
                },
                get left() {
                  return Number((terminal?.columns ?? 0) >= 3);
                },
                bottom: 1,
                right: 1,
              },
            },
          },
        );
      } finally {
        dispose();
        closePanel = undefined;
      }
    },
  });
}
