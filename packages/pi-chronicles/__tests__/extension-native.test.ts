import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import { NativeClient } from '../extensions/chronicles/native.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';

const executable = `pi-chronicles${process.platform === 'win32' ? '.exe' : ''}`;
const binary =
  process.env['PI_CHRONICLES_TEST_BIN'] ??
  [
    fileURLToPath(
      new URL(`../native/bin/${process.platform}-${process.arch}/${executable}`, import.meta.url),
    ),
    fileURLToPath(new URL(`../native/target/debug/${executable}`, import.meta.url)),
  ].find(existsSync);

interface SearchResult {
  hits: { sourceId: string; entryId: string }[];
  total: number;
}
interface StatusResult {
  pid: number;
  entryCount: number;
  sourceCount: number;
}

function activeChildren(): number {
  return (
    process as NodeJS.Process & { _getActiveHandles(): { constructor?: { name?: string } }[] }
  )
    ._getActiveHandles()
    .filter((handle) => handle.constructor?.name === 'ChildProcess').length;
}

// A bounded wait for observable indexing replaces fixed sleeps; the regular polling fallback
// also makes the test independent of whether this host delivers a filesystem watch notification.
describe.runIf(!!binary && existsSync(binary))('real native extension integration', () => {
  let directory: string;
  let indexDir: string;
  let sessionFile: string;
  let originalLine: string;
  const runtimes: ChroniclesRuntime[] = [];
  const clients: NativeClient[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chronicles-native-extension-'));
    indexDir = join(directory, 'index');
    sessionFile = join(directory, 'session.jsonl');
    originalLine = JSON.stringify({
      type: 'message',
      id: 'user-1',
      parentId: null,
      timestamp: '2026-12-04T00:00:01.000Z',
      message: { role: 'user', content: 'oakneedle 🦀 café 日本語', timestamp: 1796342401000 },
    });
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'integration-session', timestamp: '2026-12-04T00:00:00.000Z', cwd: '/synthetic/chronicles' })}\n${originalLine}\n`,
    );
  });

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()));
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await new DaemonClient({ indexDir, autoStart: false })
      .request('shutdown')
      .catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });

  function client(): NativeClient {
    const value = new NativeClient({ indexDir, binary: binary! });
    clients.push(value);
    return value;
  }

  it('round-trips original records through the real JSONL protocol and reloads committed mmap data', async () => {
    const writer = client();
    const reader = client();
    await writer.request('sync', { paths: [sessionFile] });
    const result = (await reader.request('search', { query: 'oakneedle' })) as SearchResult;
    expect(result.total).toBe(1);
    const hit = result.hits[0]!;
    const record = (await reader.request('read', {
      sourceId: hit.sourceId,
      entryId: hit.entryId,
    })) as { raw: string; rawEncoding: string; totalRawBytes: number };
    expect(record.raw).toBe(originalLine);
    expect(record.rawEncoding).toBe('utf8');
    expect(record.totalRawBytes).toBe(Buffer.byteLength(originalLine));
    const extra = JSON.stringify({
      type: 'custom',
      id: 'custom-1',
      parentId: 'user-1',
      timestamp: '2026-12-04T00:00:02.000Z',
      customType: 'integration',
      data: { memo: 'mmaprefreshneedle' },
    });
    await appendFile(sessionFile, `${extra}\n`);
    await writer.request('sync', { paths: [sessionFile] });
    const refreshed = (await reader.request('search', {
      query: 'mmaprefreshneedle',
    })) as SearchResult;
    expect(refreshed.total).toBe(1);
    const context = (await reader.request('read', {
      sourceId: hit.sourceId,
      entryId: 'custom-1',
      ancestors: 2,
    })) as { raw: string; ancestors: { entryId: string }[] };
    expect(context.raw).toBe(extra);
    expect(context.ancestors.map((entry) => entry.entryId)).toEqual(['user-1']);
  });

  it('captures an out-of-turn append, closes every helper, and resumes without duplicates', async () => {
    const beforeChildren = activeChildren();
    const beforeListeners = process.listenerCount('exit');
    const errors: string[] = [];
    const options = {
      indexDir,
      binary: binary!,
      sessionRoots: [directory],
      onError: (message: string) => errors.push(message),
    };
    const capture = new ChroniclesRuntime(options);
    runtimes.push(capture);
    capture.start(sessionFile);
    await capture.scan();
    await capture.flush();
    const firstStatus = (await capture.request('status')) as StatusResult;
    expect(((await capture.request('search', { query: 'oakneedle' })) as SearchResult).total).toBe(
      1,
    );
    await appendFile(
      sessionFile,
      `${JSON.stringify({ type: 'custom', id: 'outside-agent-1', parentId: 'user-1', timestamp: '2026-12-04T00:00:03.000Z', customType: 'integration.outside-turn', data: { memo: 'watchernebula' } })}\n`,
    );
    await vi.waitFor(
      async () => {
        expect(
          ((await capture.request('search', { query: 'watchernebula' })) as SearchResult).total,
        ).toBe(1);
      },
      { interval: 50, timeout: 10_000 },
    );
    await capture.stop();
    await vi.waitFor(() => expect(activeChildren()).toBe(beforeChildren), { timeout: 2000 });
    expect(process.listenerCount('exit')).toBe(beforeListeners);
    expect(errors).toEqual([]);

    const reloaded = new ChroniclesRuntime(options);
    runtimes.push(reloaded);
    reloaded.start(sessionFile);
    await reloaded.scan();
    await reloaded.flush();
    const resumedStatus = (await reloaded.request('status')) as StatusResult;
    // Pi session replacement no longer restarts the shared history reader.
    expect(resumedStatus.pid).toBe(firstStatus.pid);
    expect(resumedStatus.sourceCount).toBe(1);
    expect(resumedStatus.entryCount).toBe(3);
    expect(
      ((await reloaded.request('search', { query: 'watchernebula' })) as SearchResult).total,
    ).toBe(1);
    await reloaded.stop();
    await vi.waitFor(() => expect(activeChildren()).toBe(beforeChildren), { timeout: 2000 });
    expect(process.listenerCount('exit')).toBe(beforeListeners);
  }, 15_000);

  it('recovers a killed real helper and keeps the committed archive available', async () => {
    const connection = client();
    await connection.request('sync', { paths: [sessionFile] });
    const first = (await connection.request('status')) as StatusResult;
    process.kill(first.pid, 'SIGKILL');
    expect(
      ((await connection.request('search', { query: 'oakneedle' })) as SearchResult).total,
    ).toBe(1);
    const resumed = (await connection.request('status')) as StatusResult;
    expect(resumed.pid).not.toBe(first.pid);
    expect(resumed.entryCount).toBe(2);
    expect(resumed.sourceCount).toBe(1);
  });
});
