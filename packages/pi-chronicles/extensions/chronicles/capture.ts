import { realpathSync, watch, type FSWatcher } from 'node:fs';
import { dirname, basename, delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { expandPath, type RpcClient } from './native.js';
import { DaemonClient } from './daemon-client.js';
import { loadArchivePaths } from './options.js';

const MAX_SCAN_ROOTS = 64; // Native cap per request.
const SCAN_DETAIL_LIMIT = 100;
type HistoryPolicy = { agentDir: string; cwd: string; projectTrusted: boolean };

export interface RuntimeOptions {
  indexDir: string;
  sessionRoots: string[];
  binary?: string;
  clientFactory?: () => RpcClient;
  onError?: (message: string) => void;
  /** Pi supplies a fresh policy before every write. Standalone fixture/manual clients have no Pi context. */
  historyPolicy?: () => HistoryPolicy;
}

export interface FlushResult {
  issues: string[];
  currentSessionSyncPending?: true;
}

export function runtimeOptions(): RuntimeOptions {
  const agentDir = expandPath(getAgentDir());
  const profile = loadArchivePaths(agentDir);
  const envRoots = process.env['PI_CHRONICLES_SESSION_ROOTS'];
  const additionalRoots =
    envRoots === undefined
      ? profile.sessionRoots
      : envRoots.split(delimiter).filter(Boolean).map(expandPath);
  return {
    indexDir: expandPath(
      process.env['PI_CHRONICLES_DIR'] || profile.indexDir || join(homedir(), '.pi', 'chronicles'),
    ),
    sessionRoots: [...new Set([join(agentDir, 'sessions'), ...additionalRoots])],
  };
}

interface SourceReport {
  status?: string;
  sourcePath?: string;
  error?: string;
  warning?: string;
  reason?: string;
  pendingBytes?: number;
}
const SCAN_COUNTS = [
  'scanned',
  'added',
  'indexed',
  'unchanged',
  'excluded',
  'deferred',
  'errors',
  'malformed',
] as const;
interface ScanReport extends Partial<Record<(typeof SCAN_COUNTS)[number], number>> {
  missingRoots?: string[];
  sources?: SourceReport[];
  busy?: boolean;
  detailsLimitedTo?: number;
}
interface LiveReport {
  path: string;
  source: SourceReport | undefined;
  added: number;
  issue: string | undefined;
  warning: string | undefined;
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function firstSourceError(scan?: ScanReport): SourceReport | undefined {
  return scan?.sources?.find((source) => source.status === 'error');
}

const sourceWarning = (source?: SourceReport) => source?.warning?.slice(0, 512) || undefined;
const firstScanWarning = (scan?: ScanReport) =>
  sourceWarning(scan?.sources?.find((source) => source.warning));

function scanSourceIssue(scan: ScanReport): string | undefined {
  const failed = firstSourceError(scan);
  if (!failed && !scan.errors) return undefined;
  return `Chronicles scan encountered ${scan.errors || 1} source errors${failed?.sourcePath ? `; first: ${failed.sourcePath}` : ''}${failed?.error ? ` (${failed.error.slice(0, 512)})` : ''}. Run /chronicles sync after fixing source access.`;
}

function scanIssues(scan: ScanReport, sourceIssue?: string, batchIssue?: string): string {
  const incomplete = [
    scan.busy ? 'another scan is running' : '',
    scan.deferred ? `${scan.deferred} deferred files` : '',
    scan.missingRoots?.length ? `missing roots: ${scan.missingRoots.join(', ')}` : '',
  ].filter(Boolean);
  return [
    sourceIssue,
    batchIssue,
    incomplete.length ? `History scan incomplete: ${incomplete.join('; ')}.` : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}

function acknowledgedScan(scan: ScanReport): string {
  return `Acknowledged scan totals: ${scan.added ?? 0} entries added, ${scan.scanned ?? 0} files checked, ${scan.excluded ?? 0} excluded by policy.`;
}

class ScanBatchError extends Error {
  readonly outcomeUnknown: boolean;
  readonly issue: string;

  constructor(
    readonly report: ScanReport,
    readonly forced: boolean,
    batch: number,
    remaining: number,
    cause: unknown,
  ) {
    const code = errorCode(cause);
    const outcome =
      code === 'OUTCOME_UNKNOWN' ? 'not confirmed' : code === 'BUSY' ? 'rejected' : 'failed';
    const suffix = remaining
      ? `\n${remaining} later root${remaining === 1 ? '' : 's'} not dispatched.`
      : '';
    const batchIssue = `Bulk scan incomplete: batch ${batch} ${outcome}: ${message(cause)}${suffix}`;
    const issue = scanIssues(report, scanSourceIssue(report), batchIssue);
    super(`${issue}\n${acknowledgedScan(report)}`, { cause });
    this.outcomeUnknown = code === 'OUTCOME_UNKNOWN';
    this.issue = issue;
  }
}

function isUnconfirmedBatch(error: unknown): error is ScanBatchError {
  return error instanceof ScanBatchError && error.outcomeUnknown;
}

function currentSyncIssue(source?: SourceReport): string | undefined {
  if (source?.status === 'error')
    return `Cannot index ${source.sourcePath ?? 'current session'}: ${source.error ?? 'native sync failed'}`;
  if (source?.status === 'unchanged' || source?.status === 'indexed')
    return source.pendingBytes ? 'Current session has an incomplete trailing record.' : undefined;
  return `Current session sync incomplete: ${source?.status ?? 'unknown status'}${source?.reason ? ` (${source.reason})` : ''}.`;
}

/** Observes persisted files, never copies pre-persistence extension events. */
export class ChroniclesRuntime {
  private readonly options: RuntimeOptions;
  private main: RpcClient | undefined;
  private scanner: RpcClient | undefined;
  private watcher: FSWatcher | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private scanTimer: ReturnType<typeof setInterval> | undefined;
  private syncing: Promise<LiveReport | undefined> | undefined;
  private manualSyncs = 0;
  private joinedScanIssue: { detail: string; notice: string | undefined } | undefined;
  private joinedWarning: string | undefined;
  private scanning: Promise<ScanReport> | undefined;
  private scanningForced = false;
  private scanningBatched = false;
  private dirty = false;
  private capture = new AbortController();
  private stopping = false;
  private closed = false;
  private stopPromise: Promise<void> | undefined;
  private file: string | undefined;
  private lastSync: Pick<LiveReport, 'issue' | 'warning'> | undefined;
  private scanIssue: string | undefined;
  private scanWarning: string | undefined;

  constructor(options: RuntimeOptions) {
    this.options = options;
  }

  private createClient(): RpcClient {
    return (
      this.options.clientFactory?.() ??
      new DaemonClient({
        indexDir: this.options.indexDir,
        ...(this.options.binary ? { binary: this.options.binary } : {}),
      })
    );
  }

  private policy() {
    try {
      return this.options.historyPolicy?.();
    } catch (error) {
      this.suspend();
      throw error;
    }
  }

  start(sessionFile?: string): void {
    if (this.stopping) return;
    if (!sessionFile) {
      if (this.file) this.suspend();
      return;
    }
    const file = expandPath(sessionFile);
    if (file === this.file && this.poll) return;
    if (this.file) this.suspend();
    this.file = file;
    this.ensureWatcher();
    this.schedule();
    this.poll = setInterval(() => {
      this.ensureWatcher();
      this.schedule();
    }, 5000);
    this.poll.unref();
    this.scanTimer = setInterval(() => {
      void this.scan().catch(() => undefined);
    }, 60_000);
    this.scanTimer.unref();
    void this.scan().catch(() => undefined);
  }

  private ensureWatcher(): void {
    if (this.watcher || !this.file || this.stopping) return;
    try {
      const expected = basename(this.file);
      this.watcher = watch(dirname(this.file), { persistent: false }, (_event, name) => {
        if (!name || name.toString() === expected) this.schedule();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // New Pi session directories can be absent; the 5-second poll retries them.
    }
  }

  schedule(sessionFile?: string): void {
    if (this.stopping) return;
    if (sessionFile !== undefined) this.start(sessionFile);
    if (!this.file || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.syncCurrent().catch(() => undefined);
    }, 350);
    this.debounce.unref();
  }

  private async syncCurrent(mode?: 'manual' | 'shutdown'): Promise<LiveReport | undefined> {
    if (this.stopping && mode !== 'shutdown') throw new Error('Chronicles session has shut down.');
    const force = mode === 'manual';
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
    if (!this.file) return;
    const generation = this.capture.signal;
    // Check even when a writer is busy: revoke queued work on an idle poll, not just on Pi events.
    const policy = this.policy();
    if (force && this.syncing) {
      await this.syncing.catch((error: unknown) => {
        if (generation.aborted) throw error;
      });
      generation.throwIfAborted();
      return this.syncCurrent(mode);
    }
    this.dirty = true;
    if (this.syncing) return this.syncing;
    const work = async (): Promise<LiveReport | undefined> => {
      let historyPolicy = policy;
      while (this.dirty && !generation.aborted && this.file) {
        this.dirty = false;
        const path = this.file;
        const result = (await this.request(
          'sync',
          {
            paths: [path],
            ...(force ? { force } : {}),
            ...(historyPolicy ? { historyPolicy } : {}),
          },
          generation,
        )) as { sources?: SourceReport[]; added?: number };
        if (generation.aborted) return;
        const source = result.sources?.[0];
        const issue = currentSyncIssue(source);
        if (!force && source?.status === 'error') throw new Error(issue);
        const warning = sourceWarning(source);
        const previousWarning = this.lastSync?.warning;
        const live = { path, source, added: result.added ?? 0, issue, warning };
        this.lastSync = live;
        if (force) return live;
        if (this.manualSyncs || warning !== previousWarning) this.notify(undefined, warning);
        if (this.dirty) historyPolicy = this.policy();
      }
      return undefined;
    };
    this.syncing = work()
      .catch((error: unknown) => {
        const detail = message(error);
        const text = !force
          ? detail
          : errorCode(error) === 'BUSY'
            ? `Current session sync rejected: ${detail}`
            : `Current session sync unconfirmed; changes may have committed: ${detail}`;
        if (!generation.aborted) {
          const changed = text !== this.lastSync?.issue;
          this.lastSync = { issue: text, warning: undefined };
          if (changed) this.notify(text);
        }
        throw force && !generation.aborted ? new Error(text, { cause: error }) : error;
      })
      .finally(() => {
        if (!generation.aborted) {
          this.syncing = undefined;
          if (force && this.dirty) this.schedule();
        }
      });
    return this.syncing;
  }

  /** A shared writer can be busy in another Pi process. Never make retrieval wait for a backfill. */
  async flush(signal?: AbortSignal, mode?: 'search'): Promise<FlushResult> {
    signal?.throwIfAborted();
    const result: FlushResult = { issues: [] };
    const { issues } = result;
    if (mode === 'search' && !this.file && !this.scanning) {
      issues.push(
        'No persisted session file; searching the archive without automatic reconciliation.',
      );
    } else if (mode === 'search' && this.scanning) {
      issues.push(
        'History backfill is running; searching committed records without a current-session flush.',
      );
    } else {
      const generation = this.capture.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        // Only this caller's wait ends on abort or the search deadline.
        const waits = [
          this.syncCurrent().then(async (live) => {
            // A forced pass reports only its own snapshot. Wait for the dirty ordinary pass too.
            while (live) {
              generation.throwIfAborted();
              live = await (this.syncing ?? this.syncCurrent());
            }
            return true;
          }),
        ];
        if (signal)
          waits.push(
            new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            }),
          );
        if (mode === 'search')
          waits.push(
            new Promise<boolean>((done) => {
              timer = setTimeout(() => done(false), 100);
            }),
          );
        const current = await Promise.race(waits);
        signal?.throwIfAborted();
        if (!current) result.currentSessionSyncPending = true;
      } catch (error) {
        signal?.throwIfAborted();
        if (generation.aborted || mode !== 'search') throw error;
        if (!this.lastSync?.issue) issues.push(`Current session sync failed: ${message(error)}`);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    }
    if (this.lastSync?.issue) issues.push(this.lastSync.issue);
    if (this.lastSync?.warning) issues.push(this.lastSync.warning);
    if (mode === 'search' && this.scanIssue) issues.push(this.scanIssue);
    if (mode === 'search' && this.scanWarning && this.scanWarning !== this.lastSync?.warning)
      issues.push(this.scanWarning);
    return result;
  }

  async syncHistory() {
    const generation = this.capture.signal;
    // The command reports one outcome, including failures while it joins older work.
    this.manualSyncs++;
    // Remember uncertainty from the ordinary pass even if it settles during live sync.
    const earlier = this.scanningBatched && !this.scanningForced ? this.scanning : undefined;
    const earlierUnconfirmed = earlier?.then(
      () => undefined,
      (error: unknown) => (isUnconfirmedBatch(error) ? error : undefined),
    );
    try {
      const live = await this.syncCurrent('manual');
      generation.throwIfAborted();
      let scan: ScanReport | undefined;
      let scanIssue: string | undefined;
      let reconcileLive = true;
      try {
        if (earlierUnconfirmed && earlier !== this.scanning) {
          const unconfirmed = await earlierUnconfirmed;
          generation.throwIfAborted();
          if (unconfirmed) throw unconfirmed;
        }
        scan = await this.scan(true);
        scanIssue = this.scanIssue;
      } catch (error) {
        if (generation.aborted || this.stopping) throw error;
        if (error instanceof ScanBatchError) {
          scan = error.report;
          scanIssue = error.issue;
          reconcileLive = error.forced;
        } else if (errorCode(error) === 'BUSY') {
          scan = { scanned: 0 };
          scanIssue = `Bulk scan rejected: ${message(error)}`;
        } else {
          scanIssue = `Bulk scan unconfirmed; changes may have committed: ${message(error)}`;
        }
      }
      generation.throwIfAborted();
      let current = live?.source;
      let liveIssue = live?.issue;
      if (live && reconcileLive && scan?.sources?.length) {
        let path = live.source?.sourcePath ?? live.path;
        try {
          // A file missing during live sync may exist by now. Bulk reports canonical paths.
          path = realpathSync.native(live.path);
        } catch {
          // Keep the last observed path if the source is no longer available.
        }
        const later = scan.sources.find(
          (source) => source.sourcePath === path && source.status !== 'excluded',
        );
        if (later) {
          current = later;
          liveIssue = currentSyncIssue(later);
          if (this.lastSync === live) this.lastSync = { issue: liveIssue, warning: live.warning };
        }
      }
      const firstError = firstSourceError(scan);
      if (liveIssue && current?.status === 'error') {
        // The scan summary already prints this exact reported source error.
        if (current === firstError && current.error) liveIssue = undefined;
        else if (!firstError && !scan?.errors)
          liveIssue += '\nCheck source access and run /chronicles sync again.';
      }
      return {
        scanned: scan?.scanned,
        excluded: scan?.excluded,
        added: (live?.added ?? 0) + (scan?.added ?? 0),
        issues: [liveIssue, scanIssue, this.joinedScanIssue?.detail].filter(
          (issue) => issue !== undefined,
        ),
        warnings: [...new Set([live?.warning, firstScanWarning(scan), this.joinedWarning])].filter(
          (warning) => warning !== undefined,
        ),
      };
    } catch (error) {
      if (!generation.aborted && !this.stopping) {
        // There is no command summary to carry the earlier scan outcome.
        const notice = [this.joinedScanIssue?.notice, this.joinedWarning]
          .filter(Boolean)
          .join('\n');
        this.joinedScanIssue = this.joinedWarning = undefined;
        if (notice) this.options.onError?.(notice);
      }
      throw error;
    } finally {
      this.manualSyncs--;
      if (!this.manualSyncs) this.joinedScanIssue = this.joinedWarning = undefined;
    }
  }

  scan(force = false): Promise<ScanReport> {
    if (this.stopping) return Promise.reject(new Error('Chronicles session has shut down.'));
    let policy;
    try {
      policy = this.policy();
    } catch (error) {
      return Promise.reject(error);
    }
    const generation = this.capture.signal;
    if (this.scanning) {
      if (!force || this.scanningForced) return this.scanning;
      return this.scanning
        .catch((error: unknown) => {
          if (isUnconfirmedBatch(error)) throw error;
        })
        .then(() => {
          generation.throwIfAborted();
          return this.scan(true);
        });
    }
    const scanner = this.createClient();
    this.scanner = scanner;
    const roots = [
      ...new Set([...this.options.sessionRoots, ...(this.file ? [dirname(this.file)] : [])]),
    ];
    this.scanningForced = force;
    const batched = roots.length > MAX_SCAN_ROOTS;
    this.scanningBatched = batched;
    let warningToNotify: string | undefined;
    const recordWarning = (scan: ScanReport) => {
      const warning = firstScanWarning(scan);
      if (!force && (this.manualSyncs || warning !== this.scanWarning)) warningToNotify = warning;
      this.scanWarning = warning;
    };
    const request = (batch: string[], first: boolean) => {
      const currentPolicy = first ? policy : this.policy();
      return scanner.request(
        currentPolicy ? 'scan_history' : 'scan',
        { roots: batch, force, ...(currentPolicy ? { historyPolicy: currentPolicy } : {}) },
        generation,
      ) as Promise<ScanReport>;
    };
    this.scanning = (
      batched ? this.scanRootBatches(roots, request, generation, force) : request(roots, true)
    )
      .then((scan) => {
        generation.throwIfAborted();
        recordWarning(scan);
        const sourceIssue = scanSourceIssue(scan);
        if (sourceIssue && !force && !batched) throw new Error(sourceIssue);
        const issue = scanIssues(scan, sourceIssue);
        if (sourceIssue && !force) throw new Error(`${issue}\n${acknowledgedScan(scan)}`);
        this.scanIssue = issue || undefined;
        if (warningToNotify) this.notify(undefined, warningToNotify);
        return scan;
      })
      .catch((error: unknown) => {
        if (!generation.aborted && !this.stopping) {
          const batch = error instanceof ScanBatchError ? error : undefined;
          if (batch) recordWarning(batch.report);
          const detail = message(error);
          let notice: string | undefined = detail;
          if (!force && errorCode(batch ? batch.cause : error) === 'BUSY') {
            // Keep admission failures in status/search, but still notify about acknowledged source errors.
            notice = undefined;
            if (batch) {
              const sourceIssue = scanSourceIssue(batch.report);
              if (sourceIssue) notice = `${sourceIssue}\n${acknowledgedScan(batch.report)}`;
            }
          }
          // The command joins earlier batch results; a forced recheck may not see them again.
          if (batched && !force && this.manualSyncs && !isUnconfirmedBatch(error))
            this.joinedScanIssue ??= {
              detail: `Earlier history scan failed: ${detail}`,
              notice: notice ? `Earlier history scan failed: ${notice}` : undefined,
            };
          const issue = `History scan failed: ${detail}`;
          const changed = issue !== this.scanIssue;
          this.scanIssue = issue;
          this.notify(
            changed && notice ? `History scan failed: ${notice}` : undefined,
            warningToNotify,
          );
        }
        throw error;
      })
      .finally(async () => {
        await scanner.close();
        if (this.scanner === scanner && !generation.aborted) {
          this.scanner = undefined;
          this.scanning = undefined;
        }
      });
    return this.scanning;
  }

  private async scanRootBatches(
    roots: string[],
    request: (batch: string[], first: boolean) => Promise<ScanReport>,
    generation: AbortSignal,
    force: boolean,
  ): Promise<ScanReport> {
    const sources: SourceReport[] = [];
    const missingRoots: string[] = [];
    const report: ScanReport = {
      added: 0,
      scanned: 0,
      excluded: 0,
      sources,
      missingRoots,
      busy: false,
      detailsLimitedTo: SCAN_DETAIL_LIMIT,
    };
    // Explicit aliases still need their own policy/access check across requests.
    // Counts describe acknowledged work; they do not count unique files.
    for (let start = 0; start < roots.length; start += MAX_SCAN_ROOTS) {
      generation.throwIfAborted();
      if (this.stopping) throw new Error('Chronicles session has shut down.');
      const end = Math.min(start + MAX_SCAN_ROOTS, roots.length);
      let batch: ScanReport;
      try {
        batch = await request(roots.slice(start, end), start === 0);
      } catch (error) {
        if (generation.aborted || this.stopping) throw error;
        throw new ScanBatchError(
          report,
          force,
          start / MAX_SCAN_ROOTS + 1,
          roots.length - end,
          error,
        );
      }
      for (const count of SCAN_COUNTS) report[count] = (report[count] ?? 0) + (batch[count] ?? 0);
      report.busy ||= batch.busy ?? false;
      missingRoots.push(...(batch.missingRoots ?? []));
      for (const source of batch.sources ?? []) {
        if (sources.length === SCAN_DETAIL_LIMIT) {
          const firstError = sources.findIndex((detail) => detail.status === 'error');
          const firstWarning = sources.findIndex((detail) => detail.warning);
          if (
            !(source.status === 'error' && firstError === -1) &&
            !(source.warning && firstWarning === -1)
          )
            continue;
          let evict = sources.length - 1;
          while (evict === firstError || evict === firstWarning) evict--;
          sources.splice(evict, 1);
        }
        sources.push(source);
      }
    }
    return report;
  }

  request(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Chronicles session has shut down.'));
    this.main ??= this.createClient();
    return this.main.request(op, args, signal);
  }

  state() {
    return {
      sourcePath: this.file,
      syncing: !!this.syncing,
      scanning: !!this.scanning,
      scanIssue: this.scanIssue,
      lastError: [
        this.scanIssue,
        this.lastSync?.issue,
        this.scanWarning,
        this.lastSync?.warning !== this.scanWarning ? this.lastSync?.warning : undefined,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  private notify(issue: string | undefined, warning?: string) {
    if (this.stopping) return;
    if (this.manualSyncs) {
      // A joined commit belongs in the command summary even if its notice would repeat.
      this.joinedWarning ??= warning;
      return;
    }
    const text = [issue, warning].filter(Boolean).join('\n');
    if (text) this.options.onError?.(text);
  }

  private clearObservers(): void {
    clearTimeout(this.debounce);
    clearInterval(this.poll);
    clearInterval(this.scanTimer);
    this.debounce = this.poll = this.scanTimer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** Opt-out is not shutdown: discard pending work, never flush, leave reads/knowledge alone. */
  suspend(): void {
    this.clearObservers();
    this.capture.abort();
    this.capture = new AbortController();
    void this.scanner?.close(500);
    this.scanner = undefined;
    this.scanning = undefined;
    this.syncing = undefined;
    this.joinedScanIssue = undefined;
    this.file = undefined;
    this.dirty = false;
    this.lastSync = undefined;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.clearObservers();
    this.stopPromise = (async () => {
      const scannerClose = this.scanner?.close(500);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const generation = this.capture.signal;
      const joinedOlderPass = !!this.syncing;
      const finish = async () => {
        await this.syncCurrent('shutdown').catch(() => undefined);
        // A failed older pass can leave the shutdown request dirty. If the
        // worker already started the final pass it cleared dirty at dispatch.
        if (joinedOlderPass && this.dirty && !generation.aborted)
          await this.syncCurrent('shutdown').catch(() => undefined);
      };
      try {
        const budget = new Promise<void>((done) => {
          deadline = setTimeout(done, 2000);
        });
        await Promise.race([finish(), budget]);
      } finally {
        clearTimeout(deadline);
        this.closed = true;
        this.capture.abort();
        await Promise.all([this.main?.close(2000), scannerClose]);
      }
    })();
    return this.stopPromise;
  }
}
