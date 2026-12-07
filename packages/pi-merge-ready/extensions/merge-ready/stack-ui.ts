import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { BADGE_ICON_BY_ID } from './badge-icon.js';
import { getErrorMessage } from './internal.js';
import { readMergeReadyStackSnapshot, type MergeReadyStackSnapshot } from './stack.js';
import { selectMergeReadyBadgeId } from './status.js';
import type {
  MergeReadyOpenItemDetail,
  MergeReadyPullRequest,
  MergeReadyStatus,
  MergeReadyTarget,
} from './types.js';

const FALLBACK_HEIGHT_PERCENT = 54;
// Ordinary current-only PR: heading/reason/read time, separator, six status rows
// (including lifecycle), separator and rerun = 12 body rows, plus footer and 4 padding.
const SINGLE_PR_BODY_ROWS = 12;
const MINIMUM_HEIGHT = SINGLE_PR_BODY_ROWS + 1 + 4;
const STACK_MARGIN = { top: 1, right: 1, bottom: 7, left: 1 };

// Shared with the existing command so stack rows retain the single-PR display rules.
export function formatMergeReadyStatusLines(status: MergeReadyStatus): string[] {
  const badgeId = selectMergeReadyBadgeId(status);
  const lines = [
    `${BADGE_ICON_BY_ID[badgeId]} ${status.summary}`,
    `Target: ${formatTarget(status.target)}`,
  ];

  if (status.pr) {
    lines.push(formatPullRequestIdentity(status.pr));
  }

  lines.push(`State: ${status.state}`);

  if (status.openItems.length === 0) {
    lines.push('Open items: none');
  } else {
    lines.push('Open items:');
    for (const openItem of status.openItems) {
      lines.push(`- ${openItem.summary}`);
      for (const detail of openItem.details ?? []) {
        lines.push(`  - ${formatOpenItemDetail(detail)}`);
      }
    }
  }

  return lines;
}

export async function showMergeReadyStackPopup(options: {
  ui: Pick<ExtensionContext['ui'], 'custom'>;
  controller: AbortController;
  exec: Parameters<typeof readMergeReadyStackSnapshot>[0]['exec'];
  cwd: string;
  getStatus: Parameters<typeof readMergeReadyStackSnapshot>[0]['getStatus'];
  createUrlStatusReader: Parameters<typeof readMergeReadyStackSnapshot>[0]['createUrlStatusReader'];
  readSnapshot?: typeof readMergeReadyStackSnapshot;
}): Promise<'unavailable' | void> {
  const { controller } = options;
  let factoryStarted = false;
  let closed = false;
  let finish: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    controller.signal.removeEventListener('abort', close);
    controller.abort();
    finish?.();
  };
  controller.signal.addEventListener('abort', close, { once: true });

  try {
    if (controller.signal.aborted) return;
    await options.ui.custom<void>(
      (tui, theme, keybindings, done) => {
        factoryStarted = true;
        finish = () => done(undefined);
        let snapshot: MergeReadyStackSnapshot | undefined;
        let failure: string | undefined;
        let offset = 0;
        let pageSize = 1;
        let lineCount = 1;

        // Defer reads until the synchronous factory has returned the loading component.
        void Promise.resolve()
          .then(() => {
            if (closed) return undefined;
            return (options.readSnapshot ?? readMergeReadyStackSnapshot)({
              exec: options.exec,
              cwd: options.cwd,
              getStatus: options.getStatus,
              createUrlStatusReader: options.createUrlStatusReader,
              signal: controller.signal,
            });
          })
          .then(
            (result) => {
              if (closed || !result) return;
              snapshot = result;
              tui.requestRender();
            },
            (error: unknown) => {
              if (closed) return;
              failure = `Stack membership unavailable: ${getErrorMessage(error)}`;
              tui.requestRender();
            },
          );

        return {
          render(width: number): string[] {
            const columns = Math.max(1, width);
            const sidePadding = Math.min(4, Math.floor((columns - 1) / 2));
            const innerWidth = columns - sidePadding * 2;
            const availableHeight = Math.max(
              1,
              tui.terminal.rows - STACK_MARGIN.top - STACK_MARGIN.bottom,
            );
            const isStack = snapshot?.kind === 'stack';
            const frameHeight = isStack
              ? Math.max(1, Math.min(Math.floor(tui.terminal.rows * 0.75), availableHeight - 1))
              : availableHeight;
            const contentHeight = isStack
              ? frameHeight
              : Math.max(
                  1,
                  Math.min(
                    Math.max(
                      SINGLE_PR_BODY_ROWS + 1,
                      Math.floor((tui.terminal.rows * FALLBACK_HEIGHT_PERCENT) / 100),
                    ),
                    availableHeight,
                  ),
                );
            const content = snapshot
              ? snapshotLines(snapshot)
              : [failure ?? 'Loading stack through current PR…'];
            const lines = content.flatMap((line) =>
              wrapTextWithAnsi(line, innerWidth).map((part) => truncateToWidth(part, innerWidth)),
            );
            // Trim padding before the single-PR content floor in tight terminals.
            const reservedHeight = Math.min(
              contentHeight,
              isStack
                ? SINGLE_PR_BODY_ROWS + 1
                : Math.max(SINGLE_PR_BODY_ROWS + 1, lines.length + (contentHeight >= 3 ? 1 : 0)),
            );
            const paddingRows = Math.min(4, frameHeight - reservedHeight);
            const height = Math.min(contentHeight, frameHeight - paddingRows);
            const hasFooter = height >= 3;
            pageSize = Math.max(1, height - (hasFooter ? 1 : 0));
            lineCount = lines.length;
            offset = Math.max(0, Math.min(offset, lineCount - pageSize));
            const window = lines.slice(offset, offset + pageSize);
            if (offset === 0 && window[0]) window[0] = theme.fg('accent', window[0]);
            // Blank space fixes the footer position without adding scrollable content.
            const minimumBodyHeight = Math.min(
              pageSize,
              Math.min(MINIMUM_HEIGHT, frameHeight) - paddingRows - (hasFooter ? 1 : 0),
            );
            while (window.length < minimumBodyHeight) window.push('');
            if (hasFooter) {
              window.push(
                theme.fg(
                  'dim',
                  truncateToWidth(
                    `↑↓ / PgUp PgDn scroll · Esc close · ${offset + 1}-${Math.min(lineCount, offset + pageSize)}/${lineCount}`,
                    innerWidth,
                  ),
                ),
              );
            }
            return [
              ...Array<string>(Math.ceil(paddingRows / 2)).fill(''),
              ...window.map((line) => ' '.repeat(sidePadding) + line),
              ...Array<string>(Math.floor(paddingRows / 2)).fill(''),
            ];
          },
          handleInput(data: string): void {
            if (closed) return;
            if (matchesKey(data, 'escape') || keybindings.matches(data, 'tui.select.cancel')) {
              close();
              return;
            }
            let next = offset;
            if (keybindings.matches(data, 'tui.select.up')) next -= 1;
            else if (keybindings.matches(data, 'tui.select.down')) next += 1;
            else if (keybindings.matches(data, 'tui.select.pageUp')) next -= pageSize;
            else if (keybindings.matches(data, 'tui.select.pageDown')) next += pageSize;
            else return;
            offset = Math.max(0, Math.min(next, lineCount - pageSize));
            tui.requestRender();
          },
          invalidate(): void {},
          dispose: close,
        };
      },
      {
        overlay: true,
        overlayOptions: {
          anchor: 'bottom-center',
          width: '88%',
          margin: STACK_MARGIN,
        },
      },
    );
    // Older RPC contexts expose custom(), but never invoke its factory.
    if (!factoryStarted && !controller.signal.aborted) return 'unavailable';
  } finally {
    close();
  }
}

