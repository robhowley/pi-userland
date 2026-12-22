import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { harness, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';
import { sdkRoom } from './sdk-test-room.ts';

test.each(['ordinary run', 'retried run'])(
  '24 busy Returns reach Pi in arrival order while a follow-up has its own lane (%s)',
  async (kind) => {
    await setupBoard();
    await harness.configureLocalProvider();
    await harness.startBoard();
    const c = await harness.chord();
    const file = (name: string) => path.join(harness.root, name);
    const requests: Promise<unknown>[] = [];
    try {
      await Promise.all(['input-gate', 'turn-gate'].map((k) => fs.writeFile(file(k), '')));
      await c.send({ channel: 'lobby', text: '/open work' });
      const room = await waitFor(
        () => c.board.channels.value.find((r) => r.name === 'work' && r.online),
        'online',
      );
      const send = (text: string) =>
        c.send({ channel: 'work', view: room.controlView, generation: room.generation, text });
      expect(await send(kind === 'ordinary run' ? 'SMOKE-GATE' : 'SMOKE-RETRY')).toMatchObject({
        ok: true,
      });
      if (kind === 'retried run')
        await waitFor(
          () => fs.stat(file('retry-running')).catch(() => false),
          'native provider retry',
          10000,
        );
      await waitFor(() => c.board.channels.value.some((r) => r.name === 'work' && r.busy), 'busy');
      const entries = async () =>
        (await fs.readFile(file('inputs.jsonl'), 'utf8').catch(() => ''))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      const texts = Array.from({ length: 24 }, (_, i) => 'Return ' + i);
      let settled = 0;
      for (const text of [...texts, '/followup afterwards'])
        requests.push(send(text).finally(() => settled++));
      await waitFor(
        async () => (await entries()).some(({ mode }) => mode === 'followUp'),
        'follow-up enters its native lane without waiting for the gated Return',
      );
      expect(await entries()).toEqual([
        { text: texts[0], mode: 'steer' },
        { text: 'afterwards', mode: 'followUp' },
      ]);
      expect(settled).toBe(0);
      // Outstanding admission includes both the native preflights and the local waiters.
      for (let i = 24; i < 31; i++) requests.push(send('Return ' + i));
      expect(await send('Return 31')).toMatchObject({ ok: false, error: 'capacity' });
      await fs.unlink(file('input-gate'));
      for (const receipt of await Promise.all(requests))
        expect(receipt).toMatchObject({ ok: true, promptAccepted: true, disposition: 'queued' });
      expect(
        (await entries()).filter(({ mode }) => mode === 'steer').map(({ text }) => text),
      ).toEqual(Array.from({ length: 31 }, (_, i) => 'Return ' + i));
      expect(await send('/clearqueue')).toMatchObject({ ok: true, steering: 31, followUp: 1 });
    } finally {
      await Promise.all(['input-gate', 'turn-gate'].map((k) => fs.rm(file(k), { force: true })));
      await Promise.allSettled(requests);
      await c.close();
    }
  },
  20000,
);

test.each(['prompt', 'followup'])(
  'losing the submitting Chord connection does not replay the guest %s or switch its session',
  async (mode) => {
    const { c, h, send, member, target, rows } = await sdkRoom({
      shared: true,
      configure: async (h) => {
        await fs.writeFile(
          path.join(h.env.PI_CODING_AGENT_DIR, 'extensions', 'gate.ts'),
          `
      import fs from 'node:fs';import {join} from 'node:path';import {setTimeout as delay} from 'node:timers/promises';
      export default function(pi){pi.on('input',async e=>{if(e.text!=='SMOKE-R')return;
        const root=process.env.TMPDIR;fs.appendFileSync(join(root,'arrivals'),'R');
        while(!fs.existsSync(join(root,'release')))await delay(5);
      });}`,
        );
      },
    });
    const sender = await h.chord(),
      fence = target('review'),
      submissionId = '9'.repeat(32);
    const gate = path.join(h.root, 'turn-gate');
    if (mode === 'followup') {
      await fs.writeFile(gate, '');
      expect(await send('review: SMOKE-GATE', 'review')).toMatchObject({ ok: true });
      await waitFor(() => member('review').busy, 'native run active before follow-up');
    }
    const reply = sender
      .send({
        ...fence,
        submissionId,
        text: (mode === 'followup' ? '/followup ' : '') + 'review: SMOKE-R',
      })
      .catch(() => undefined);
    try {
      await waitFor(
        () => fs.stat(path.join(h.root, 'arrivals')).catch(() => false),
        'actual native preflight before receipt',
      );
      expect(await send('/new review', 'review')).toMatchObject({ ok: false, error: 'busy' });
      expect(member('review').generation).toBe(fence.generation);
      sender.socket.terminate();
      await sender.close();
      await fs.writeFile(path.join(h.root, 'release'), '');
      await waitFor(
        () => rows().some((r) => r.submissionId === submissionId),
        'exact receipt committed after disconnect',
      );
      await fs.rm(gate, { force: true });
      await waitFor(
        () => rows().some((r) => r.text === 'Fresh review reply') && !member('review').busy,
        'native turn finished despite client loss',
      );
      const reconnect = await h.chord();
      try {
        const log = (await reconnect.transcript('work')).rows.value;
        expect(log.filter((r) => r.submissionId === submissionId)).toEqual([
          expect.objectContaining({
            text: 'SMOKE-R',
            targetMemberId: fence.memberId,
            generation: fence.generation,
          }),
        ]);
        expect(log.filter((r) => r.text === 'Fresh review reply')).toEqual([
          expect.objectContaining({ senderMemberId: fence.memberId }),
        ]);
      } finally {
        await reconnect.close();
      }
      expect(await fs.readFile(path.join(h.root, 'arrivals'), 'utf8')).toBe('R');
      expect(await c.send({ ...fence, text: '/session review' })).toMatchObject({
        ok: true,
        sessionStatus: { pending: 0, nick: 'review' },
      });
    } finally {
      await fs.writeFile(path.join(h.root, 'release'), '');
      await fs.rm(gate, { force: true });
      await sender.close();
      await reply;
    }
  },
  20000,
);

test('an earlier native refusal does not cancel, duplicate or relabel a waiting Return', async () => {
  const { h, send, rows } = await sdkRoom({
    configure: async (h) => {
      const dir = h.env.PI_CODING_AGENT_DIR;
      // No model exists for the first preflight. Activate the local provider only when B resumes.
      await fs.rename(
        path.join(dir, 'extensions/provider.ts'),
        path.join(dir, 'local-provider.ts'),
      );
      await fs.writeFile(
        path.join(dir, 'extensions/overlap.ts'),
        `
      import fs from 'node:fs';
      import {join} from 'node:path';
      import {setTimeout as delay} from 'node:timers/promises';
      import local from '../local-provider.ts';
      export default function(pi) {
        let activate;
        local({...pi, registerProvider(name, config) { activate=()=>pi.registerProvider(name,config); }});
        pi.on('input', async (event,ctx)=>{
          const key=event.text === 'rejected A' ? 'A' : event.text === 'SMOKE-R' ? 'B' : null;
          if (!key) return;
          const file=s=>join(process.env.TMPDIR,s+key);
          fs.writeFileSync(file('entered-'),'');
          while(!fs.existsSync(file('release-'))) await delay(5);
          if(key==='B') {
            activate();
            await pi.setModel(ctx.modelRegistry.find('board-proof','markers'));
          }
        });
      }
    `,
      );
    },
  });
  const file = (name: string) => path.join(h.root, name);
  const entered = (key: string) =>
    waitFor(() => fs.stat(file('entered-' + key)).catch(() => false), 'native input ' + key);
  const a = send('rejected A');
  await entered('A');
  const b = send('SMOKE-R');
  try {
    expect(await send('/session')).toMatchObject({ ok: true });
    await expect(fs.stat(file('entered-B'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(file('release-A'), '');
    expect(await a).toMatchObject({ ok: false, error: 'failed' });
    await entered('B');
    expect(rows().some((r) => r.text === 'rejected A' || r.text === 'SMOKE-R')).toBe(false);
    await fs.writeFile(file('release-B'), '');
    expect(await b).toMatchObject({ ok: true, promptAccepted: true, disposition: 'started' });
    await waitFor(
      () => rows().some((r) => r.assistant && r.text === 'Fresh review reply'),
      'B settled',
    );
    expect(
      rows()
        .filter((r) => r.text === 'SMOKE-R' || r.text === 'Fresh review reply')
        .map((r) => r.text),
    ).toEqual(['SMOKE-R', 'Fresh review reply']);
    expect(rows().some((r) => r.text === 'rejected A')).toBe(false);
    const branch = (await send('/export --jsonl')) as { content: string };
    const users = branch.content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.message?.role === 'user');
    expect(users.map((r) => r.message.content[0].text)).toEqual(['SMOKE-R']);
  } finally {
    await Promise.all(['release-A', 'release-B'].map((n) => fs.writeFile(file(n), '')));
    await Promise.allSettled([a, b]);
  }
}, 20000);
