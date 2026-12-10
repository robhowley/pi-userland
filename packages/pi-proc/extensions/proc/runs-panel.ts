import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import type { RunTree, RunTreeRun } from './run-tree.js';

const statusLabels = {
  running: 'Running',
  failed: 'Failed',
  finished: 'Finished',
  unknown: 'Unknown',
} satisfies Record<RunTreeRun['status'], string>;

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

function runLabel(run: RunTreeRun, width: number, depth?: number): string {
  const status = `${shortId(run.runId, width)} · ${statusLabels[run.status]}`;
  const exit =
    run.status === 'failed' && typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : '';
  const detached = run.mode === 'detached' ? ' · detached' : '';
  const info = status + exit + detached;
  const maxDepth = Math.max(0, Math.floor((width - visibleWidth(status) - 2) / 2));
  const indent = depth === undefined ? '' : `${'  '.repeat(Math.min(depth, maxDepth))}↳ `;
  const name = singleLine(run.agent ?? (depth === undefined ? 'Run' : ''));
  const nameWidth = width - visibleWidth(indent + info) - 1;
  return fit(`${indent}${name && nameWidth >= 2 ? `${fit(name, nameWidth)} ` : ''}${info}`, width);
}

export function registerRunsCommand(
  pi: ExtensionAPI,
  readTree: (runId: string) => Promise<RunTree>,
) {
  let closePanel: (() => void) | undefined;
  let reading: Promise<RunTree> | undefined;
  pi.on('session_shutdown', () => closePanel?.());

  pi.registerCommand('runs', {
    description: 'Show tracked descendants of a pi-proc run: /runs <run-id>',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui' || closePanel) return;
      const runId = args.trim();
      const validArgs = runId.length > 0 && !/\s/.test(runId);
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
              if (closed) return;
              let snapshot: RunTree;
              try {
                reading = readTree(runId);
                snapshot = await reading;
              } catch {
                snapshot = { rows: [], partial: true, trackingAvailable: false };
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
            if (validArgs) schedule(0);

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
                const lookup = tree ? (tree.partial ? ' · unavailable' : ' · not found') : '';
                const rootLabel = tree?.root
                  ? runLabel(tree.root, cols)
                  : `Run ${shortId(runId, cols)}${lookup}`;
                const title = validArgs ? rootLabel : 'Usage: /runs <run-id>';
                const header = [theme.fg('accent', fit(title, cols))];
                if (summary) {
                  header.push(
                    ...wrapTextWithAnsi(`Workers: ${summary}`, cols).map((line) =>
                      theme.fg('muted', fit(line, cols)),
                    ),
                  );
                }
                if (validArgs && !tree) header.push(theme.fg('muted', fit('Reading runs…', cols)));
                if (tree) {
                  if (tree.partial) header.push(theme.fg('warning', fit('Partial results', cols)));
                  if (tree.root && !tree.trackingAvailable)
                    header.push(theme.fg('muted', fit('Descendant tracking unavailable', cols)));
                  else if (tree.root && !tree.partial && !rows.length)
                    header.push(theme.fg('muted', fit('No tracked descendants', cols)));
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
                  lines.push(row ? runLabel(row, cols, row.depth) : header[i]!);
                }
                if (height > 1) {
                  const help = lastOffset ? 'Esc close · ↑↓ scroll · PgUp/PgDn' : 'Esc close';
                  lines.push(theme.fg('muted', fit(help, cols)));
                }
                return lines.map((line) =>
                  theme.bg(
                    'selectedBg',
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