function snapshotLines(snapshot: MergeReadyStackSnapshot): string[] {
  if (snapshot.kind === 'current') {
    return [
      'Current PR only',
      snapshot.reason,
      `Snapshot · read ${snapshot.readAt} · non-atomic`,
      '',
      ...(snapshot.status ? statusLines(snapshot.status) : []),
      '',
      'Rerun /merge-ready stack for a new snapshot.',
    ];
  }

  const rows = snapshot.rows.filter(
    (row) => row.result.kind !== 'status' || row.result.status.pr?.lifecycle !== 'merged',
  );
  const failures = rows.filter((row) => row.result.kind === 'unavailable').length;
  const lines = [
    `Stack through #${snapshot.current} · bottom first`,
    `GitHub native stack · read ${snapshot.readAt} · non-atomic snapshot`,
    ...(failures ? [`${failures} PR read(s) unavailable`] : []),
  ];
  for (const [index, row] of rows.entries()) {
    const firstUnmerged =
      index === 0 && row.result.kind === 'status' && row.result.status.pr?.number === row.number;
    lines.push(
      '',
      `#${row.number}${row.title ? ` · ${row.title}` : ''}${row.number === snapshot.current ? ' · current checkout' : ''}${firstUnmerged ? ' · first unmerged' : ''}`,
      ...(row.result.kind === 'status'
        ? statusLines(row.result.status)
        : [`Unavailable: ${row.result.reason}`]),
    );
  }
  lines.push('', 'Rerun /merge-ready stack for a new snapshot.');
  return lines;
}

function statusLines(status: MergeReadyStatus): string[] {
  return [
    ...formatMergeReadyStatusLines(status),
    ...(status.pr ? [`Lifecycle: ${status.pr.lifecycle}`] : []),
  ];
}

function formatOpenItemDetail(detail: MergeReadyOpenItemDetail): string {
  let formatted = detail.label;

  if (detail.status) {
    formatted = `${formatted} ${formatOpenItemDetailStatus(detail.status)}`;
  }

  if (detail.url) {
    formatted = `${formatted} — ${detail.url}`;
  }

  return formatted;
}

function formatOpenItemDetailStatus(
  status: NonNullable<MergeReadyOpenItemDetail['status']>,
): string {
  if (status === 'failing') {
    return '❌';
  }

  if (status === 'running') {
    return '⏳';
  }

  if (status === 'missing') {
    return '📭';
  }

  return '❔';
}

function formatTarget(target: MergeReadyTarget): string {
  if (target.mode === 'url') {
    return target.url;
  }

  const branch = target.branch ? `current branch ${target.branch}` : 'current branch';
  if (target.owner && target.repo) {
    return `${branch} (${target.owner}/${target.repo})`;
  }

  return branch;
}

function formatPullRequestIdentity(pr: MergeReadyPullRequest): string {
  if (pr.title) {
    return `PR: #${String(pr.number)} — ${pr.title}`;
  }

  return `PR: #${String(pr.number)}`;
}
