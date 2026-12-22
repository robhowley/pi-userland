import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { waitFor } from './harness.mjs';
import { png } from './screenshot-fixtures.mjs';
import { sdkRoom } from './sdk-test-room.ts';

async function admissionRoom() {
  const fixture = await sdkRoom({
    shared: true,
    configure: async (h) => {
      await fs.writeFile(
        path.join(h.env.PI_CODING_AGENT_DIR, 'extensions', 'admission-gates.ts'),
        `
          import fs from 'node:fs';
          import {join} from 'node:path';
          import {setTimeout as delay} from 'node:timers/promises';
          async function gate(name) {
            const file = join(process.env.TMPDIR, name);
            fs.appendFileSync(file + '.entered', '1');
            while (fs.existsSync(file)) await delay(5);
          }
          export default function(pi) {
            pi.on('agent_settled', () => gate('settled'));
            pi.on('input', e => {
              if (e.text === 'SMOKE-R') return gate('first-input');
              if (e.text === 'SMOKE-S') return gate('second-input');
            });
          }
        `,
      );
    },
  });
  const { h, c, send, member, target } = fixture;
  const file = (name: string) => path.join(h.root, name);
  const hold = (...names: string[]) => Promise.all(names.map((n) => fs.writeFile(file(n), '')));
  const release = (...names: string[]) =>
    Promise.all(names.map((n) => fs.rm(file(n), { force: true })));
  const visits = (name: string) => fs.readFile(file(name + '.entered'), 'utf8').catch(() => '');
  const entered = (name: string) => waitFor(() => visits(name), 'native gate ' + name);
  const say = (text: string) => send('review: ' + text, 'review');
  const users = async () => {
    await waitFor(() => !member('review').busy && !fixture.room().queuedPromptIds.length, 'idle');
    const branch = (await send('/export --jsonl review', 'review')) as { content: string };
    expect(branch).toMatchObject({ ok: true });
    return branch.content
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.message?.role === 'user')
      .map(({ message: { content } }) => [
        content[0].text,
        content.some((b: { type: string }) => b.type === 'image'),
      ]);
  };
  const image = async () => {
    const token = (
      await fs.readFile(path.join(h.env.PI_TROUTLINE_DIR, 'owner-token'), 'utf8')
    ).trim();
    const response = await fetch(h.url + '/troutline/screenshot', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ ...target('review'), text: 'review: SMOKE-IMAGE', image: png }),
      signal: AbortSignal.timeout(10000),
    });
    return response.json();
  };
  const start = async () => {
    expect(await say('SMOKE-GATE')).toMatchObject({ ok: true, disposition: 'started' });
    await waitFor(() => member('review').busy, 'active guest run');
  };
  return { ...fixture, hold, release, visits, entered, say, users, image, start, c };
}

test('two same-socket gated Returns are accepted as steering in native arrival order', async () => {
  const f = await admissionRoom();
  const pending: Promise<unknown>[] = [];
  try {
    await f.hold('turn-gate', 'first-input', 'second-input');
    await f.start();
    const a = f.say('SMOKE-R');
    pending.push(a);
    await f.entered('first-input');
    const b = f.say('SMOKE-S');
    pending.push(b);
    // Round-trip the same socket while the earlier admission is still gated.
    expect(await f.send('/session review', 'review')).toMatchObject({ ok: true });
    expect(await f.visits('second-input')).toBe('');
    await f.release('first-input');
    expect(await a).toMatchObject({ ok: true, promptAccepted: true, disposition: 'queued' });
    await f.entered('second-input');
    await f.release('second-input');
    expect(await b).toMatchObject({ ok: true, promptAccepted: true, disposition: 'queued' });
    expect(await f.send('/session review', 'review')).toMatchObject({
      sessionStatus: { pending: 2, busy: true },
    });
    await f.release('turn-gate');
    expect(await f.users()).toEqual([
      ['SMOKE-GATE', false],
      ['SMOKE-R', false],
      ['SMOKE-S', false],
    ]);
  } finally {
    await f.release('turn-gate', 'first-input', 'second-input');
    await Promise.allSettled(pending);
  }
}, 20000);

