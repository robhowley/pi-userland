import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mergeReadyExtension, {
  MERGE_READY_STATUS_BAR_TTL_MS as TTL,
  MERGE_READY_STATUS_BAR_TIMEOUT_MS as TIMEOUT,
  type MergeReadyCommandContext,
  type MergeReadyCommandRegistration,
  type MergeReadyProvider,
  type MergeReadyProviderReadInput,
  type MergeReadyProviderReadResult,
  type MergeReadyStatusBarContext,
  type MergeReadyStatusBarEventName,
  type MergeReadyStatusToolRegistration,
  type MergeReadyTargetsParams,
} from '../../extensions/merge-ready/index.js';
import { MERGE_READY_PROVIDER_COLLECTION_EVENT } from '../../extensions/merge-ready/provider-api.js';
import type { MergeReadyTargetsAPI } from '../../extensions/merge-ready/targets.js';
import { createGitDiscoveryCalls } from './test-fixtures.js';

// Keep real directory checks without racing native I/O against the fake poll deadline.
vi.mock('node:fs/promises', async (importOriginal) => {
  const { statSync } = await import('node:fs');
  return {
    ...(await importOriginal<typeof import('node:fs/promises')>()),
    stat: async (path: string) => statSync(path),
  };
});

const REMOTE = 'ssh://forge.example/team/repo.git';
const STATUS = 'pi-cmux-junction:status';
const NOTIFY = 'pi-cmux-junction:notify';
const AMBIENT = 'merge-ready';
const AMBIENT_PRODUCER = 'pi-merge-ready';
const url = (number: number, repo = 'team/repo') => `https://github.com/${repo}/pull/${number}`;

type TargetRegistration = Parameters<MergeReadyTargetsAPI['registerTool']>[0];
type TargetInfo = Awaited<ReturnType<TargetRegistration['execute']>>['details']['targets'][number];
type Pill = { key: string; value: string; format?: string };
type Checkout = {
  root: string;
  branch: string;
  read: () => MergeReadyProviderReadResult | Promise<MergeReadyProviderReadResult>;
};

function found(
  number: number,
  headRefName: string,
  checks: 'passing' | 'failing' = 'passing',
  repo?: string,
) {
  return {
    kind: 'found',
    pullRequest: {
      number,
      title: 'Feature',
      lifecycle: 'open',
      url: url(number, repo),
      headRefName,
      baseRefName: 'main',
    },
    signals: {
      draft: false,
      mergeability: 'mergeable',
      checks,
      review: 'approved',
      unresolvedConversations: false,
      unresolvedConversationRequirement: 'required',
    },
  } as const satisfies MergeReadyProviderReadResult;
}

