import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  rgbColor,
  type Terminal,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import type { RunTree } from './run-tree.js';

const statuses = {
  running: { mark: '◷', color: 34 },
  failed: { mark: '✕', color: 'error' },
  finished: { mark: '✓', color: 'success' },
  unknown: { mark: '?', color: 'toolOutput' },
} as const;

const baseOverlayWidth = 78;
const maxOverlayWidth = 100;
const trackingGap = 2;
const minListRows = 16;
const rowsPerYield = 1024;
const idWidth = 8;
const markWidth = Math.max(...Object.values(statuses).map(({ mark }) => visibleWidth(mark)));
const agentHeading = 'Agent';
const minAgentWidth = 17;
const branch = '↳ ';
const branchWidth = visibleWidth(branch);
const durationHeading = 'Duration';
const runLinksWidth = visibleWidth('prompt  stdout  stderr');
const darkInlay = rgbColor(25, 40, 64);
const lightInlay = rgbColor(229, 233, 240); // Nord Snow Storm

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

function center(text: string, width: number): string {
  const spare = width - visibleWidth(text);
  const left = Math.floor(spare / 2);
  return ' '.repeat(left) + text + ' '.repeat(spare - left);
}

function runName(run: RunTree['rows'][number]): string {
  return singleLine(run.agent ?? '') || 'anon';
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function runDetails(run: RunTree['rows'][number], showResumed: boolean): string[] {
  const details = [];
  if (showResumed && run.resumeRequested) details.push('Resumed');
  if (run.mode === 'detached') details.push('detached');
  return details;
}

function panelInsets(width: number) {
  const roomForFrame = width >= 24;
  const inset = width >= 54 ? '  ' : width >= 30 ? ' ' : '';
  const cols = width - 2 * (Number(roomForFrame) + inset.length);
  const cardInset = width >= 54 ? '  ' : width >= 38 ? ' ' : '';
  const cardCols = cols - 2 * cardInset.length;
  return { roomForFrame, inset, cols, cardInset, cardCols };
}

function runColumns(
  width: number,
  widths: { agent: number; duration: number; details: number; trackingUnconfirmed: boolean },
) {
  // Reserve one cell for the warning across all pages. Add spacing only if it fits.
  const afterMark = Math.max(0, width - markWidth - Number(widths.trackingUnconfirmed));
  const markGap = afterMark >= 3 ? ' ' : '';
  const cols = afterMark - markGap.length;
  const agentContent = Math.max(widths.agent, visibleWidth(agentHeading));
  const preferredAgent = Math.max(agentContent, minAgentWidth);
  // Keep the same width cutoffs for links and wider column gaps.
  const links = cols >= idWidth + Math.min(agentContent, 20) + runLinksWidth + 3;
  const gap = !links && cols >= 53 ? '   ' : ' ';
  const id = cols >= idWidth + gap.length + 3 ? idWidth : Math.min(4, cols);
  const nameRoom = cols - id - gap.length - (links ? gap.length + runLinksWidth : 0);
  // In the linked layout, shorten names first but keep room for the ancestry arrow.
  const minAgent = Math.min(agentContent, links ? 4 : 20);
  const duration = nameRoom - gap.length - widths.duration >= minAgent ? widths.duration : 0;
  let agentRoom = nameRoom - (duration ? gap.length + duration : 0);
  const detailSpace = widths.details ? gap.length + widths.details : 0;
  if (agentRoom - detailSpace >= minAgent) agentRoom -= detailSpace;
  const agent = Math.max(0, Math.min(preferredAgent, agentRoom));
  const warningGap = widths.trackingUnconfirmed ? trackingGap : 0;
  const spareWidth = Math.max(0, agentRoom - agent - warningGap);
  return { width, markGap, gap, agent, id, duration, links, spareWidth };
}

function renderColumns(
  { markGap, gap, agent, id, duration }: ReturnType<typeof runColumns>,
  label: string,
  runId: string,
  elapsed: string,
): string {
  return (
    pad(label, markWidth + markGap.length + agent) +
    (agent ? gap : '') +
    pad(runId, id) +
    (duration ? gap + center(elapsed, duration) : '')
  );
}

function renderRun(
  run: RunTree['rows'][number],
  theme: Theme,
  columns: ReturnType<typeof runColumns>,
  runLinks: (runId: string) => string,
  showResumed: boolean,
): string {
  if (run.trackingUnconfirmed && columns.width <= markWidth) return theme.fg('warning', '!');
  const { mark, color } = statuses[run.status];
  // Match the wait card's blue clock. Reset only the foreground inside the card.
  const indicator =
    typeof color === 'number' ? `\x1b[${color}m${mark}\x1b[39m` : theme.fg(color, mark);
  const name = runName(run);
  // Leave room for a wide grapheme and an ellipsis before adding depth spacing.
  const nameReserve = visibleWidth(fit(name, 3));
  const maxIndentLevels = Math.max(0, Math.floor((columns.agent - branchWidth - nameReserve) / 2));
  const prefix =
    run.depth && columns.agent > branchWidth
      ? '  '.repeat(Math.min(run.depth, maxIndentLevels)) + branch
      : '';
  const nameWidth = columns.agent - visibleWidth(prefix);
  // Clip plain text before coloring so truncation cannot reset the card background.
  const shownName = nameWidth > 0 ? fit(name, nameWidth) : '';
  const id = fit(singleLine(run.runId).slice(0, idWidth), columns.id, '');
  const elapsed = run.durationMs === undefined ? '-' : formatDuration(run.durationMs);
  const label =
    theme.fg('muted', prefix) +
    pad(indicator, markWidth) +
    columns.markGap +
    theme.fg('text', shownName);
  let line = renderColumns(columns, label, theme.fg('muted', id), theme.fg('toolOutput', elapsed));
  if (columns.links) line += columns.gap + theme.fg('muted', runLinks(run.runId));
  if (run.trackingUnconfirmed) {
    const gap = Math.min(trackingGap, columns.width - visibleWidth(line) - 1);
    line += ' '.repeat(gap) + theme.fg('warning', '!');
  }
  let gap = columns.gap;
  for (const detail of runDetails(run, showResumed)) {
    const suffix = gap + detail;
    if (visibleWidth(line + suffix) > columns.width) break;
    line += theme.fg('toolOutput', suffix);
    gap = ' ';
  }
  return line;
}

export function registerRunsCommand(
  pi: ExtensionAPI,
  readTree: (launcherSessionId: string) => Promise<RunTree>,
  runLinks: (runId: string) => string,
) {
  let closePanel: (() => void) | undefined;
  let reading: Promise<RunTree> | undefined;
  pi.on('session_shutdown', () => closePanel?.());

  pi.registerCommand('proc', {
    description: 'Show runs for this conversation: /proc ls or /proc ps',
    getArgumentCompletions: (prefix) => {
      const matches = ['ls', 'ps'].filter((command) => command.startsWith(prefix));
      return matches.length ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui' || closePanel) return;
      const command = args.trim();
      const liveOnly = command === 'ps';
      const showResumed = command === 'ls';
      const launcherSessionId =
        liveOnly || showResumed ? ctx.sessionManager.getSessionId() : undefined;
      let closed = false;
      let preferredWidth = baseOverlayWidth;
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
            let readError: string | undefined;
            let summary = '';
            let widths = { agent: 0, duration: 0, details: 0, trackingUnconfirmed: false };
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
              } catch (error) {
                if (!closed) {
                  tree = undefined;
                  summary = '';
                  preferredWidth = baseOverlayWidth;
                  readError = `Cannot read ledger: ${singleLine(error instanceof Error ? error.message : String(error))}`;
                  tui.requestRender();
                  schedule(1000);
                }
                return;
              } finally {
                reading = undefined;
              }
              if (closed) return;
              const liveBranchRows = liveOnly ? new Set<number>() : undefined;
              if (liveBranchRows) {
                // In reverse preorder, keep each running row and then its parents,
                // skipping siblings that are deeper than the next parent we need.
                let parentDepth = -1;
                for (let i = snapshot.rows.length - 1; i >= 0; i--) {
                  if ((snapshot.rows.length - i) % rowsPerYield === 0) {
                    await setImmediate();
                    if (closed) return;
                  }
                  const row = snapshot.rows[i]!;
                  if (row.status !== 'running' && row.depth !== parentDepth) continue;
                  liveBranchRows.add(i);
                  parentDepth = row.depth - 1;
                }
              }
              const shownRows: RunTree['rows'] | undefined = liveOnly ? [] : undefined;
              const counts = { running: 0, failed: 0, finished: 0, unknown: 0 };
              const nextWidths = { agent: 0, duration: 0, details: 0, trackingUnconfirmed: false };
              // Count and size all shown runs once, so scrolling cannot shift columns.
              for (const [i, row] of snapshot.rows.entries()) {
                if (i > 0 && i % rowsPerYield === 0) {
                  await setImmediate();
                  if (closed) return;
                }
                if (liveBranchRows && !liveBranchRows.has(i)) continue;
                shownRows?.push(row);
                if (row.trackingUnconfirmed) nextWidths.trackingUnconfirmed = true;
                counts[row.status]++;
                const details = runDetails(row, showResumed).join(' ');
                nextWidths.details = Math.max(nextWidths.details, visibleWidth(details));
                if (nextWidths.agent < maxOverlayWidth) {
                  const indentWidth = row.depth ? 2 * row.depth + branchWidth : 0;
                  const nameWidth = visibleWidth(fit(runName(row), maxOverlayWidth));
                  nextWidths.agent = Math.min(
                    maxOverlayWidth,
                    Math.max(nextWidths.agent, indentWidth + nameWidth),
                  );
                }
                if (row.durationMs !== undefined) {
                  nextWidths.duration = Math.max(
                    nextWidths.duration,
                    visibleWidth(durationHeading),
                    visibleWidth(formatDuration(row.durationMs)),
                  );
                }
              }
              widths = nextWidths;
              const { spareWidth } = runColumns(panelInsets(maxOverlayWidth).cardCols, widths);
              preferredWidth = Math.max(baseOverlayWidth, maxOverlayWidth - spareWidth);
              summary = Object.entries(counts)
                .filter(([, count]) => count > 0)
                .map(([status, count]) => `${count} ${status}`)
                .join(' · ');
              tree = shownRows ? { rows: shownRows, partial: snapshot.partial } : snapshot;
              readError = undefined;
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
                const { roomForFrame, inset, cols, cardInset, cardCols } = panelInsets(width);
                const rows = tree?.rows ?? [];
                const usage = launcherSessionId === undefined;
                const title = usage ? 'Usage: /proc ls | /proc ps' : 'Pi process ledger';
                const partialInBody = tree?.partial && !rows.length && !liveOnly;
                const cardHeader: string[] = [];
                if (!usage) {
                  const label = theme.style(fit('Current session', cardCols), {
                    fg: 'muted',
                    bold: true,
                  });
                  const inlineSummary = summary && visibleWidth(label + '  ' + summary) <= cardCols;
                  cardHeader.push(
                    inlineSummary
                      ? pad(label, cardCols - visibleWidth(summary)) + theme.fg('text', summary)
                      : label,
                  );
                  if (tree?.partial && !partialInBody) {
                    for (const warning of wrapTextWithAnsi('Partial results', cardCols)) {
                      cardHeader.push(theme.fg('warning', warning));
                    }
                  }
                  if (summary && !inlineSummary) {
                    for (const count of wrapTextWithAnsi(summary, cardCols)) {
                      cardHeader.push(
                        ' '.repeat(cardCols - visibleWidth(count)) + theme.fg('text', count),
                      );
                    }
                  }
                }

                const emptyMessage = liveOnly
                  ? 'No verified running runs'
                  : 'No tracked launches for this conversation';
                const message =
                  usage || rows.length
                    ? ''
                    : (readError ??
                      (!tree ? 'Reading runs…' : partialInBody ? 'Partial results' : emptyMessage));
                const messages = message ? wrapTextWithAnsi(message, cardCols) : [];
                const bodyLength = rows.length + messages.length;
                const terminalRows = tui.terminal.rows;
                const height = Math.max(1, terminalRows - 2);
                const showFooter = height > 1 && cols >= 3;
                const bodySpace = height - Number(showFooter) - 1 - cardHeader.length;
                // Drop spacing, then the frame, before taking rows from a small viewport.
                const framed = roomForFrame && bodySpace - 2 >= Math.min(bodyLength, 3);
                const columns = runColumns(cardCols, widths);
                const runSpace = bodySpace - (framed ? 2 : 0);
                // Keep headings only if there's room for all runs or at least six underneath.
                const showHeadings =
                  rows.length > 0 &&
                  columns.id === idWidth &&
                  columns.agent >= visibleWidth(agentHeading) &&
                  runSpace > Math.min(rows.length, 6);
                if (showHeadings) {
                  const headings = renderColumns(
                    columns,
                    ' '.repeat(markWidth + columns.markGap.length) + agentHeading,
                    center('Run ID', columns.id),
                    durationHeading,
                  );
                  cardHeader.push(theme.fg('dim', headings));
                }
                const listSpace = runSpace - Number(showHeadings);
                const listPadding =
                  tree && listSpace >= minListRows ? Math.max(0, minListRows - bodyLength) : 0;
                const spare =
                  listSpace - Math.min(rows.length, minListRows) - messages.length - listPadding;
                const cardPadding = framed && rows.length > 0 && spare >= 1;
                const bottomGap = cardPadding && spare >= 2;
                const viewport =
                  height -
                  Number(showFooter) -
                  (framed ? 2 : 0) -
                  Number(cardPadding) -
                  Number(bottomGap);
                const edge = framed ? theme.fg('border', '│') : roomForFrame ? ' ' : '';
                const line = (content: string) => edge + inset + pad(content, cols) + inset + edge;
                const bg = theme.appearance === 'light' ? lightInlay : darkInlay;
                const card = (content: string) =>
                  line(theme.style(cardInset + pad(content, cardCols) + cardInset, { bg }));
                const header = [
                  line(theme.style(fit(title, cols), { fg: 'accent', bold: true })),
                  ...cardHeader.map(card),
                ];
                // Cap growth at 60% including the chrome, without shrinking the normal viewport.
                const chromeHeight = height - viewport + header.length;
                const runLimit = Math.max(
                  minListRows,
                  Math.floor(terminalRows * 0.6) - chromeHeight,
                );
                // On very short terminals, let the header scroll too so every row is reachable.
                const lines = header.length < viewport ? header.splice(0) : [];
                const space = viewport - lines.length;
                const total = header.length + bodyLength;
                // When the header scrolls too, count it separately from the run limit.
                const capRuns = rows.length > runLimit;
                lastOffset = Math.max(0, total - space, capRuns ? total - runLimit : 0);
                offset = Math.min(offset, lastOffset);
                pageSize = capRuns
                  ? Math.min(space, Math.max(0, header.length - offset) + runLimit)
                  : space;
                const pageEnd = Math.min(total, offset + pageSize);
                let showTrackingLegend = false;
                for (let i = offset; i < pageEnd; i++) {
                  const index = i - header.length;
                  const row = rows[index];
                  if (index < 0) lines.push(header[i]!);
                  else if (row) {
                    if (row.trackingUnconfirmed) showTrackingLegend = true;
                    lines.push(card(renderRun(row, theme, columns, runLinks, showResumed)));
                  } else
                    lines.push(
                      card(
                        theme.fg(
                          readError ? 'error' : partialInBody ? 'warning' : 'muted',
                          messages[index]!,
                        ),
                      ),
                    );
                }
                // Pad only the rendered list, not the content that can be scrolled.
                for (let i = 0; i < listPadding; i++) lines.push(card(''));
                if (cardPadding) lines.push(card(''));
                if (bottomGap) lines.push(line(''));
                if (showFooter) {
                  const hints = lastOffset
                    ? ['Esc close · ↑↓ scroll · PgUp/PgDn', 'Esc · ↑↓ · PgUp/PgDn', 'Esc · ↑↓']
                    : ['Esc close'];
                  const firstRun = Math.max(0, offset - header.length);
                  const afterLastRun = Math.min(rows.length, pageEnd - header.length);
                  const range =
                    lastOffset && firstRun < afterLastRun
                      ? `${firstRun + 1}–${afterLastRun} of ${rows.length}`
                      : '';
                  const legend = showTrackingLegend
                    ? ['! Child tracking unconfirmed', '! Tracking unconfirmed', '! Tracking'].find(
                        (label) => visibleWidth(label) + 5 <= cols, // Leave room for 'Esc  '.
                      )
                    : undefined;
                  const footerSpace = legend ? cols - visibleWidth(legend) - 2 : cols;
                  const helpSpace = footerSpace - visibleWidth(range);
                  const helpWithRange = range
                    ? hints.find((hint) => visibleWidth(hint) + 2 <= helpSpace)
                    : undefined;
                  const footer = helpWithRange
                    ? pad(helpWithRange, helpSpace) + range
                    : (hints.find((hint) => visibleWidth(hint) <= footerSpace) ?? 'Esc');
                  lines.push(
                    line(
                      legend
                        ? theme.fg('dim', pad(footer, cols - visibleWidth(legend))) +
                            theme.fg('warning', legend)
                        : theme.fg('dim', footer),
                    ),
                  );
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
              get width() {
                return preferredWidth;
              },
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
