// node __tests__/smoke-worker-ui.mjs <absolute Pi dist/cli.js> [another absolute entry]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { supportsWorkerSessionCommands } from '../server/control-protocol.mjs';
import { setup, waitFor } from './harness.mjs';

const entries = process.argv.slice(2);
assert(entries.length && entries.every(path.isAbsolute), 'Pass absolute Pi Node CLI entries');

for (const entry of entries) {
  const harness = await setup();
  let board;
  const records = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  try {
    // The harness constructs the environment; do not inherit PI_PACKAGE_DIR or credentials.
    const probe = harness.launch(process.execPath, [entry, '--version']);
    let version = '';
    probe.child.stdout.setEncoding('utf8').on('data', (chunk) => {
      version += chunk;
    });
    assert.equal(await probe.closed, 0, probe.stderr());
    version = version.trim();
    assert.match(version, /^1\.(?:[2-9]|\d{2,})\.\d+$/);
    console.log(`Pi ${version}: ${entry}`);

    const extensions = path.join(harness.env.PI_CODING_AGENT_DIR, 'extensions');
    const signalFile = path.join(harness.root, 'signal');
    const resultFile = path.join(harness.root, 'extension-result');
    await fs.mkdir(extensions);
    await fs.writeFile(
      path.join(extensions, 'worker-ui.ts'),
      `
      import fs from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const record = (outcome, ok) => fs.appendFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ outcome, ok }) + '\\n');
      export default function(pi) {
        pi.on('session_start', async (event, ctx) => {
          ctx.ui.setStatus('fixture', 'isolated startup status');
          if (event.reason !== 'startup') return;
          void ctx.ui.editor('Oversize startup editor', 'x'.repeat(16385)).then(
            (value) => record('startup-oversize', value === undefined),
          );
          const answer = await ctx.ui.confirm('Startup time limit', 'Pi resolves this', { timeout: 400 });
          record('startup-timeout', answer === false);
          void ctx.ui.confirm('Startup background confirm', 'Reply after readiness').then(
            (confirmed) => record('startup-unawaited', confirmed === true),
          );
        });
        pi.on('session_before_switch', async (event, ctx) => {
          if (event.reason !== 'new') return;
          const answer = await ctx.ui.confirm('Start fresh?', 'Switch proof');
          record('switch', typeof answer === 'boolean');
          if (!answer) return { cancel: true };
        });
        pi.registerCommand('signal-proof', { handler: async (_, ctx) => {
          ctx.ui.setWidget('fixture', ['private fixture line', '<literal>']);
          ctx.ui.notify('isolated fixture notice', 'warning');
          const controller = new AbortController();
          const check = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(signalFile)})) controller.abort();
          }, 20);
          try {
            const answer = await ctx.ui.input('Awaiting an extension signal', '', { signal: controller.signal });
            record('signal', answer === undefined);
          } finally { clearInterval(check); }
        }});
        pi.registerCommand('timeout-proof', { handler: async (_, ctx) => {
          const answer = await ctx.ui.select('Timeout proof', ['not selected'], { timeout: 1000 });
          record('timeout', answer === undefined);
        }});
        pi.registerCommand('background-proof', { handler: (_, ctx) => {
          void (async () => {
            await delay(300);
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 1500);
            const answer = await ctx.ui.input('Independent signal', '', { signal: controller.signal });
            record('independent', answer === undefined);
          })();
        }});
      }
    `,
    );
    board = await harness.startBoard({ PI_TROUTLINE_HOST_CLI: entry, TEST_SESSION_TRACE: '1' });
    const channel = async () =>
      (await harness.request('/api/channels')).find((c) => c.name === 'work');
    const post = async (route, data) =>
      harness.fetchBoard(harness.url + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(12_000),
      });
    const send = async (c, text) =>
      (
        await post('/api/send', {
          channel: 'work',
          view: c?.controlView,
          generation: c?.generation,
          text,
        })
      ).json();
    const readUi = (c) =>
      harness.request(
        '/api/worker-ui?' +
          new URLSearchParams({
            channel: 'work',
            view: c.controlView,
            generation: c.generation ?? '',
            revision: String(c.uiRevision),
          }),
      );
    const reply = (c, dialog, answer) =>
      post('/api/worker-ui', {
        channel: c.name,
        view: c.controlView,
        generation: c.generation,
        token: dialog.token,
        answer,
      });
    const waiting = (title) =>
      waitFor(async () => {
        const c = await channel();
        if (!c?.waiting) return;
        const ui = await readUi(c).catch(() => null);
        return ui?.dialog && (!title || ui.dialog.title === title) && { c, ui };
      }, title || 'Pi dialog');
    const assertion = (outcome) =>
      waitFor(async () => {
        const rows = await fs.readFile(resultFile, 'utf8').catch(() => '');
        return rows
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.outcome === outcome);
      }, outcome);

    assert.equal((await send(null, '/open work')).ok, true);
    const old = await waitFor(
      async () => {
        const c = await channel();
        if (c?.status === 'startup failed') throw new Error('Pi failed the RPC handshake');
        return c?.online && c.sessionSettings && c.slashNames.includes('signal-proof') && c;
      },
      'verified worker, extension registry',
      8000,
    );
    assert.equal((await assertion('startup-timeout')).ok, true);
    const startup = await waiting('Startup background confirm');
    assert.equal(startup.c.controlView, old.controlView);
    assert.equal(startup.ui.pending, 1);
    assert.deepEqual(startup.ui.statuses, ['isolated startup status']);
    assert.equal((await assertion('startup-oversize')).ok, true);
    const startupWire = (await records()).map(({ record }) => record);
    const handshake = startupWire.findIndex(
      (r) => r.type === 'response' && r.id === 'troutline-ready' && r.success === true,
    );
    const startupReplies = startupWire.filter((r) => r.type === 'extension_ui_response');
    assert(handshake >= 0);
    assert.equal(startupReplies.length, 1);
    assert.equal(typeof startupReplies[0].id, 'string');
    assert.deepEqual(startupReplies[0], {
      type: 'extension_ui_response',
      id: startupReplies[0].id,
      cancelled: true,
    });
    assert(startupWire.indexOf(startupReplies[0]) > handshake);
    assert.equal((await reply(startup.c, startup.ui.dialog, { confirmed: true })).status, 200);
    assert.equal((await assertion('startup-unawaited')).ok, true);
    assert.equal((await channel()).waiting, false);
    console.log(
      '  startup: oversized editor cancelled after handshake; timed confirm self-resolved; unawaited confirm answered',
    );
    const supportsNew = supportsWorkerSessionCommands(version);
    if (supportsNew) {
      const veto = send(old, '/new');
      const confirm = await waiting();
      assert.equal(confirm.ui.dialog.method, 'confirm');
      await delay(4250);
      const held = await channel();
      assert(held.waiting && held.controlView === old.controlView && held.generation === null);
      assert.equal((await reply(held, confirm.ui.dialog, { confirmed: false })).status, 200);
      assert.match((await veto).error, /declined/);
      assert.equal((await channel()).controlView, old.controlView);
      assert.equal((await channel()).waiting, false);
      assert.equal((await assertion('switch')).ok, true);
      const accept = send(old, '/new');
      const second = await waiting();
      assert.equal((await reply(second.c, second.ui.dialog, { confirmed: true })).status, 200);
      const fresh = await accept;
      assert.equal(fresh.ok, true);
      const active = await channel();
      assert.equal(active.generation, fresh.generation);
      assert.notEqual(active.controlView, old.controlView);
      assert.equal((await reply(old, second.ui.dialog, { confirmed: true })).status, 409);
      assert.deepEqual((await readUi(active)).statuses, []);
      await waitFor(
        async () => (await channel()).slashNames.includes('signal-proof'),
        'fresh command registry',
      );
      console.log('  /new: held beyond 4s, veto kept view, Yes rotated generation');
    } else {
      assert.deepEqual(await send(old, '/new'), { ok: false, error: 'unsupported' });
      console.log('  /new: unavailable on this runtime');
    }

    const slash = send(await channel(), '/signal-proof');
    let dialog = await waiting();
    assert.equal(dialog.c.busy, false);
    assert.deepEqual(dialog.ui.widgets, [['private fixture line', '<literal>']]);
    assert.deepEqual(dialog.ui.notice, { severity: 'warning', text: 'isolated fixture notice' });
    await delay(4250);
    assert.equal((await channel()).waiting, true);
    await fs.writeFile(signalFile, '');
    assert.deepEqual(await slash, { ok: true });
    assert.equal((await assertion('signal')).ok, true);
    assert.equal((await channel()).waiting, false);
    assert.equal((await reply(dialog.c, dialog.ui.dialog, { value: 'late reply' })).status, 409);

    const timeout = send(await channel(), '/timeout-proof');
    await waiting();
    assert.deepEqual(await timeout, { ok: true });
    assert.equal((await assertion('timeout')).ok, true);
    await waitFor(async () => !(await channel()).waiting, 'Pi timeout');
    assert.equal(
      (await records()).filter(({ record }) => record.type === 'extension_ui_response').length,
      supportsNew ? 4 : 2,
    );
    assert.deepEqual(await send(await channel(), '/background-proof'), { ok: true });
    dialog = await waiting();
    assert.equal((await assertion('independent')).ok, true);
    assert.equal((await channel()).waiting, true);
    assert.equal((await reply(dialog.c, dialog.ui.dialog, { cancelled: true })).status, 200);
    assert.equal((await channel()).waiting, false);
    assert(
      !JSON.stringify(await harness.request('/api/messages?channel=work')).includes(
        'isolated fixture notice',
      ),
    );
    console.log(
      '  idle slash: held beyond 4s, signal/timeout settled without a reply; independent signal had no observable close',
    );
  } finally {
    const pids = new Set((await records()).map(({ pid }) => pid));
    if (board) {
      board.child.kill('SIGTERM');
      await board.closed;
    }
    await harness.cleanup();
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}
