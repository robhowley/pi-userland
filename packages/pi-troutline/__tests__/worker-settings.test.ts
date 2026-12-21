import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { startBoard } from '../server/board.mjs';
import { RoomBoard } from '../server/contracts.mjs';
import { waitFor } from './harness.mjs';

test('native model changes invalidate old thinking choices only when the model changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pts-'));
  const home = join(root, 'home'),
    agent = join(root, 'agent'),
    work = join(root, 'work');
  let server: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await Promise.all([
      mkdir(home),
      mkdir(work),
      mkdir(join(agent, 'extensions'), { recursive: true }),
    ]);
    const provider = await readFile(
      new URL('./smoke-shared-provider.mjs', import.meta.url),
      'utf8',
    );
    await writeFile(
      join(agent, 'extensions/provider.ts'),
      provider.replace('reasoning: false,', 'reasoning: true,'),
    );
    await writeFile(
      join(agent, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'board-proof',
        defaultModel: 'markers',
        defaultThinkingLevel: 'off',
      }),
    );
    // Do not start native Pi with inherited credentials, settings or project resources.
    for (const key of Object.keys(process.env))
      if (!['PATH', 'SYSTEMROOT', 'TMPDIR', 'LANG', 'NODE_OPTIONS'].includes(key))
        vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries({
      HOME: home,
      USERPROFILE: home,
      CFFIXED_USER_HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      XDG_STATE_HOME: home,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: '1',
    }))
      vi.stubEnv(key, value);

    server = await startBoard({ dataDir: join(root, 'board'), port: 0 });
    expect([8787, 8788]).not.toContain((await server.app.http.listening(ctx)).port);
    const board = await server.app.host.get(RoomBoard, {}, ctx);
    expect(
      await board.send({ channel: 'lobby', text: '/open work --cwd ' + JSON.stringify(work) }, ctx),
    ).toMatchObject({ ok: true });
    const room = () => {
      const r = board.channels.value.find((room) => room.name === 'work');
      return r && 'queuedPromptIds' in r && 'generation' in r ? r : undefined;
    };
    const ready = await waitFor(
      () => {
        const r = room();
        return r?.online && !r.startup && r;
      },
      'native worker ready',
      10000,
    );
    const send = (text: string, choice?: string) => {
      const { generation, controlView: view } = room()!;
      return board.send(
        { channel: 'work', generation, view, text, ...(choice ? { choice } : {}) },
        ctx,
      );
    };
    const pick = async (command: string, label: string) => {
      const offer = (await send(command)) as { choices?: { value: string; label: string }[] };
      const option = offer.choices?.find((o) => o.label === label);
      if (!option) throw Error('Missing ' + command + ' option: ' + label);
      return option.value;
    };
    async function model(id: string, choice?: string) {
      expect(await send(choice ? '/model' : '/model board-proof/' + id, choice)).toMatchObject({
        ok: true,
      });
      await waitFor(() => room()?.readout?.modelId === id, 'native model ' + id);
      expect(room()?.generation).toBe(ready.generation);
    }
    async function branch() {
      const result = (await send('/export --jsonl')) as { content: string };
      const [header, ...entries] = result.content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(header).toMatchObject({ type: 'session', id: ready.generation });
      return entries;
    }

    const stale = await pick('/thinking', 'medium');
    await model('text-only');
    await model('markers');
    const before = await branch();
    expect(
      before
        .filter((e) => e.type === 'model_change')
        .slice(-2)
        .map((e) => e.modelId),
    ).toEqual(['text-only', 'markers']);
    expect(await send('/thinking', stale)).toEqual({ ok: false, error: 'stale' });
    expect(await send('/session')).toMatchObject({ sessionStatus: { level: 'off' } });
    expect(await branch()).toEqual(before);

    const fresh = await pick('/thinking', 'medium');
    expect(await send('/model board-proof/missing')).toEqual({
      ok: false,
      error: 'settings-empty',
    });
    await model('markers'); // A same-model selection succeeds but does not invalidate the offer.
    expect(await send('/thinking', fresh)).toMatchObject({ ok: true, level: 'medium' });
    expect(await send('/thinking', fresh)).toEqual({ ok: false, error: 'stale' });
    expect(await send('/session')).toMatchObject({ sessionStatus: { level: 'medium' } });

    const modelChoice = await pick('/model', 'board-proof/text-only');
    // A model choice names an explicit model; it does not depend on the active one.
    await model('text-only');
    await model('markers');
    await model('text-only', modelChoice);
  } finally {
    try {
      await server?.close();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20000);