function deferred() {
  let resolve!: (result: MergeReadyProviderReadResult) => void;
  const promise = new Promise<MergeReadyProviderReadResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let dir: string;
const cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.useFakeTimers();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'merge-ready-targets-')));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(dir, 'settings'));
  vi.stubEnv('CMUX_WORKSPACE_ID', 'test-workspace');
  vi.stubEnv('CMUX_SOCKET_PATH', join(dir, 'cmux.sock'));
  vi.stubEnv('CI', undefined);
});

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function createHarness(mode: NonNullable<MergeReadyCommandContext['mode']> = 'tui') {
  const checkouts = new Map<string, Checkout>();
  const checkout = (name: string, number = 7) => {
    const cwd = join(dir, name);
    mkdirSync(cwd, { recursive: true });
    const state: Checkout = { root: cwd, branch: name, read: () => found(number, state.branch) };
    checkouts.set(cwd, state);
    return { cwd, state };
  };
  const ambient = checkout('ambient', 1);
  const read = vi.fn(async (input: MergeReadyProviderReadInput) => {
    if (input.mode === 'url') return found(input.target.prNumber, 'explicit');
    return await checkouts.get(input.cwd!)!.read();
  });
  const provider = {
    id: 'fake-forge',
    matchRemote: (remote) => (remote.url === REMOTE ? { owner: 'team', repo: 'repo' } : null),
    matchUrl: () => null,
    read,
  } satisfies MergeReadyProvider;
  const exec = vi.fn(
    async (name: string, args: string[], options?: { cwd?: string; signal?: AbortSignal }) => {
      const cwd = options?.cwd ?? ambient.cwd;
      const state = checkouts.get(cwd);
      if (name !== 'git' || !state)
        throw new Error(`Unexpected command: ${name} ${args.join(' ')} in ${cwd}`);
      const command = args.join(' ');
      const stdout =
        command === 'remote get-url origin'
          ? REMOTE
          : command === 'remote -v'
            ? `origin\t${REMOTE} (fetch)`
            : (createGitDiscoveryCalls({
                cwd,
                repositoryRoot: state.root,
                branch: state.branch,
              }).find((call) => call.args.join(' ') === command)?.result?.stdout ?? '');
      return { stdout, stderr: '', code: 0, killed: false };
    },
  );
  const footer = new Map<string, string>();
  const cmux = new Map<string, Pill[]>();
  const sendUserMessage = vi.fn();
  const onEvent = vi.fn((event: string, data: unknown) => {
    if (event === MERGE_READY_PROVIDER_COLLECTION_EVENT) {
      (data as { providers: MergeReadyProvider[] }).providers.push(provider);
    }
    if (event === STATUS) {
      const { producer, statuses } = data as { producer: string; statuses: Pill[] };
      if (statuses.length) cmux.set(producer, statuses);
      else cmux.delete(producer);
    }
  });
  const setStatus = vi.fn((key: string, text?: string) => {
    if (text === undefined) footer.delete(key);
    else footer.set(key, text);
  });
  const ctx = {
    cwd: ambient.cwd,
    mode,
    hasUI: mode === 'tui' || mode === 'rpc',
    isIdle: () => true,
    hasPendingMessages: () => false,
    isProjectTrusted: () => false,
    model: {
      id: 'fake',
      name: 'Fake',
      provider: 'fake',
      api: 'openai-completions',
      baseUrl: 'https://model.example',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'fake' }),
      hasConfiguredAuth: () => true,
    },
    ui: { setStatus, notify: vi.fn() },
  } satisfies MergeReadyCommandContext;
  const handlers = new Map<
    string,
    Array<(event: unknown, context: MergeReadyStatusBarContext) => unknown>
  >();
  let tool!: TargetRegistration;
  let statusTool!: MergeReadyStatusToolRegistration;
  let command!: MergeReadyCommandRegistration;
  mergeReadyExtension({
    exec,
    events: { emit: onEvent },
    sendUserMessage,
    on(event: MergeReadyStatusBarEventName, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool(definition: TargetRegistration | MergeReadyStatusToolRegistration) {
      if (definition.name === 'merge_ready_targets') tool = definition;
      else statusTool = definition;
    },
    registerCommand(_name, registration) {
      command = registration;
    },
  });
  const fire = async (event: MergeReadyStatusBarEventName, reason?: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({ reason }, ctx);
  };
  cleanup.push(() => fire('session_shutdown', 'quit'));
  const execute = async (params: MergeReadyTargetsParams) =>
    (await tool.execute('id', params, undefined)).details;
  const add = async (cwd: string) => (await execute({ action: 'add', cwd })).targets.at(-1)!;
  const callsFor = (cwd: string) => read.mock.calls.filter(([input]) => input.cwd === cwd);
  const key = ({ label }: TargetInfo) => `merge-ready-target-${label.split('@').at(-1)}`;
  const pill = (target: TargetInfo) => cmux.get(`pi-${key(target)}`)?.at(0)?.value;
  const text = (target: TargetInfo) => footer.get(key(target));
  const waitForText = (target: TargetInfo, status: string) =>
    vi.waitFor(
      () => {
        expect(text(target)).toBe(status);
      },
      { interval: 1 },
    );
  return {
    ambient,
    checkout,
    ctx,
    command,
    statusTool,
    tool,
    add,
    execute,
    fire,
    exec,
    onEvent,
    setStatus,
    key,
    text,
    pill,
    waitForText,
    callsFor,
    footer,
    cmux,
    sendUserMessage,
  };
}

