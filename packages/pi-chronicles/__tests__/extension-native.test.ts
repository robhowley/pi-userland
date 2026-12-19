import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type CreateAgentSessionResult,
} from '@earendil-works/pi-coding-agent';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesRuntime, runtimeOptions } from '../extensions/chronicles/capture.js';
import { NativeClient } from '../extensions/chronicles/native.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles from '../extensions/chronicles/index.js';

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

  it.each(['0555', '0355'])(
    'refuses a configured archive missing owner access without touching it (mode %s)',
    async (modeString) => {
      const mode = Number.parseInt(modeString, 8);
      const profile = join(directory, 'profile');
      const manifest = join(indexDir, 'chronicles.json');
      const archiveData = '{"fixture":true}\n';
      await mkdir(profile);
      await mkdir(indexDir);
      await writeFile(manifest, archiveData);
      await writeFile(
        join(profile, 'settings.json'),
        JSON.stringify({ 'pi-chronicles': { indexDir: '../index' } }),
      );
      vi.stubEnv('HOME', directory);
      vi.stubEnv('PI_CODING_AGENT_DIR', profile);
      vi.stubEnv('PI_CHRONICLES_DIR', undefined);
      vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', undefined);
      vi.stubEnv('PI_CHRONICLES_BIN', binary);
      try {
        const options = runtimeOptions();
        expect(options.indexDir).toBe(indexDir);
        await chmod(indexDir, mode);
        const wrapper = fileURLToPath(new URL('../scripts/daemon.mjs', import.meta.url));
        const result = spawnSync(process.execPath, [wrapper, '--index-dir', options.indexDir], {
          encoding: 'utf8',
          timeout: 5000,
        });
        const diagnostic = /must grant its owner read, write, and execute permissions/;
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toMatch(diagnostic);
        await expect(new DaemonClient(options).request('status')).rejects.toThrow(diagnostic);
        expect((await stat(indexDir)).mode & 0o777).toBe(mode);
        // Restore read access for the 0355 fixture before listing its contents.
        await chmod(indexDir, 0o700);
        expect(await readdir(indexDir)).toEqual(['chronicles.json']);
        expect(await readFile(manifest, 'utf8')).toBe(archiveData);
      } finally {
        await chmod(indexDir, 0o700);
        vi.unstubAllEnvs();
      }
    },
    20_000,
  );

  it('binds profile paths to the real daemon until Pi reloads the extension', async () => {
    const home = await realpath(directory);
    const profile = join(home, 'profile');
    const otherProfile = join(home, 'other-profile');
    const cwd = join(home, 'project');
    const live = join(home, 'live');
    const current = join(live, 'live.jsonl');
    const relativeRoot = join(profile, 'extra');
    const homeRoot = join(home, 'home-root');
    const projectRoot = join(home, 'project-root');
    const firstArchive = join(profile, 'archive');
    const nextArchive = join(home, 'next-archive');
    const settings = async (base: string, options: object) => {
      await mkdir(base, { recursive: true });
      await writeFile(join(base, 'settings.json'), JSON.stringify({ 'pi-chronicles': options }));
    };
    const seed = async (root: string, id: string) => {
      await mkdir(root, { recursive: true });
      await writeFile(
        join(root, `${id}.jsonl`),
        `${JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-04T00:00:00.000Z', cwd })}\n${originalLine}\n`,
      );
    };
    const firstReader = new DaemonClient({ indexDir: firstArchive, autoStart: false });
    const nextReader = new DaemonClient({ indexDir: nextArchive, autoStart: false });
    const memory = { enabled: false };
    const bind = async (agentDir: string, projectTrusted: boolean) => {
      vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
      const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        extensionFactories: [chronicles],
      });
      await resourceLoader.reload();
      return createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.open(current),
      });
    };
    let session: CreateAgentSessionResult['session'] | undefined;
    const shutdown = async () => {
      if (session) {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        session.dispose();
        session = undefined;
      }
    };
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_CHRONICLES_DIR', undefined);
    vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', undefined);
    vi.stubEnv('PI_CHRONICLES_BIN', binary);
    const request = vi.spyOn(DaemonClient.prototype, 'request');
    try {
      await settings(profile, {
        indexDir: './archive',
        history: { sessionRoots: ['./extra', '~/home-root', 'sessions', relativeRoot] },
        memory,
      });
      await mkdir(firstArchive);
      await chmod(firstArchive, 0o755);
      await settings(join(cwd, '.pi'), {
        indexDir: join(home, 'project-archive'),
        history: { sessionRoots: [projectRoot] },
      });
      await Promise.all([
        seed(join(profile, 'sessions'), 'profile'),
        seed(relativeRoot, 'extra'),
        seed(homeRoot, 'home'),
        seed(projectRoot, 'ignored'),
        seed(live, 'live'),
      ]);
      ({ session } = await bind(profile, true));
      await session.bindExtensions({
        onError: (error) => {
          throw new Error(error.error);
        },
      });
      await session.prompt('/chronicles sync');
      expect(request).toHaveBeenCalledWith(
        'scan_history',
        {
          force: true,
          roots: [join(profile, 'sessions'), relativeRoot, homeRoot, live],
          historyPolicy: { agentDir: profile, cwd, projectTrusted: true },
        },
        expect.any(AbortSignal),
      );
      expect(await firstReader.request('status')).toMatchObject({ sourceCount: 4 });
      expect((await stat(firstArchive)).mode & 0o777).toBe(0o700);
      expect(existsSync(join(home, 'project-archive'))).toBe(false);

      await settings(profile, { indexDir: nextArchive, history: { sessionRoots: [] }, memory });
      await seed(relativeRoot, 'before-reload');
      await session.prompt('/chronicles sync');
      expect(await firstReader.request('status')).toMatchObject({ sourceCount: 5 });
      expect(existsSync(nextArchive)).toBe(false);

      await session.reload();
      await session.prompt('/chronicles sync');
      const nextStatus = (await nextReader.request('status')) as StatusResult;
      expect(nextStatus.sourceCount).toBe(2);
      await shutdown();

      await settings(otherProfile, { indexDir: nextArchive, memory });
      await seed(join(otherProfile, 'sessions'), 'other-profile');
      ({ session } = await bind(otherProfile, false));
      await session.bindExtensions({});
      await session.prompt('/chronicles sync');
      expect(request).toHaveBeenCalledWith(
        'scan_history',
        {
          force: true,
          roots: [join(otherProfile, 'sessions'), live],
          historyPolicy: { agentDir: otherProfile, cwd, projectTrusted: false },
        },
        expect.any(AbortSignal),
      );
      expect(await nextReader.request('status')).toMatchObject({
        pid: nextStatus.pid,
        sourceCount: 3,
      });
    } finally {
      try {
        await shutdown();
      } finally {
        await Promise.all(
          [firstReader, nextReader].map((reader) =>
            reader.request('shutdown').catch(() => undefined),
          ),
        );
        request.mockRestore();
        vi.unstubAllEnvs();
      }
    }
  }, 20_000);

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