test.each(['accept', 'clear'])(
  'a Return received during native settlement waits before a later screenshot (%s)',
  async (action) => {
    const f = await admissionRoom();
    const pending: Promise<unknown>[] = [];
    try {
      expect(await f.send('/reload review', 'review')).toMatchObject({ ok: true });
      await f.hold('settled', 'first-input');
      await f.start();
      await f.entered('settled');
      const earlier = f.say('SMOKE-R');
      pending.push(earlier);
      expect(await f.send('/session review', 'review')).toMatchObject({ ok: true });
      expect(await f.visits('first-input')).toBe('');
      expect(await f.image()).toMatchObject({
        ok: true,
        disposition: 'queued',
        promptAccepted: false,
      });
      if (action === 'clear') {
        expect(await f.send('/clearqueue review', 'review')).toMatchObject({
          ok: true,
          boardDropped: 1,
          alreadyDispatched: 0,
          workerDropped: 1,
          workerInFlight: 0,
        });
        expect(await earlier).toMatchObject({ ok: false, error: 'cancelled' });
        await f.release('settled');
        expect(await f.users()).toEqual([['SMOKE-GATE', false]]);
        expect(await f.visits('first-input')).toBe('');
        expect(f.rows().some((r) => r.presentation === 'screenshot')).toBe(false);
        return;
      }
      await f.release('settled');
      await f.entered('first-input');
      expect(f.rows().some((r) => r.presentation === 'screenshot')).toBe(false);
      await f.release('first-input');
      expect(await earlier).toMatchObject({ ok: true, promptAccepted: true });
      await waitFor(() => f.rows().some((r) => r.text === 'Image received'), 'image reply');
      expect(await f.users()).toEqual([
        ['SMOKE-GATE', false],
        ['SMOKE-R', false],
        ['SMOKE-IMAGE', true],
      ]);
      expect(
        f
          .rows()
          .filter((r) => r.text === 'SMOKE-R' || r.presentation === 'screenshot')
          .map((r) => r.text),
      ).toEqual(['SMOKE-R', 'SMOKE-IMAGE\n[image attached]']);
    } finally {
      await f.release('settled', 'first-input');
      await Promise.allSettled(pending);
    }
  },
  20000,
);

test.each(['/clearqueue', '/stop'])(
  '%s drops a worker waiter without claiming to recall the native preflight',
  async (action) => {
    const f = await admissionRoom();
    const pending: Promise<unknown>[] = [];
    try {
      await f.hold('turn-gate', 'first-input');
      await f.start();
      const a = f.say('SMOKE-R');
      pending.push(a);
      await f.entered('first-input');
      const b = f.say('SMOKE-S');
      pending.push(b);
      expect(await f.send('/new review', 'review')).toMatchObject({ ok: false, error: 'busy' });
      const control = f.send(action + ' review', 'review');
      pending.push(control);
      expect(await b).toMatchObject({ ok: false, error: 'cancelled' });
      if (action === '/stop') await f.release('turn-gate');
      expect(await control).toMatchObject({ ok: true, workerDropped: 1, workerInFlight: 1 });
      await f.release('first-input');
      expect(await a).toMatchObject({
        ok: true,
        promptAccepted: true,
        disposition: action === '/stop' ? 'started' : 'queued',
      });
      await f.release('turn-gate');
      expect(await f.users()).toEqual([
        ['SMOKE-GATE', false],
        ['SMOKE-R', false],
      ]);
      expect(await f.visits('second-input')).toBe('');
    } finally {
      await f.release('turn-gate', 'first-input');
      await Promise.allSettled(pending);
    }
  },
  20000,
);

test('reconnecting does not replay two previously dispatched Returns, including the worker waiter', async () => {
  const f = await admissionRoom();
  const sender = await f.h.chord();
  const pending: Promise<unknown>[] = [];
  const fence = f.target('review');
  const ids = ['1'.repeat(32), '2'.repeat(32)] as const;
  const say = (text: string, submissionId: string) =>
    sender.send({ ...fence, text: 'review: ' + text, submissionId }).catch(() => undefined);
  try {
    await f.hold('turn-gate', 'first-input');
    await f.start();
    pending.push(say('SMOKE-R', ids[0]));
    await f.entered('first-input');
    pending.push(say('SMOKE-S', ids[1]));
    expect(await sender.send({ ...fence, text: '/session review' })).toMatchObject({ ok: true });
    expect(await f.visits('second-input')).toBe('');
    sender.socket.terminate();
    await sender.close();
    await f.release('first-input');
    await waitFor(
      () => f.rows().filter((r) => ids.some((id) => id === r.submissionId)).length === 2,
      'both receipts committed after disconnect',
    );
    await f.release('turn-gate');
    expect(await f.users()).toEqual([
      ['SMOKE-GATE', false],
      ['SMOKE-R', false],
      ['SMOKE-S', false],
    ]);
    const reconnect = await f.h.chord();
    try {
      const log = (await reconnect.transcript('work')).rows.value;
      for (const id of ids)
        expect(log.filter((r) => r.submissionId === id)).toEqual([
          expect.objectContaining({ generation: fence.generation, targetMemberId: fence.memberId }),
        ]);
      expect(await f.visits('first-input')).toBe('1');
      expect(await f.visits('second-input')).toBe('1');
    } finally {
      await reconnect.close();
    }
  } finally {
    await f.release('turn-gate', 'first-input');
    await sender.close();
    await Promise.allSettled(pending);
  }
}, 20000);
