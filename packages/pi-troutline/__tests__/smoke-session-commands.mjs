// node __tests__/smoke-session-commands.mjs /absolute/path/to/pi/dist/cli.js
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setup, waitFor } from './harness.mjs';

const entry = process.argv[2];
assert(entry && path.isAbsolute(entry));
const h = await setup();
let board;
async function stopBoard() {
  if (!board) return;
  const current = board;
  board = undefined;
  if (current.child.exitCode === null && current.child.signalCode === null) {
    const { troutlineHostStop } = await h.request('/api/health');
    assert(troutlineHostStop, 'Missing test board stop token');
    const response = await h.fetchBoard(`${h.url}/api/host/stop`, {
      method: 'POST',
      headers: { 'X-Troutline-Host-Stop': troutlineHostStop },
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    assert(response.ok && result.stopped === troutlineHostStop, 'Test board did not confirm drain');
  }
  assert.equal(await current.closed, 0, current.stderr());
}

let failed = false;
try {
  const extras = {
    PI_TROUTLINE_HOST_CLI: entry,
    TEST_SESSION_TRACE: '2',
    OPENAI_API_KEY: 'fake-offline-troutline-key',
  };
  const channels = path.join(h.env.PI_TROUTLINE_DIR, 'channels');
  await fs.mkdir(channels, { recursive: true });
  await fs.writeFile(
    path.join(h.env.PI_TROUTLINE_DIR, 'meta.json'),
    JSON.stringify({
      version: 1,
      channels: { work: { name: 'work', type: 'rpc', cwd: h.cwd } },
      rpcCwds: { work: h.cwd },
    }),
  );
  const original = path.join(channels, 'work.pi.jsonl');
  const timestamp = new Date().toISOString();
  const id = randomUUID();
  const user = (id, parentId, content) => ({
    type: 'message',
    id,
    parentId,
    timestamp,
    message: { role: 'user', content, timestamp: 1 },
  });
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  await fs.writeFile(
    original,
    [
      { type: 'session', version: 3, id, timestamp, cwd: h.cwd },
      user('root', null, 'First active question'),
      user('off-branch', 'root', 'Abandoned question'),
      user('current', 'root', 'Second active question'),
      {
        type: 'message',
        id: 'assistant',
        parentId: 'current',
        timestamp,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Native assistant text' }],
          timestamp: 2,
          usage,
          api: 'openai-responses',
          provider: 'openai',
          model: 'gpt-5',
          stopReason: 'stop',
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );
  const prompts = path.join(h.env.PI_CODING_AGENT_DIR, 'prompts');
  const resource = path.join(prompts, 'native-reload-proof.md');
  await fs.mkdir(prompts);
  const lifecycle = path.join(h.root, 'lifecycle');
  const veto = path.join(h.root, 'veto-new');
  const exts = path.join(h.env.PI_CODING_AGENT_DIR, 'extensions');
  await fs.mkdir(exts);
  await fs.writeFile(
    path.join(exts, 'observe.ts'),
    `import fs from 'node:fs'; export default pi => {
    const log = event => fs.appendFileSync(${JSON.stringify(lifecycle)}, event + '\\n');
    pi.on('session_start', event => log(event.reason));
    pi.on('session_before_switch', event => {
      if (event.reason === 'new' && fs.existsSync(${JSON.stringify(veto)})) return { cancel: true };
    });
    pi.on('before_agent_start', () => { log('TURN'); throw new Error('Unexpected turn'); });
  }`,
  );
  board = await h.startBoard(extras);
  const state = async () => (await h.request('/api/channels')).find((c) => c.name === 'work');
  const start = async () => {
    assert((await h.request('/api/send', { channel: 'lobby', text: '/open work' })).ok);
    return waitFor(async () => {
      const c = await state();
      if (c?.status === 'startup failed')
        throw new Error(JSON.stringify(await h.request('/api/messages?channel=work')));
      return c?.reloadReady && c;
    }, 'ready native helper').catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify(await state())}, ${board.stderr()}`);
    });
  };
  const request = (c, text, choice) =>
    h.fetchBoard(`${h.url}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: h.url },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        channel: c.name,
        view: c.controlView,
        generation: c.generation,
        text,
        choice,
      }),
    });
  const send = async (...args) => (await request(...args)).json();
  const wire = async () =>
    (await fs.readFile(h.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  let c = await start();
  const beforeSettings = await fs.readFile(original, 'utf8');
  const from = (await wire()).length;
  const models = await send(c, '/model');
  const reasoning = models.choices.find(({ label }) => label === 'openai/gpt-5');
  assert(reasoning, 'Fake OpenAI key exposes the real Pi model snapshot');
  assert(
    models.choices.every((choice) => Object.keys(choice).sort().join() === 'current,label,value'),
  );
  assert.equal(await fs.readFile(original, 'utf8'), beforeSettings);
  assert(
    !(await wire())
      .slice(from)
      .some(({ record }) => ['prompt', 'set_model', 'set_thinking_level'].includes(record?.type)),
  );
  assert((await send(c, '/model', reasoning.value)).ok);
  const thinking = await send(c, '/thinking');
  const high = thinking.choices.find(({ label }) => label === 'high');
  assert(high);
  assert.deepEqual(await send(c, '/thinking', high.value), { ok: true, level: 'high' });
  const plain = (await send(c, '/model')).choices.find(({ label }) => label === 'openai/gpt-4.1');
  assert(plain);
  assert((await send(c, '/model', plain.value)).ok);
  await waitFor(async () => {
    const { controlView, readout } = await state();
    return (
      controlView === c.controlView && readout?.modelId === 'gpt-4.1' && readout.level === 'off'
    );
  }, 'same conversation with Pi’s effective thinking after model change');
  assert.deepEqual(
    (await send(c, '/thinking')).choices.map(({ label, current }) => ({ label, current })),
    [{ label: 'off', current: true }],
  );
  await fs.writeFile(resource, 'Offline test resource');
  assert.deepEqual(await send(c, '/reload'), { ok: true, reloaded: true });
  await waitFor(
    async () => (await state()).slashNames.includes('native-reload-proof'),
    'template after reload',
  );
  assert.equal((await state()).controlView, c.controlView);
  await fs.rm(resource);
  assert((await send(c, '/reload')).reloaded);
  await waitFor(
    async () => !(await state()).slashNames.includes('native-reload-proof'),
    'template removed',
  );
  assert.equal((await send(c, '/copy')).copyText, 'Native assistant text');
  const exported = await request(c, '/export');
  assert.equal(
    exported.headers.get('content-disposition'),
    'attachment; filename="pi-session.html"',
  );
  assert.equal(exported.headers.get('content-type'), 'application/octet-stream');
  const html = await exported.text();
  const encoded = /<script id="session-data"[^>]*>([A-Za-z0-9+/=]+)<\/script>/.exec(html)?.[1];
  assert(encoded, 'Native Pi session data was present');
  const exportData = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  assert.equal(exportData.header.id, id);
  assert(
    exportData.entries.some(
      (entry) => entry.message?.content?.[0]?.text === 'Native assistant text',
    ),
  );
  const fork = await send(c, '/fork');
  assert.deepEqual(
    fork.choices.map(({ label }) => label),
    ['Second active question', 'First active question'],
  );
  assert((await send(c, '/clone')).generation);
  assert(!(await send(c, '/fork', fork.choices[0].value)).ok);
  c = await state();
  assert.equal((await send(c, '/copy')).copyText, 'Native assistant text');
  assert((await send(c, '/reload')).reloaded, 'helper rebound after native clone');
  const resume = await send(c, '/resume');
  assert.equal(resume.choices.length, 1);
  assert((await send(c, '/resume', resume.choices[0].value)).generation);
  c = await state();
  assert.equal((await send(c, '/copy')).copyText, 'Native assistant text');
  const points = await send(c, '/fork');
  assert((await send(c, '/fork', points.choices[0].value)).generation);
  c = await state();
  assert(!(await send(c, '/copy')).ok);

  const beforeNew = (await wire()).length;
  await fs.writeFile(veto, '');
  assert.match((await send(c, '/new')).error, /declined/);
  assert.equal((await state()).controlView, c.controlView);
  await fs.rm(veto);
  const fresh = await send(c, '/new');
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const active = await state();
  assert.equal(active.generation, fresh.generation);
  assert.notEqual(active.controlView, c.controlView);
  assert.notEqual(active.conversationId, c.conversationId);
  assert(!(await send(active, '/copy')).ok);
  const exchange = (await wire()).slice(beforeNew).map(({ record }) => record);
  const switches = exchange.filter(({ type }) => type === 'new_session');
  assert.equal(switches.length, 2);
  for (const [index, command] of switches.entries()) {
    assert.deepEqual(Object.keys(command).sort(), ['id', 'type']);
    assert.deepEqual(
      exchange.find((record) => record.command === 'new_session' && record.id === command.id),
      {
        type: 'response',
        id: command.id,
        command: 'new_session',
        success: true,
        data: { cancelled: index === 0 },
      },
    );
  }
  const snapshots = exchange
    .filter(({ command }) => command === 'get_state')
    .map(({ data }) => data);
  assert.equal(snapshots[0].sessionId, snapshots[1].sessionId);
  assert.equal(snapshots[0].sessionFile, snapshots[1].sessionFile);
  const blank = snapshots.at(-1);
  assert.notEqual(blank.sessionId, snapshots[0].sessionId);
  assert.notEqual(blank.sessionFile, snapshots[0].sessionFile);
  assert.equal(blank.messageCount, 0);

  const originalChoice = (await send(active, '/resume')).choices.find(({ label }) =>
    label.startsWith('Original conversation'),
  );
  assert(originalChoice);
  assert((await send(active, '/resume', originalChoice.value)).generation);
  c = await state();
  assert.equal((await send(c, '/copy')).copyText, 'Native assistant text');
  assert.equal(
    new Set((await wire()).filter(({ record }) => record).map(({ pid }) => pid)).size,
    1,
  );
  await send(c, '/kill');
  await waitFor(async () => !(await state())?.online, 'kill');
  await stopBoard();
  board = await h.startBoard(extras);
  c = await start();
  assert.equal((await send(c, '/copy')).copyText, 'Native assistant text');
  const helpers = (await fs.readdir(h.root)).filter((name) => name.startsWith('troutline-reload-'));
  assert.equal(helpers.length, 1);
  await fs.writeFile(
    path.join(h.root, helpers[0], 'worker.mjs'),
    `throw new Error('replacement helper should not run')`,
  );
  assert.match((await send(c, '/reload')).error, /helper is unavailable/);
  assert.equal((await state()).controlView, c.controlView);
  const logs = await wire();
  assert(
    !logs.some(
      ({ record, type }) =>
        record?.type === 'prompt' || type === 'agent_start' || type === 'turn_start',
    ),
  );
  const events = (await fs.readFile(lifecycle, 'utf8')).trim().split('\n');
  assert(!events.includes('TURN'));
  assert.equal(events.filter((event) => event === 'reload').length, 3);
} catch (error) {
  failed = true;
  throw error;
} finally {
  // Drain Pi workers before the harness removes their temp directory, even on assertion failure.
  const errors = [];
  for (const cleanup of [stopBoard, h.cleanup]) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    const teardown = new AggregateError(errors, 'Could not clean up session command smoke');
    if (!failed) throw teardown;
    console.error(teardown);
  }
}
console.log(
  'Real Pi: model/thinking readback, reload, clone, fork, resume, export, copy, /new veto and commit, one worker before restart, zero turns.',
);