async function tick(ms = TTL) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('merge_ready_targets', () => {
  it('keeps the ambient cwd implicit and manages physical directories idempotently', async () => {
    const h = createHarness();
    const side = h.checkout('side');
    symlinkSync(side.cwd, join(dir, 'alias'));
    symlinkSync(h.ambient.cwd, join(dir, 'ambient-alias'));
    await h.fire('session_start');
    expect(h.tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      anyOf: [
        { required: ['action', 'cwd'] },
        { required: ['action'], additionalProperties: false },
      ],
    });
    expect(await h.execute({ action: 'list' })).toEqual({ ambientCwd: h.ambient.cwd, targets: [] });
    expect((await h.execute({ action: 'add', cwd: '../ambient-alias' })).targets).toEqual([]);
    await expect(h.add('../missing')).rejects.toThrow('Not an accessible directory');
    const target = await h.add('@../alias');
    expect(target.cwd).toBe(side.cwd);
    await h.waitForText(target, '✅ #7 Ready');
    expect(await h.add(side.cwd)).toEqual(target);
    expect(h.callsFor(side.cwd)).toHaveLength(1);
    expect((await h.execute({ action: 'list' })).targets).toEqual([target]);
    expect((await h.execute({ action: 'remove', cwd: h.ambient.cwd })).targets).toEqual([target]);
    expect((await h.execute({ action: 'remove', cwd: '../alias' })).targets).toEqual([]);
    expect((await h.execute({ action: 'clear' })).targets).toEqual([]);
    expect(h.footer).toEqual(new Map([[AMBIENT, '✅ #1 Ready']]));
    expect([...h.cmux.keys()]).toEqual([AMBIENT_PRODUCER]);
  });

  it('keeps footer entries, Junction pills, and attention distinct for matching repo, PR and basename', async () => {
    const h = createHarness();
    const left = h.checkout('left/repo');
    const right = h.checkout('right/repo');
    await h.fire('session_start');
    const a = await h.add(left.cwd);
    const b = await h.add(right.cwd);
    await h.waitForText(a, '✅ #7 Ready');
    await h.waitForText(b, '✅ #7 Ready');
    expect(a.label).not.toBe(b.label);
    expect(h.pill(a)).toBe(`✅ [PR #7](${url(7)}) Ready`);
    expect(h.pill(b)).toBe(`✅ [PR #7](${url(7)}) Ready`);
    expect(h.callsFor(left.cwd)[0]?.[0]).toMatchObject({ mode: 'ambient', cwd: left.cwd });
    expect(h.callsFor(right.cwd)[0]?.[0]).toMatchObject({ mode: 'ambient', cwd: right.cwd });

    h.setStatus.mockClear();
    h.onEvent.mockClear();
    left.state.read = () => found(7, left.state.branch, 'failing');
    await tick();
    await h.waitForText(a, '❌ #7 Checks failing');
    await vi.waitFor(() => expect(h.callsFor(right.cwd)).toHaveLength(2), { interval: 1 });
    expect(h.setStatus).not.toHaveBeenCalledWith(h.key(b), expect.anything());
    expect(h.onEvent.mock.calls.filter(([event]) => event === NOTIFY)).toEqual([
      [
        NOTIFY,
        expect.objectContaining({
          producer: `pi-${h.key(a)}`,
          subtitle: 'team/repo PR #7',
          body: 'team/repo PR #7 · ❌ Required checks are failing',
        }),
      ],
    ]);
    await h.execute({ action: 'remove', cwd: a.cwd });
    expect(h.pill(a)).toBeUndefined();
    expect(h.text(a)).toBeUndefined();
    expect(h.pill(b)).toBe(`✅ [PR #7](${url(7)}) Ready`);
    expect(h.text(b)).toBe('✅ #7 Ready');
  });

  it('only names repositories while a PR number is shared across repositories', async () => {
    const h = createHarness();
    const left = h.checkout('left');
    const right = h.checkout('right');
    right.state.read = () => found(7, right.state.branch, 'passing', 'team/other');
    await h.fire('session_start');
    const a = await h.add(left.cwd);
    await h.waitForText(a, '✅ #7 Ready');
    const b = await h.add(right.cwd);
    await h.waitForText(b, '✅ #7 Ready · team/other');
    expect(h.text(a)).toBe('✅ #7 Ready · team/repo');
    expect(h.pill(a)).toBe(`✅ [PR #7](${url(7)}) Ready · team/repo`);
    expect(h.pill(b)).toBe(`✅ [PR #7](${url(7, 'team/other')}) Ready · team/other`);

    await h.execute({ action: 'remove', cwd: b.cwd });
    expect(h.text(a)).toBe('✅ #7 Ready');
    expect(h.pill(a)).toBe(`✅ [PR #7](${url(7)}) Ready`);

    h.ambient.state.branch = 'ambient-other';
    h.ambient.state.read = () => found(7, h.ambient.state.branch, 'passing', 'team/other');
    await h.fire('turn_end');
    expect(h.footer.get(AMBIENT)).toBe('✅ #7 Ready');
    expect(h.text(a)).toBe('✅ #7 Ready · team/repo');
    expect(h.pill(a)).toBe(`✅ [PR #7](${url(7)}) Ready · team/repo`);

    h.ambient.state.branch = 'ambient-no-pr';
    h.ambient.state.read = () => ({ kind: 'absent' });
    await h.fire('turn_end');
    expect(h.text(a)).toBe('✅ #7 Ready');
    expect(h.pill(a)).toBe(`✅ [PR #7](${url(7)}) Ready`);
  });

  it('follows a directory through no PR, a different checked-out branch, and a lost path', async () => {
    const h = createHarness();
    const side = h.checkout('side');
    side.state.read = () => ({ kind: 'absent' });
    await h.fire('session_start');
    const target = await h.add(side.cwd);
    await h.waitForText(target, `❔ No PR · ${target.label}`);
    expect(h.pill(target)).toBeUndefined();
    side.state.branch = 'feature/new';
    side.state.read = () => found(9, side.state.branch);
    await tick();
    await h.waitForText(target, '✅ #9 Ready');
    expect(h.exec).toHaveBeenCalledWith(
      'git',
      ['branch', '--show-current'],
      expect.objectContaining({ cwd: side.cwd }),
    );
    rmSync(side.cwd, { recursive: true });
    await tick();
    await h.waitForText(target, `❔ Unknown · ${target.label}`);
    expect(h.pill(target)).toBe(`❔ Unknown · ${target.label}`);
    expect((await h.execute({ action: 'remove', cwd: target.cwd })).targets).toEqual([]);
    expect(h.pill(target)).toBeUndefined();
  });

  it('uses the registered subdirectory for Git probes and the provider, but not for on-demand reads', async () => {
    const h = createHarness();
    const root = h.checkout('root', 80);
    const subdir = h.checkout('root/subdir', 81);
    subdir.state.root = root.cwd;
    await h.fire('session_start');
    const target = await h.add(subdir.cwd);
    await h.waitForText(target, '✅ #81 Ready');
    expect(target.cwd).toBe(subdir.cwd);
    expect(h.exec).toHaveBeenCalledWith(
      'git',
      ['branch', '--show-current'],
      expect.objectContaining({ cwd: subdir.cwd }),
    );
    expect(h.callsFor(subdir.cwd)[0]?.[0]).toMatchObject({ mode: 'ambient', cwd: subdir.cwd });
    expect(h.callsFor(root.cwd)).toHaveLength(0);

    const status = await h.statusTool.execute('test', {}, undefined, undefined, {
      cwd: subdir.cwd,
    });
    expect(status.details.pr?.number).toBe(80);
    expect(h.callsFor(root.cwd)[0]?.[0]).toMatchObject({ mode: 'ambient', cwd: root.cwd });
  });

  it('withdraws removed and cleared targets despite delayed results and immediate re-adds', async () => {
    const h = createHarness();
    const side = h.checkout('side');
    await h.fire('session_start');
    const first = await h.add(side.cwd);
    await h.waitForText(first, '✅ #7 Ready');
    const stale = deferred();
    side.state.read = () => stale.promise;
    await tick();
    await vi.waitFor(() => expect(h.callsFor(side.cwd)).toHaveLength(2), { interval: 1 });
    const staleSignal = h.exec.mock.calls
      .filter(([, , options]) => options?.cwd === side.cwd)
      .at(-1)?.[2]?.signal;
    await h.execute({ action: 'remove', cwd: side.cwd });
    expect(staleSignal?.aborted).toBe(true);
    expect(h.text(first)).toBeUndefined();
    expect(h.pill(first)).toBeUndefined();
    side.state.read = () => found(8, side.state.branch);
    const current = await h.add(side.cwd);
    await h.waitForText(current, '✅ #8 Ready');
    stale.resolve(found(99, side.state.branch));
    await tick(0);
    expect(h.text(first)).toBeUndefined();
    expect(h.text(current)).toBe('✅ #8 Ready');
    expect(h.pill(first)).toBeUndefined();
    expect(h.pill(current)).toContain(url(8));

    const staleAfterClear = deferred();
    side.state.read = () => staleAfterClear.promise;
    const waiting = await h.add(h.checkout('waiting', 11).cwd);
    await h.waitForText(waiting, '✅ #11 Ready');
    await tick();
    await vi.waitFor(() => expect(h.callsFor(side.cwd)).toHaveLength(4), { interval: 1 });
    await h.execute({ action: 'clear' });
    staleAfterClear.resolve(found(99, side.state.branch));
    await tick(0);
    expect([...h.footer.keys()]).toEqual([AMBIENT]);
    expect([...h.cmux.keys()]).toEqual([AMBIENT_PRODUCER]);
  });

  it.each(['new', 'resume', 'reload', 'fork'])(
    'clears the old runtime on %s and rejects late writes',
    async (reason) => {
      const h = createHarness();
      const side = h.checkout('side');
      await h.fire('session_start', 'startup');
      const first = await h.add(side.cwd);
      await h.waitForText(first, '✅ #7 Ready');
      const stale = deferred();
      side.state.read = () => stale.promise;
      await tick();
      await vi.waitFor(() => expect(h.callsFor(side.cwd)).toHaveLength(2), { interval: 1 });
      await h.fire('session_shutdown', reason);
      expect(h.text(first)).toBeUndefined();
      expect(h.pill(first)).toBeUndefined();
      await h.fire('session_start', reason);
      expect((await h.execute({ action: 'list' })).targets).toEqual([]);
      side.state.read = () => found(8, side.state.branch);
      const current = await h.add(side.cwd);
      await h.waitForText(current, '✅ #8 Ready');
      stale.resolve(found(99, side.state.branch));
      await tick(0);
      expect(h.text(first)).toBeUndefined();
      expect(h.pill(first)).toBeUndefined();
      expect(h.text(current)).toBe('✅ #8 Ready');
      expect(h.pill(current)).toContain(url(8));
    },
  );

  it('uses bounded independent slots, times out hangs, and gives ambient and other directories progress', async () => {
    const h = createHarness();
    const one = h.checkout('hanging');
    const two = h.checkout('slow');
    const broken = h.checkout('broken');
    const good = h.checkout('good');
    const stuck = deferred();
    const slow = deferred();
    one.state.read = () => stuck.promise;
    two.state.read = () => slow.promise;
    broken.state.read = () => {
      throw new Error('Provider failed');
    };
    await h.fire('session_start');
    const a = await h.add(one.cwd);
    const b = await h.add(two.cwd);
    await vi.waitFor(
      () => {
        expect(h.callsFor(one.cwd)).toHaveLength(1);
        expect(h.callsFor(two.cwd)).toHaveLength(1);
      },
      { interval: 1 },
    );
    const c = await h.add(broken.cwd);
    const d = await h.add(good.cwd);
    await h.waitForText(c, `❔ Unknown · ${c.label}`);
    await h.waitForText(d, '✅ #7 Ready');
    expect(h.text(a)).toBeUndefined();
    expect(h.text(b)).toBeUndefined();

    h.ambient.state.branch = 'changed';
    h.ambient.state.read = () => found(2, 'changed');
    await h.fire('turn_end');
    expect(h.footer.get(AMBIENT)).toBe('✅ #2 Ready');
    expect(h.text(a)).toBeUndefined();
    slow.resolve(found(7, two.state.branch));
    await h.waitForText(b, '✅ #7 Ready');
    await tick(TIMEOUT);
    await h.waitForText(a, `❔ Unknown · ${a.label}`);
    broken.state.read = () => found(9, broken.state.branch);
    good.state.read = () => found(10, good.state.branch);
    await tick();
    await h.waitForText(c, '✅ #9 Ready');
    await h.waitForText(d, '✅ #10 Ready');
    expect(h.callsFor(one.cwd)).toHaveLength(1);
    one.state.read = () => found(100, one.state.branch);
    stuck.resolve(found(99, one.state.branch));
    await h.waitForText(a, '✅ #100 Ready');
    expect(h.onEvent.mock.calls).not.toContainEqual([
      STATUS,
      expect.objectContaining({
        statuses: [expect.objectContaining({ value: expect.stringContaining(url(99)) })],
      }),
    ]);
  });

  it('reserves capacity for admitted targets and releases retired slots only on settlement', async () => {
    const h = createHarness();
    const healthy = h.checkout('healthy');
    await h.fire('session_start');
    const survivor = await h.add(healthy.cwd);
    await h.waitForText(survivor, '✅ #7 Ready');
    const retired: ReturnType<typeof deferred>[] = [];
    cleanup.push(async () => {
      retired.forEach(({ resolve }) => resolve({ kind: 'absent' }));
      await tick(0);
    });
    for (let i = 0; i < 15; i++) {
      const stuck = h.checkout(`stuck-${i}`);
      const pending = deferred();
      retired.push(pending);
      stuck.state.read = () => pending.promise;
      const target = await h.add(stuck.cwd);
      await vi.waitFor(() => expect(h.callsFor(stuck.cwd)).toHaveLength(1), { interval: 1 });
      if (i === 0) {
        await tick(TIMEOUT);
        await h.waitForText(target, `❔ Unknown · ${target.label}`);
      }
      await h.execute({ action: 'remove', cwd: stuck.cwd });
      expect(h.text(target)).toBeUndefined();
      expect(h.pill(target)).toBeUndefined();
    }

    const next = h.checkout('next', 8);
    await expect(h.add(next.cwd)).rejects.toThrow(/capacity is full.*retry/i);
    expect(h.callsFor(next.cwd)).toHaveLength(0);
    expect((await h.execute({ action: 'list' })).targets).toEqual([survivor]);
    healthy.state.read = () => found(10, healthy.state.branch);
    await tick();
    await h.waitForText(survivor, '✅ #10 Ready');
    retired[0]!.resolve(found(99, 'stale'));
    await tick(0);
    const replacement = await h.add(next.cwd);
    await h.waitForText(replacement, '✅ #8 Ready');
    expect([...h.footer.keys()]).toEqual([AMBIENT, h.key(survivor), h.key(replacement)]);
  });

  it('never lets monitored blockers participate in ambient auto-repair or change on-demand status', async () => {
    const h = createHarness();
    const extra = h.checkout('side', 8);
    extra.state.read = () => found(8, extra.state.branch, 'failing');
    await h.fire('session_start');
    await h.command.handler('auto', h.ctx);
    expect(h.footer.get(AMBIENT)).toBe('✅ #1 Ready · Auto');
    const target = await h.add(extra.cwd);
    await h.waitForText(target, '❌ #8 Checks failing');
    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.footer.get(AMBIENT)).toBe('✅ #1 Ready · Auto');
    const status = await h.statusTool.execute('test', {}, undefined, undefined, h.ctx);
    expect(status.details).toMatchObject({ pr: { number: 1 } });
    expect(h.footer.get(AMBIENT)).toBe('✅ #1 Ready · Auto');

    h.ambient.state.read = () => found(1, h.ambient.state.branch, 'failing');
    await tick();
    await vi.waitFor(() => expect(h.sendUserMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    expect(h.sendUserMessage.mock.calls[0]?.[0]).toContain(url(1));
    expect(h.sendUserMessage.mock.calls[0]?.[0]).not.toContain(url(8));
  });

  it.each(['rpc', 'print', 'json'] as const)(
    'uses only the applicable presentation surfaces in %s',
    async (mode) => {
      const h = createHarness(mode);
      const side = h.checkout('side');
      await h.fire('session_start');
      const target = await h.add(side.cwd);
      if (mode === 'rpc') await h.waitForText(target, '✅ #7 Ready');
      else {
        await tick();
        expect(h.callsFor(side.cwd)).toHaveLength(0);
        expect(h.text(target)).toBeUndefined();
      }
      expect(h.onEvent.mock.calls.some(([event]) => event === STATUS || event === NOTIFY)).toBe(
        false,
      );
    },
  );
});
