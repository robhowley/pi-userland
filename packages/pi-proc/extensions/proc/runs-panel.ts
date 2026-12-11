import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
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

function fit(text: string, width: number): string {
  return stripVTControlCharacters(truncateToWidth(text, width));
}

function shortId(runId: string, width: number): string {
  return singleLine(runId).slice(0, width < 22 ? 4 : 8);
}

function renderRun(run: RunTree['rows'][number], width: number, theme: Theme): string {
  const { label, mark, color } = statuses[run.status];
  const markWidth = visibleWidth(mark);
  if (width < markWidth) return '';
  // Match the wait card's blue clock. Reset only the foreground inside the card.
  const indicator =
    typeof color === 'number' ? `\x1b[${color}m${mark}\x1b[39m` : theme.fg(color, mark);
  const cols = width - markWidth - 2;
  if (cols <= 0) return indicator;

  const id = shortId(run.runId, cols);
  const status = ` · ${label}`;
  const exit =
    run.status === 'failed' && typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : '';
  const detached = run.mode === 'detached' ? ' · detached' : '';
  const info = status + exit + detached;
  const maxDepth = Math.max(0, Math.floor((cols - visibleWidth(id + status) - 2) / 2));
  const indent = run.depth === 0 ? '' : `${'  '.repeat(Math.min(run.depth, maxDepth))}↳ `;
  const name = singleLine(run.agent ?? (run.depth === 0 ? 'Run' : ''));
  const nameWidth = cols - visibleWidth(indent + id + info) - 1;
  // Clip plain text before coloring so truncation cannot reset the card background.
  const identity = fit(
    `${indent}${name && nameWidth >= 2 ? `${fit(name, nameWidth)} ` : ''}${id}`,
    cols,
  );
  const metadata = fit(info, cols - visibleWidth(identity));
  return `${indicator}  ${theme.fg('text', identity)}${theme.fg('toolOutput', metadata)}`;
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      const dispose = () => {
        closed = true;
        clearTimeout(timer);
      };

      try {
        await ctx.ui.custom<void>(
          (tui, theme, _kb, done) => {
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
                const padding = width >= 24 ? ' ' : '';
                const cols = width - 2 * padding.length;
                const rows = tree?.rows ?? [];
                const title =
                  launcherSessionId === undefined ? 'Usage: /proc ls' : 'Pi process ledger';
                const header = [theme.fg('toolTitle', fit(title, cols))];
                const addOutput = (text: string) =>
                  header.push(
                    ...wrapTextWithAnsi(text, cols).map((line) =>
                      theme.fg('toolOutput', fit(line, cols)),
                    ),
                  );
                if (summary) addOutput(`Runs: ${summary}`);
                if (launcherSessionId !== undefined && !tree) addOutput('Reading runs…');
                if (tree) {
                  if (tree.partial) header.push(theme.fg('warning', fit('Partial results', cols)));
                  else if (!rows.length) addOutput('No tracked launches for this conversation');
                }

                const height = Math.max(1, Math.min(18, tui.terminal.rows - 2));
                const bodyHeight = height - Number(height > 1);
                // Keep the header in view unless the terminal is too short to show it and a row.
                const pinned = header.length < bodyHeight ? header.splice(0) : [];
                pageSize = bodyHeight - pinned.length;
                const total = header.length + rows.length;
                lastOffset = Math.max(0, total - pageSize);
                offset = Math.min(offset, lastOffset);
                const lines = [...pinned];
                for (let i = offset; i < Math.min(total, offset + pageSize); i++) {
                  const row = rows[i - header.length];
                  lines.push(row ? renderRun(row, cols, theme) : header[i]!);
                }
                if (height > 1) {
                  const help = lastOffset ? 'Esc close · ↑↓ scroll · PgUp/PgDn' : 'Esc close';
                  lines.push(theme.fg('toolOutput', fit(help, cols)));
                }
                return lines.map((line) =>
                  theme.bg(
                    'toolPendingBg',
                    padding + line + ' '.repeat(width - padding.length - visibleWidth(line)),
                  ),
                );
              },
            };
          },
          { overlay: true, overlayOptions: { width: 76 } },
        );
      } finally {
        dispose();
        closePanel = undefined;
      }
    },
  });
}
